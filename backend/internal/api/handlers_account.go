package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/collective-ai/collective/backend/internal/audit"
	"github.com/collective-ai/collective/backend/internal/auth"
	"github.com/collective-ai/collective/backend/internal/httpx"
	"github.com/collective-ai/collective/network/protocol"
	"github.com/jackc/pgx/v5"
)

const smallBody = 16 << 10

func (s *Server) ip(r *http.Request) string { return httpx.ClientIP(r, s.Cfg.TrustProxyHeaders) }

func (s *Server) register(w http.ResponseWriter, r *http.Request) error {
	var in struct {
		Email       string `json:"email"`
		Password    string `json:"password"`
		DisplayName string `json:"display_name"`
	}
	if err := httpx.Decode(r, &in, smallBody); err != nil {
		return err
	}
	t, err := s.Auth.Register(r.Context(), in.Email, in.Password, in.DisplayName, r.UserAgent(), s.ip(r))
	if err != nil {
		return err
	}
	_ = audit.Log(r.Context(), s.DB, audit.Entry{ActorUserID: t.User.ID, Action: "user.registered", TargetType: "user", TargetID: t.User.ID, IP: s.ip(r)})
	httpx.JSON(w, 201, t)
	return nil
}

func (s *Server) login(w http.ResponseWriter, r *http.Request) error {
	var in struct {
		Email    string `json:"email"`
		Password string `json:"password"`
	}
	if err := httpx.Decode(r, &in, smallBody); err != nil {
		return err
	}
	// Per-account throttle on top of the per-IP limit, against credential stuffing.
	if !s.allow(w, r, "login:"+strings.ToLower(in.Email), 10) {
		return nil
	}
	t, err := s.Auth.Login(r.Context(), in.Email, in.Password, r.UserAgent(), s.ip(r))
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, t)
	return nil
}

func (s *Server) refresh(w http.ResponseWriter, r *http.Request) error {
	var in struct {
		RefreshToken string `json:"refresh_token"`
	}
	if err := httpx.Decode(r, &in, smallBody); err != nil {
		return err
	}
	t, err := s.Auth.Refresh(r.Context(), in.RefreshToken, r.UserAgent(), s.ip(r))
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, t)
	return nil
}

func (s *Server) logout(w http.ResponseWriter, r *http.Request) error {
	p := auth.FromContext(r.Context())
	if err := s.Auth.Logout(r.Context(), p.UserID, p.SessionID); err != nil {
		return err
	}
	w.WriteHeader(204)
	return nil
}

func (s *Server) me(w http.ResponseWriter, r *http.Request) error {
	u, err := s.Auth.GetUser(r.Context(), auth.FromContext(r.Context()).UserID)
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, u)
	return nil
}

func (s *Server) deleteMe(w http.ResponseWriter, r *http.Request) error {
	var in struct {
		Confirm string `json:"confirm"`
	}
	if err := httpx.Decode(r, &in, smallBody); err != nil {
		return err
	}
	if in.Confirm != "DELETE MY ACCOUNT" {
		return httpx.Invalid("confirm", `send {"confirm":"DELETE MY ACCOUNT"} to permanently delete your account`)
	}
	// Remove the user's community posts and messages from every relay first:
	// once the account is gone this relay can no longer tell which keys were theirs.
	if err := s.Community.PurgeUser(r.Context(), auth.FromContext(r.Context()).UserID); err != nil {
		return err
	}
	if err := s.Auth.DeleteAccount(r.Context(), auth.FromContext(r.Context()).UserID); err != nil {
		return err
	}
	w.WriteHeader(204)
	return nil
}

func (s *Server) myUsage(w http.ResponseWriter, r *http.Request) error {
	p := auth.FromContext(r.Context())
	var out struct {
		Jobs             int64 `json:"shared_jobs"`
		PromptTokens     int64 `json:"prompt_tokens"`
		CompletionTokens int64 `json:"completion_tokens"`
		CreditsSpent     int64 `json:"credits_spent"`
		JobsServed       int64 `json:"jobs_served_by_my_workers"`
		TokensServed     int64 `json:"tokens_served_by_my_workers"`
	}
	err := s.DB.QueryRow(r.Context(), `SELECT
		(SELECT count(*) FROM usage_records WHERE user_id=$1),
		(SELECT COALESCE(sum(prompt_tokens),0) FROM usage_records WHERE user_id=$1),
		(SELECT COALESCE(sum(completion_tokens),0) FROM usage_records WHERE user_id=$1),
		(SELECT COALESCE(sum(credits_charged),0) FROM usage_records WHERE user_id=$1),
		(SELECT count(*) FROM usage_records u JOIN workers w ON w.id=u.worker_id WHERE w.owner_user_id=$1),
		(SELECT COALESCE(sum(u.completion_tokens),0) FROM usage_records u JOIN workers w ON w.id=u.worker_id WHERE w.owner_user_id=$1)`,
		p.UserID).Scan(&out.Jobs, &out.PromptTokens, &out.CompletionTokens, &out.CreditsSpent, &out.JobsServed, &out.TokensServed)
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, out)
	return nil
}

