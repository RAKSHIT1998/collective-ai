package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/collective-ai/collective/backend/internal/audit"
	"github.com/collective-ai/collective/backend/internal/auth"
	"github.com/collective-ai/collective/backend/internal/credits"
	"github.com/collective-ai/collective/backend/internal/httpx"
	"github.com/jackc/pgx/v5"
)

func (s *Server) adminID(r *http.Request) string { return auth.FromContext(r.Context()).UserID }

func (s *Server) adminOverview(w http.ResponseWriter, r *http.Request) error {
	var o struct {
		Users          int64    `json:"registered_users"`
		Devices        int64    `json:"active_devices_24h"`
		Online         int64    `json:"online_workers"`
		GPU            int64    `json:"online_gpu_workers"`
		Mobile         int64    `json:"online_mobile_workers"`
		Workers        int64    `json:"registered_workers"`
		Models         int64    `json:"approved_models"`
		Jobs           int64    `json:"total_jobs"`
		Completed      int64    `json:"completed_jobs"`
		Failed         int64    `json:"failed_jobs"`
		Expired        int64    `json:"expired_jobs"`
		Queued         int64    `json:"queued_jobs"`
		Running        int64    `json:"running_jobs"`
		Tokens         int64    `json:"tokens_generated"`
		Tokens24h      int64    `json:"tokens_generated_24h"`
		AvgTTFTMS      *float64 `json:"avg_time_to_first_token_ms_24h"`
		AvgTPS         *float64 `json:"avg_tokens_per_sec_24h"`
		CreditsCharged int64    `json:"credits_charged_total"`
		PlatformFees   int64    `json:"platform_fees_total"`
	}
	ttl := s.Cfg.HeartbeatTTL.Seconds()
	err := s.DB.QueryRow(r.Context(), `SELECT
		(SELECT count(*) FROM users WHERE status <> 'deleted'),
		(SELECT count(*) FROM devices WHERE revoked_at IS NULL AND last_seen_at > now()-interval '24 hours'),
		(SELECT count(*) FROM workers WHERE status='active' AND accepting AND last_heartbeat_at > now()-make_interval(secs=>$1)),
		(SELECT count(*) FROM workers WHERE status='active' AND accepting AND kind='gpu_server' AND last_heartbeat_at > now()-make_interval(secs=>$1)),
		(SELECT count(*) FROM workers WHERE status='active' AND accepting AND kind='mobile' AND last_heartbeat_at > now()-make_interval(secs=>$1)),
		(SELECT count(*) FROM workers),
		(SELECT count(*) FROM models WHERE status='approved'),
		(SELECT count(*) FROM inference_jobs),
		(SELECT count(*) FROM inference_jobs WHERE status='COMPLETED'),
		(SELECT count(*) FROM inference_jobs WHERE status='FAILED'),
		(SELECT count(*) FROM inference_jobs WHERE status='EXPIRED'),
		(SELECT count(*) FROM inference_jobs WHERE status='QUEUED'),
		(SELECT count(*) FROM inference_jobs WHERE status IN ('ASSIGNED','ACCEPTED','RUNNING')),
		(SELECT COALESCE(sum(completion_tokens),0) FROM usage_records),
		(SELECT COALESCE(sum(completion_tokens),0) FROM usage_records WHERE created_at > now()-interval '24 hours'),
		(SELECT avg(EXTRACT(EPOCH FROM (first_token_at-created_at))*1000) FROM inference_jobs WHERE first_token_at IS NOT NULL AND created_at > now()-interval '24 hours'),
		(SELECT avg(completion_tokens / NULLIF(EXTRACT(EPOCH FROM (completed_at-first_token_at)),0)) FROM inference_jobs
		   WHERE status='COMPLETED' AND completion_tokens > 1 AND created_at > now()-interval '24 hours'),
		(SELECT COALESCE(sum(credits_charged),0) FROM usage_records),
		(SELECT COALESCE(sum(platform_fee),0) FROM usage_records)`, ttl).
		Scan(&o.Users, &o.Devices, &o.Online, &o.GPU, &o.Mobile, &o.Workers, &o.Models, &o.Jobs, &o.Completed, &o.Failed, &o.Expired,
			&o.Queued, &o.Running, &o.Tokens, &o.Tokens24h, &o.AvgTTFTMS, &o.AvgTPS, &o.CreditsCharged, &o.PlatformFees)
	if err != nil {
		return err
	}
	health := "healthy"
	if o.Queued > 0 && o.Online == 0 {
		health = "degraded: jobs queued with no online workers"
	}
	httpx.JSON(w, 200, map[string]any{"overview": o, "system_health": health, "generated_at": time.Now().UTC()})
	return nil
}