// ---------------------------------------------------------------- consent

var consentTypes = map[string]bool{"shared_inference": true, "compute_contribution": true, "analytics": true, "advertising": true}

func (s *Server) recordConsent(w http.ResponseWriter, r *http.Request) error {
	var in struct {
		ConsentType   string `json:"consent_type"`
		Granted       bool   `json:"granted"`
		PolicyVersion string `json:"policy_version"`
		Source        string `json:"source"`
	}
	if err := httpx.Decode(r, &in, smallBody); err != nil {
		return err
	}
	if !consentTypes[in.ConsentType] {
		return httpx.Invalid("consent_type", "unknown consent type")
	}
	if in.PolicyVersion != s.Cfg.PolicyVersion {
		return &httpx.Error{Status: 409, Code: "policy_version_mismatch", Message: "consent must reference the current policy version",
			Details: map[string]any{"current_policy_version": s.Cfg.PolicyVersion}}
	}
	if len(in.Source) > 40 {
		return httpx.Invalid("source", "source too long")
	}
	p := auth.FromContext(r.Context())
	var id string
	var at time.Time
	if err := s.DB.QueryRow(r.Context(), `INSERT INTO consent_records (user_id, consent_type, granted, policy_version, source)
		VALUES ($1,$2,$3,$4,$5) RETURNING id, created_at`, p.UserID, in.ConsentType, in.Granted, in.PolicyVersion, in.Source).Scan(&id, &at); err != nil {
		return err
	}
	httpx.JSON(w, 201, map[string]any{"id": id, "consent_type": in.ConsentType, "granted": in.Granted, "created_at": at})
	return nil
}

func (s *Server) listConsents(w http.ResponseWriter, r *http.Request) error {
	rows, err := s.DB.Query(r.Context(), `SELECT DISTINCT ON (consent_type) consent_type, granted, policy_version, created_at
		FROM consent_records WHERE user_id=$1 ORDER BY consent_type, created_at DESC`, auth.FromContext(r.Context()).UserID)
	if err != nil {
		return err
	}
	type c struct {
		Type          string    `json:"consent_type"`
		Granted       bool      `json:"granted"`
		PolicyVersion string    `json:"policy_version"`
		At            time.Time `json:"created_at"`
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (c, error) {
		var x c
		return x, r.Scan(&x.Type, &x.Granted, &x.PolicyVersion, &x.At)
	})
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"data": out, "current_policy_version": s.Cfg.PolicyVersion})
	return nil
}

// ---------------------------------------------------------------- devices

type device struct {
	ID           string          `json:"id"`
	Platform     string          `json:"platform"`
	Name         string          `json:"name"`
	AppVersion   string          `json:"app_version"`
	PublicKey    string          `json:"public_key"`
	Capabilities json.RawMessage `json:"capabilities"`
	LastSeenAt   *time.Time      `json:"last_seen_at"`
	CreatedAt    time.Time       `json:"created_at"`
}

func (s *Server) registerDevice(w http.ResponseWriter, r *http.Request) error {
	var in struct {
		PublicKey    string          `json:"public_key"`
		Platform     string          `json:"platform"`
		Name         string          `json:"name"`
		AppVersion   string          `json:"app_version"`
		Capabilities json.RawMessage `json:"capabilities"`
	}
	if err := httpx.Decode(r, &in, smallBody); err != nil {
		return err
	}
	pub, err := protocol.ParsePublicKey(in.PublicKey)
	if err != nil {
		return httpx.Invalid("public_key", "public_key must be a base64url Ed25519 public key")
	}
	switch in.Platform {
	case "android", "ios", "web", "desktop":
	default:
		return httpx.Invalid("platform", "platform must be android, ios, web or desktop")
	}
	if utf8.RuneCountInString(in.Name) > 60 || len(in.AppVersion) > 32 {
		return httpx.Invalid("name", "name or app_version too long")
	}
	if len(in.Capabilities) == 0 {
		in.Capabilities = json.RawMessage("{}")
	}
	p := auth.FromContext(r.Context())
	var d device
	err = s.DB.QueryRow(r.Context(), `INSERT INTO devices (user_id, public_key, platform, name, app_version, capabilities, last_seen_at)
		VALUES ($1,$2,$3,$4,$5,$6,now())
		ON CONFLICT (public_key) DO UPDATE SET name=EXCLUDED.name, app_version=EXCLUDED.app_version, capabilities=EXCLUDED.capabilities, last_seen_at=now()
		WHERE devices.user_id=EXCLUDED.user_id AND devices.revoked_at IS NULL
		RETURNING id, platform, name, app_version, capabilities, last_seen_at, created_at`,
		p.UserID, []byte(pub), in.Platform, in.Name, in.AppVersion, in.Capabilities).
		Scan(&d.ID, &d.Platform, &d.Name, &d.AppVersion, &d.Capabilities, &d.LastSeenAt, &d.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpx.E(409, "device_key_in_use", "this device key belongs to another account or was revoked")
	}
	if err != nil {
		return err
	}
	d.PublicKey = in.PublicKey
	if _, err := s.DB.Exec(r.Context(), `INSERT INTO contributor_preferences (device_id) VALUES ($1) ON CONFLICT DO NOTHING`, d.ID); err != nil {
		return err
	}
	httpx.JSON(w, 201, d)
	return nil
}