func (s *Server) adminWorkers(w http.ResponseWriter, r *http.Request) error {
	limit, err := httpx.IntQuery(r, "limit", 100, 1, 500)
	if err != nil {
		return err
	}
	q := r.URL.Query()
	ws, err := s.Workers.List(r.Context(), s.Cfg.HeartbeatTTL, "", q.Get("status"), q.Get("q"), limit)
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"data": ws})
	return nil
}

func (s *Server) adminWorker(w http.ResponseWriter, r *http.Request) error {
	wk, err := s.Workers.Get(r.Context(), s.Cfg.HeartbeatTTL, r.PathValue("id"), "")
	if err != nil {
		return err
	}
	rows, err := s.DB.Query(r.Context(), `SELECT metrics, created_at FROM worker_heartbeats WHERE worker_id=$1 ORDER BY created_at DESC LIMIT 60`, wk.ID)
	if err != nil {
		return err
	}
	type hb struct {
		Metrics json.RawMessage `json:"metrics"`
		At      time.Time       `json:"at"`
	}
	hbs, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (hb, error) {
		var h hb
		return h, r.Scan(&h.Metrics, &h.At)
	})
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"worker": wk, "heartbeats": hbs})
	return nil
}

func (s *Server) adminWorkerStatus(w http.ResponseWriter, r *http.Request) error {
	var in struct {
		Status string `json:"status"`
		Reason string `json:"reason"`
	}
	if err := httpx.Decode(r, &in, smallBody); err != nil {
		return err
	}
	if strings.TrimSpace(in.Reason) == "" {
		return httpx.Invalid("reason", "a reason is required for the audit log")
	}
	if err := s.Workers.SetStatus(r.Context(), s.adminID(r), r.PathValue("id"), in.Status, in.Reason, s.ip(r)); err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"ok": true})
	return nil
}

func (s *Server) adminJobs(w http.ResponseWriter, r *http.Request) error {
	limit, err := httpx.IntQuery(r, "limit", 50, 1, 200)
	if err != nil {
		return err
	}
	q := r.URL.Query()
	rows, err := s.DB.Query(r.Context(), `SELECT j.id, j.status, m.slug, j.user_id, j.assigned_worker_id::text, j.attempts,
		j.prompt_tokens, j.completion_tokens, j.credits_charged, j.error, j.created_at, j.completed_at,
		(EXTRACT(EPOCH FROM (COALESCE(j.completed_at, now()) - j.created_at))*1000)::bigint
		FROM inference_jobs j JOIN models m ON m.id=j.model_id
		WHERE ($1='' OR j.status=$1) AND ($2='' OR j.id::text=$2 OR j.user_id::text=$2 OR j.assigned_worker_id::text=$2)
		ORDER BY j.created_at DESC LIMIT $3`, q.Get("status"), q.Get("q"), limit)
	if err != nil {
		return err
	}
	type job struct {
		ID         string     `json:"id"`
		Status     string     `json:"status"`
		Model      string     `json:"model"`
		UserID     string     `json:"user_id"`
		WorkerID   *string    `json:"worker_id"`
		Attempts   int        `json:"attempts"`
		Prompt     int        `json:"prompt_tokens"`
		Comp       int        `json:"completion_tokens"`
		Credits    int64      `json:"credits_charged"`
		Error      *string    `json:"error"`
		CreatedAt  time.Time  `json:"created_at"`
		Completed  *time.Time `json:"completed_at"`
		DurationMS int64      `json:"duration_ms"`
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (job, error) {
		var j job
		return j, r.Scan(&j.ID, &j.Status, &j.Model, &j.UserID, &j.WorkerID, &j.Attempts, &j.Prompt, &j.Comp, &j.Credits, &j.Error,
			&j.CreatedAt, &j.Completed, &j.DurationMS)
	})
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"data": out})
	return nil
}