func (s *Server) listDevices(w http.ResponseWriter, r *http.Request) error {
	rows, err := s.DB.Query(r.Context(), `SELECT id, platform, name, app_version, public_key, capabilities, last_seen_at, created_at
		FROM devices WHERE user_id=$1 AND revoked_at IS NULL ORDER BY created_at DESC`, auth.FromContext(r.Context()).UserID)
	if err != nil {
		return err
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (device, error) {
		var d device
		var pk []byte
		err := r.Scan(&d.ID, &d.Platform, &d.Name, &d.AppVersion, &pk, &d.Capabilities, &d.LastSeenAt, &d.CreatedAt)
		d.PublicKey = protocol.B64(pk)
		return d, err
	})
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"data": out})
	return nil
}

func (s *Server) ownDevice(r *http.Request) (string, error) {
	id := r.PathValue("id")
	var ok bool
	err := s.DB.QueryRow(r.Context(), `SELECT true FROM devices WHERE id::text=$1 AND user_id=$2 AND revoked_at IS NULL`, id, auth.FromContext(r.Context()).UserID).Scan(&ok)
	if err != nil {
		return "", httpx.ErrNotFound
	}
	return id, nil
}

func (s *Server) deviceHeartbeat(w http.ResponseWriter, r *http.Request) error {
	id, err := s.ownDevice(r)
	if err != nil {
		return err
	}
	var in struct {
		Capabilities json.RawMessage `json:"capabilities"`
	}
	if err := httpx.Decode(r, &in, smallBody); err != nil {
		return err
	}
	if len(in.Capabilities) == 0 {
		in.Capabilities = json.RawMessage("{}")
	}
	_, err = s.DB.Exec(r.Context(), `UPDATE devices SET last_seen_at=now(), capabilities=$2 WHERE id=$1`, id, in.Capabilities)
	if err != nil {
		return err
	}
	w.WriteHeader(204)
	return nil
}

type prefs struct {
	Enabled          bool     `json:"enabled"`
	WifiOnly         bool     `json:"wifi_only"`
	ChargingRequired bool     `json:"charging_required"`
	MinBatteryPct    int      `json:"min_battery_pct"`
	MaxThermalState  string   `json:"max_thermal_state"`
	MaxCPUPct        int      `json:"max_cpu_pct"`
	MaxMemoryPct     int      `json:"max_memory_pct"`
	MaxDailyMinutes  int      `json:"max_daily_minutes"`
	AllowedModels    []string `json:"allowed_models"`
	HoursStart       *int     `json:"hours_start"`
	HoursEnd         *int     `json:"hours_end"`
}

func (s *Server) getPreferences(w http.ResponseWriter, r *http.Request) error {
	id, err := s.ownDevice(r)
	if err != nil {
		return err
	}
	var p prefs
	err = s.DB.QueryRow(r.Context(), `SELECT enabled, wifi_only, charging_required, min_battery_pct, max_thermal_state, max_cpu_pct,
		max_memory_pct, max_daily_minutes, allowed_models, hours_start, hours_end FROM contributor_preferences WHERE device_id=$1`, id).
		Scan(&p.Enabled, &p.WifiOnly, &p.ChargingRequired, &p.MinBatteryPct, &p.MaxThermalState, &p.MaxCPUPct, &p.MaxMemoryPct,
			&p.MaxDailyMinutes, &p.AllowedModels, &p.HoursStart, &p.HoursEnd)
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, p)
	return nil
}