// adminJob shows the lifecycle. Prompt and output content are deliberately
// excluded: operators inspect state, not user data.
func (s *Server) adminJob(w http.ResponseWriter, r *http.Request) error {
	j, err := s.Inference.Get(r.Context(), "", r.PathValue("id"))
	if err != nil {
		return err
	}
	j.Output = fmt.Sprintf("[%d bytes withheld]", len(j.Output))
	rows, err := s.DB.Query(r.Context(), `SELECT attempt_no, worker_id::text, status, score, error, started_at, ended_at FROM job_attempts WHERE job_id=$1 ORDER BY attempt_no`, j.ID)
	if err != nil {
		return err
	}
	type att struct {
		N      int        `json:"attempt"`
		Worker string     `json:"worker_id"`
		Status string     `json:"status"`
		Score  float64    `json:"score"`
		Error  *string    `json:"error"`
		Start  time.Time  `json:"started_at"`
		End    *time.Time `json:"ended_at"`
	}
	atts, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (att, error) {
		var a att
		return a, r.Scan(&a.N, &a.Worker, &a.Status, &a.Score, &a.Error, &a.Start, &a.End)
	})
	if err != nil {
		return err
	}
	rows, err = s.DB.Query(r.Context(), `SELECT seq, data, created_at FROM job_events WHERE job_id=$1 AND type='status' ORDER BY seq`, j.ID)
	if err != nil {
		return err
	}
	type ev struct {
		Seq  int             `json:"seq"`
		Data json.RawMessage `json:"data"`
		At   time.Time       `json:"at"`
	}
	evs, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (ev, error) {
		var e ev
		return e, r.Scan(&e.Seq, &e.Data, &e.At)
	})
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"job": j, "attempts": atts, "lifecycle": evs})
	return nil
}

func (s *Server) adminCancelJob(w http.ResponseWriter, r *http.Request) error {
	j, err := s.Inference.Cancel(r.Context(), "", r.PathValue("id"))
	if err != nil {
		return err
	}
	_ = audit.Log(r.Context(), s.DB, audit.Entry{ActorUserID: s.adminID(r), Action: "job.cancelled_by_admin", TargetType: "job", TargetID: j.ID, IP: s.ip(r)})
	httpx.JSON(w, 200, map[string]any{"id": j.ID, "status": j.Status})
	return nil
}

func (s *Server) adminModels(w http.ResponseWriter, r *http.Request) error {
	ms, err := s.Models.List(r.Context(), true)
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"data": ms})
	return nil
}

func (s *Server) adminModelStatus(w http.ResponseWriter, r *http.Request) error {
	var in struct {
		Status          string `json:"status"`
		LicenseReviewed bool   `json:"license_reviewed"`
		Note            string `json:"note"`
	}
	if err := httpx.Decode(r, &in, smallBody); err != nil {
		return err
	}
	if in.Status == "approved" && !in.LicenseReviewed {
		return httpx.Invalid("license_reviewed", "confirm the license has been reviewed before approving")
	}
	slug := r.PathValue("slug")
	if err := s.Models.SetStatus(r.Context(), slug, in.Status); err != nil {
		return err
	}
	_ = audit.Log(r.Context(), s.DB, audit.Entry{ActorUserID: s.adminID(r), Action: "model.status." + in.Status, TargetType: "model",
		TargetID: slug, IP: s.ip(r), Metadata: map[string]any{"note": in.Note, "license_reviewed": in.LicenseReviewed}})
	httpx.JSON(w, 200, map[string]any{"ok": true})
	return nil
}

func (s *Server) adminModelPricing(w http.ResponseWriter, r *http.Request) error {
	var in struct {
		InputPerMTok  int64 `json:"price_input_per_mtok"`
		OutputPerMTok int64 `json:"price_output_per_mtok"`
	}
	if err := httpx.Decode(r, &in, smallBody); err != nil {
		return err
	}
	slug := r.PathValue("slug")
	if err := s.Models.SetPricing(r.Context(), slug, in.InputPerMTok, in.OutputPerMTok); err != nil {
		return err
	}
	_ = audit.Log(r.Context(), s.DB, audit.Entry{ActorUserID: s.adminID(r), Action: "model.pricing_override", TargetType: "model",
		TargetID: slug, IP: s.ip(r), Metadata: map[string]any{"input": in.InputPerMTok, "output": in.OutputPerMTok}})
	httpx.JSON(w, 200, map[string]any{"ok": true})
	return nil
}

func (s *Server) adminUsers(w http.ResponseWriter, r *http.Request) error {
	limit, err := httpx.IntQuery(r, "limit", 50, 1, 200)
	if err != nil {
		return err
	}
	rows, err := s.DB.Query(r.Context(), `SELECT u.id, u.email, u.display_name, u.role, u.plan, u.status, u.created_at,
		COALESCE(a.balance,0), (SELECT count(*) FROM workers w WHERE w.owner_user_id=u.id)
		FROM users u LEFT JOIN credit_accounts a ON a.owner_user_id=u.id
		WHERE ($1='' OR u.email ILIKE '%'||$1||'%' OR u.id::text=$1) ORDER BY u.created_at DESC LIMIT $2`, r.URL.Query().Get("q"), limit)
	if err != nil {
		return err
	}
	type u struct {
		ID      string    `json:"id"`
		Email   string    `json:"email"`
		Name    string    `json:"display_name"`
		Role    string    `json:"role"`
		Plan    string    `json:"plan"`
		Status  string    `json:"status"`
		Created time.Time `json:"created_at"`
		Balance int64     `json:"credit_balance"`
		Workers int64     `json:"workers"`
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (u, error) {
		var x u
		return x, r.Scan(&x.ID, &x.Email, &x.Name, &x.Role, &x.Plan, &x.Status, &x.Created, &x.Balance, &x.Workers)
	})
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"data": out})
	return nil
}

func (s *Server) adminUserStatus(w http.ResponseWriter, r *http.Request) error {
	var in struct {
		Status string `json:"status"`
		Reason string `json:"reason"`
	}
	if err := httpx.Decode(r, &in, smallBody); err != nil {
		return err
	}
	if in.Status != "active" && in.Status != "suspended" {
		return httpx.Invalid("status", "status must be active or suspended")
	}
	if strings.TrimSpace(in.Reason) == "" {
		return httpx.Invalid("reason", "a reason is required")
	}
	id := r.PathValue("id")
	if id == s.adminID(r) {
		return httpx.E(409, "cannot_modify_self", "administrators cannot change their own status")
	}
	return pgx.BeginFunc(r.Context(), s.DB, func(tx pgx.Tx) error {
		tag, err := tx.Exec(r.Context(), `UPDATE users SET status=$2, updated_at=now() WHERE id::text=$1 AND status <> 'deleted'`, id, in.Status)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return httpx.ErrNotFound
		}
		if in.Status == "suspended" {
			if _, err := tx.Exec(r.Context(), `UPDATE sessions SET revoked_at=now() WHERE user_id::text=$1 AND revoked_at IS NULL`, id); err != nil {
				return err
			}
		}
		if err := audit.Log(r.Context(), tx, audit.Entry{ActorUserID: s.adminID(r), Action: "user.status." + in.Status, TargetType: "user",
			TargetID: id, IP: s.ip(r), Metadata: map[string]any{"reason": in.Reason}}); err != nil {
			return err
		}
		httpx.JSON(w, 200, map[string]any{"ok": true})
		return nil
	})
}