func (s *Server) putPreferences(w http.ResponseWriter, r *http.Request) error {
	id, err := s.ownDevice(r)
	if err != nil {
		return err
	}
	var p prefs
	if err := httpx.Decode(r, &p, smallBody); err != nil {
		return err
	}
	if p.AllowedModels == nil {
		p.AllowedModels = []string{}
	}
	if p.Enabled {
		ok, err := s.hasConsent(r, "compute_contribution")
		if err != nil {
			return err
		}
		if !ok {
			return httpx.E(403, "contribution_consent_required", "record compute_contribution consent before enabling contribution")
		}
	}
	// Range checks are enforced by table CHECK constraints; map violations to 400.
	_, err = s.DB.Exec(r.Context(), `UPDATE contributor_preferences SET enabled=$2, wifi_only=$3, charging_required=$4, min_battery_pct=$5,
		max_thermal_state=$6, max_cpu_pct=$7, max_memory_pct=$8, max_daily_minutes=$9, allowed_models=$10, hours_start=$11, hours_end=$12,
		updated_at=now() WHERE device_id=$1`, id, p.Enabled, p.WifiOnly, p.ChargingRequired, p.MinBatteryPct, p.MaxThermalState, p.MaxCPUPct,
		p.MaxMemoryPct, p.MaxDailyMinutes, p.AllowedModels, p.HoursStart, p.HoursEnd)
	if err != nil {
		if strings.Contains(err.Error(), "SQLSTATE 23514") {
			return httpx.Invalid("preferences", "one or more preference values are out of range")
		}
		return err
	}
	httpx.JSON(w, 200, p)
	return nil
}

func (s *Server) revokeDevice(w http.ResponseWriter, r *http.Request) error {
	id, err := s.ownDevice(r)
	if err != nil {
		return err
	}
	if _, err := s.DB.Exec(r.Context(), `UPDATE devices SET revoked_at=now() WHERE id=$1`, id); err != nil {
		return err
	}
	_ = audit.Log(r.Context(), s.DB, audit.Entry{ActorUserID: auth.FromContext(r.Context()).UserID, Action: "device.revoked", TargetType: "device", TargetID: id, IP: s.ip(r)})
	w.WriteHeader(204)
	return nil
}

func (s *Server) hasConsent(r *http.Request, kind string) (bool, error) {
	var granted bool
	err := s.DB.QueryRow(r.Context(), `SELECT granted FROM consent_records WHERE user_id=$1 AND consent_type=$2 ORDER BY created_at DESC LIMIT 1`,
		auth.FromContext(r.Context()).UserID, kind).Scan(&granted)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	return granted, err
}

// eraseSharedContent removes the text of the caller's finished shared jobs:
// request messages, outputs and streamed deltas. Billing and usage records
// (token counts, credits) are kept because the ledger is append-only, but they
// contain no content. Jobs still in flight are left alone; cancel them first.
func (s *Server) eraseSharedContent(w http.ResponseWriter, r *http.Request) error {
	uid := auth.FromContext(r.Context()).UserID
	tx, err := s.DB.Begin(r.Context())
	if err != nil {
		return err
	}
	defer tx.Rollback(r.Context())
	const terminal = `status IN ('COMPLETED','FAILED','CANCELLED','EXPIRED')`
	// Queued spot-check copies of the caller's jobs are cancelled, which wipes
	// them (migration 0003). A copy already running on a worker is wiped when
	// it finishes and its check is marked inconclusive.
	if _, err := tx.Exec(r.Context(), `UPDATE inference_jobs SET status='CANCELLED', completed_at=now(), updated_at=now()
		WHERE status='QUEUED' AND verifies_job_id IN (SELECT id FROM inference_jobs WHERE user_id=$1)`, uid); err != nil {
		return err
	}
	if _, err := tx.Exec(r.Context(), `DELETE FROM job_events WHERE type='delta' AND job_id IN
		(SELECT id FROM inference_jobs WHERE user_id=$1 AND `+terminal+`)`, uid); err != nil {
		return err
	}
	if _, err := tx.Exec(r.Context(), `DELETE FROM messages WHERE job_id IN
		(SELECT id FROM inference_jobs WHERE user_id=$1 AND `+terminal+`)`, uid); err != nil {
		return err
	}
	tag, err := tx.Exec(r.Context(), `UPDATE inference_jobs SET request='{"erased":true}'::jsonb, output_text='', error=NULL, updated_at=now()
		WHERE user_id=$1 AND `+terminal+` AND request <> '{"erased":true}'::jsonb`, uid)
	if err != nil {
		return err
	}
	if err := tx.Commit(r.Context()); err != nil {
		return err
	}
	_ = audit.Log(r.Context(), s.DB, audit.Entry{ActorUserID: uid, Action: "user.erase_shared_content", TargetType: "user", TargetID: uid,
		IP: s.ip(r), Metadata: map[string]any{"jobs": tag.RowsAffected()}})
	httpx.JSON(w, 200, map[string]any{"erased_jobs": tag.RowsAffected()})
	return nil
}