// adminAdjustCredits posts a compensating entry or promotional grant. The
// ledger is never edited; corrections are new entries referencing a reason.
func (s *Server) adminAdjustCredits(w http.ResponseWriter, r *http.Request) error {
	var in struct {
		UserID         string `json:"user_id"`
		Amount         int64  `json:"amount"`
		Kind           string `json:"kind"`
		Reason         string `json:"reason"`
		IdempotencyKey string `json:"idempotency_key"`
	}
	if err := httpx.Decode(r, &in, smallBody); err != nil {
		return err
	}
	if in.Kind != "grant" && in.Kind != "adjustment" && in.Kind != "reversal" && in.Kind != "refund" {
		return httpx.Invalid("kind", "kind must be grant, adjustment, reversal or refund")
	}
	if in.Amount == 0 || in.Amount > 10_000_000 || in.Amount < -10_000_000 {
		return httpx.Invalid("amount", "amount must be non-zero and within ±10,000,000")
	}
	if strings.TrimSpace(in.Reason) == "" || in.IdempotencyKey == "" || len(in.IdempotencyKey) > 100 {
		return httpx.Invalid("reason", "reason and idempotency_key are required")
	}
	var posted bool
	err := pgx.BeginFunc(r.Context(), s.DB, func(tx pgx.Tx) error {
		acct, err := credits.EnsureAccount(r.Context(), tx, in.UserID)
		if err != nil {
			return httpx.ErrNotFound
		}
		posted, err = credits.Post(r.Context(), tx, acct, in.Amount, in.Kind, "admin:"+in.IdempotencyKey, "", in.Reason, s.adminID(r))
		if err != nil {
			return err
		}
		return audit.Log(r.Context(), tx, audit.Entry{ActorUserID: s.adminID(r), Action: "credits." + in.Kind, TargetType: "user",
			TargetID: in.UserID, IP: s.ip(r), Metadata: map[string]any{"amount": in.Amount, "reason": in.Reason, "posted": posted}})
	})
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"posted": posted, "duplicate": !posted})
	return nil
}

func (s *Server) adminLedger(w http.ResponseWriter, r *http.Request) error {
	limit, err := httpx.IntQuery(r, "limit", 100, 1, 500)
	if err != nil {
		return err
	}
	rows, err := s.DB.Query(r.Context(), `SELECT l.id, a.owner_user_id::text, a.kind, l.amount, l.kind, l.job_id::text, l.balance_after, l.memo,
		l.created_by::text, l.created_at FROM credit_ledger l JOIN credit_accounts a ON a.id=l.account_id
		WHERE ($1='' OR a.owner_user_id::text=$1) ORDER BY l.id DESC LIMIT $2`, r.URL.Query().Get("user_id"), limit)
	if err != nil {
		return err
	}
	type e struct {
		ID      int64     `json:"id"`
		Owner   *string   `json:"user_id"`
		Account string    `json:"account_kind"`
		Amount  int64     `json:"amount"`
		Kind    string    `json:"kind"`
		Job     *string   `json:"job_id"`
		Bal     int64     `json:"balance_after"`
		Memo    string    `json:"memo"`
		By      *string   `json:"created_by"`
		At      time.Time `json:"created_at"`
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (e, error) {
		var x e
		return x, r.Scan(&x.ID, &x.Owner, &x.Account, &x.Amount, &x.Kind, &x.Job, &x.Bal, &x.Memo, &x.By, &x.At)
	})
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"data": out})
	return nil
}

func (s *Server) adminAudit(w http.ResponseWriter, r *http.Request) error {
	limit, err := httpx.IntQuery(r, "limit", 100, 1, 500)
	if err != nil {
		return err
	}
	rows, err := s.DB.Query(r.Context(), `SELECT id, actor_user_id::text, actor_worker_id::text, action, target_type, target_id, ip, request_id, metadata, created_at
		FROM audit_logs WHERE ($1='' OR action LIKE $1||'%') ORDER BY id DESC LIMIT $2`, r.URL.Query().Get("action"), limit)
	if err != nil {
		return err
	}
	type a struct {
		ID         int64           `json:"id"`
		Actor      *string         `json:"actor_user_id"`
		Worker     *string         `json:"actor_worker_id"`
		Action     string          `json:"action"`
		TargetType string          `json:"target_type"`
		TargetID   string          `json:"target_id"`
		IP         string          `json:"ip"`
		RequestID  string          `json:"request_id"`
		Metadata   json.RawMessage `json:"metadata"`
		At         time.Time       `json:"created_at"`
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (a, error) {
		var x a
		return x, r.Scan(&x.ID, &x.Actor, &x.Worker, &x.Action, &x.TargetType, &x.TargetID, &x.IP, &x.RequestID, &x.Metadata, &x.At)
	})
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"data": out})
	return nil
}
