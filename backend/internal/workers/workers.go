// Package workers handles worker enrollment, request authentication,
// heartbeats and administration.
//
// Every worker is treated as untrusted. A worker proves its identity by
// signing each request with its Ed25519 key; the coordinator stores only the
// public key. Hardware reports are claims used to *exclude* a worker from
// jobs it says it can't run; payment and ranking use coordinator-measured data.
package workers

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/collective-ai/collective/backend/internal/audit"
	"github.com/collective-ai/collective/backend/internal/auth"
	"github.com/collective-ai/collective/backend/internal/httpx"
	"github.com/collective-ai/collective/network/protocol"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
)

type Service struct {
	DB     *pgxpool.Pool
	Redis  *redis.Client
	PubKey ed25519.PublicKey
	Now    func() time.Time
}

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

// EnrollmentToken is returned once to the owner.
type EnrollmentToken struct {
	ID        string    `json:"id"`
	Token     string    `json:"token"`
	ExpiresAt time.Time `json:"expires_at"`
}

// CreateEnrollmentToken lets a user enrol one worker within 24 hours.
func (s *Service) CreateEnrollmentToken(ctx context.Context, userID, label string) (*EnrollmentToken, error) {
	if utf8.RuneCountInString(label) > 60 {
		return nil, httpx.Invalid("label", "label must be at most 60 characters")
	}
	tok := auth.RandomToken("cet_", 24)
	t := &EnrollmentToken{Token: tok, ExpiresAt: s.now().Add(24 * time.Hour).UTC()}
	err := s.DB.QueryRow(ctx, `INSERT INTO worker_enrollment_tokens (user_id, token_hash, label, expires_at) VALUES ($1,$2,$3,$4) RETURNING id`,
		userID, auth.SHA256(tok), label, t.ExpiresAt).Scan(&t.ID)
	return t, err
}

var validKinds = map[string]bool{"gpu_server": true, "mobile": true, "desktop": true}

// Register enrols a worker. The token is single-use; the proof shows the
// caller holds the private key matching public_key.
func (s *Service) Register(ctx context.Context, req protocol.RegisterRequest, ip string) (*protocol.RegisterResponse, error) {
	pub, err := protocol.ParsePublicKey(req.PublicKey)
	if err != nil {
		return nil, httpx.Invalid("public_key", "public_key must be a base64url Ed25519 public key")
	}
	proof, err := protocol.FromB64(req.Proof)
	if err != nil || !ed25519.Verify(pub, protocol.RegistrationProof(req.EnrollmentToken, pub), proof) {
		return nil, httpx.E(401, "invalid_proof", "proof of key possession failed")
	}
	req.Name = strings.TrimSpace(req.Name)
	if req.Name == "" || utf8.RuneCountInString(req.Name) > 60 {
		return nil, httpx.Invalid("name", "name must be 1 to 60 characters")
	}
	if !validKinds[req.Kind] {
		return nil, httpx.Invalid("kind", "kind must be gpu_server, mobile or desktop")
	}
	if req.MaxConcurrency == 0 {
		req.MaxConcurrency = 1
	}
	if req.MaxConcurrency < 1 || req.MaxConcurrency > 16 {
		return nil, httpx.Invalid("max_concurrency", "max_concurrency must be 1 to 16")
	}
	if len(req.Region) > 32 {
		return nil, httpx.Invalid("region", "region too long")
	}
	hw, _ := json.Marshal(req.Hardware)
	var out protocol.RegisterResponse
	err = pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		var tokID, owner string
		err := tx.QueryRow(ctx, `UPDATE worker_enrollment_tokens SET used_at=now()
			WHERE token_hash=$1 AND used_at IS NULL AND expires_at > now() RETURNING id, user_id`, auth.SHA256(req.EnrollmentToken)).Scan(&tokID, &owner)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpx.E(401, "invalid_enrollment_token", "enrollment token is invalid, used or expired")
		}
		if err != nil {
			return err
		}
		err = tx.QueryRow(ctx, `INSERT INTO workers (owner_user_id, kind, public_key, name, region, max_concurrency, hardware)
			VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, status`, owner, req.Kind, []byte(pub), req.Name, req.Region, req.MaxConcurrency, hw).
			Scan(&out.WorkerID, &out.Status)
		if err != nil {
			if strings.Contains(err.Error(), "workers_public_key_key") {
				return httpx.E(409, "key_already_registered", "this key is already registered")
			}
			return err
		}
		return audit.Log(ctx, tx, audit.Entry{ActorUserID: owner, ActorWorkerID: out.WorkerID, Action: "worker.registered",
			TargetType: "worker", TargetID: out.WorkerID, IP: ip, Metadata: map[string]any{"kind": req.Kind, "name": req.Name}})
	})
	if err != nil {
		return nil, err
	}
	out.CoordinatorPublicKey = protocol.B64(s.PubKey)
	return &out, nil
}

// Identity is an authenticated worker.
type Identity struct {
	WorkerID string
	OwnerID  string
	Kind     string
	Body     []byte
}

type ctxKey struct{}

// FromContext returns the authenticated worker.
func FromContext(ctx context.Context) *Identity {
	id, _ := ctx.Value(ctxKey{}).(*Identity)
	return id
}

// MaxBody bounds worker request bodies.
const MaxBody = 256 << 10

// Authenticate verifies the request signature, timestamp, and nonce
// (single-use within the skew window, tracked in Redis), and that the worker
// is active. The verified body is made available to the handler.
func (s *Service) Authenticate(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		fail := func(code, msg string) {
			httpx.WriteError(w, r, httpx.E(401, code, msg))
		}
		wid := r.Header.Get(protocol.HeaderWorkerID)
		if len(wid) != 36 {
			fail("unauthenticated_worker", "missing worker id")
			return
		}
		body, err := httpx.ReadBody(r, MaxBody)
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		var pub []byte
		var status, owner, kind string
		err = s.DB.QueryRow(r.Context(), `SELECT public_key, status, owner_user_id, kind FROM workers WHERE id=$1`, wid).Scan(&pub, &status, &owner, &kind)
		if err != nil {
			fail("unauthenticated_worker", "unknown worker")
			return
		}
		nonce := r.Header.Get(protocol.HeaderNonce)
		if err := protocol.VerifyRequest(pub, r.Method, r.URL.Path, r.Header.Get(protocol.HeaderTimestamp), nonce,
			r.Header.Get(protocol.HeaderSignature), body, s.now()); err != nil {
			fail("invalid_signature", err.Error())
			return
		}
		// Replay prevention: a nonce may be used once per worker inside the
		// accepted clock-skew window (2x so the window can't be straddled).
		ok, err := s.Redis.SetNX(r.Context(), "nonce:"+wid+":"+nonce, 1, 2*protocol.MaxClockSkew).Result()
		if err != nil {
			httpx.WriteError(w, r, httpx.E(503, "unavailable", "replay protection unavailable"))
			return
		}
		if !ok {
			fail("replayed_request", "nonce already used")
			return
		}
		if status != "active" {
			httpx.WriteError(w, r, httpx.E(403, "worker_"+status, "worker is "+status))
			return
		}
		id := &Identity{WorkerID: wid, OwnerID: owner, Kind: kind, Body: body}
		next(w, r.WithContext(context.WithValue(r.Context(), ctxKey{}, id)))
	}
}

// Heartbeat records liveness, telemetry and installed models. Only models
// whose reported SHA-256 matches the registry are recorded as installed.
func (s *Service) Heartbeat(ctx context.Context, workerID string, hb protocol.Heartbeat) (int, error) {
	switch hb.ThermalState {
	case "nominal", "fair", "serious", "critical", "unknown":
	case "":
		hb.ThermalState = "unknown"
	default:
		return 0, httpx.Invalid("thermal_state", "unknown thermal state")
	}
	if len(hb.Models) > 64 {
		return 0, httpx.Invalid("models", "too many models")
	}
	hw, _ := json.Marshal(hb.Hardware)
	metrics, _ := json.Marshal(hb)
	verified := 0
	err := pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `UPDATE workers SET hardware=$2, thermal_state=$3, accepting=$4, last_heartbeat_at=now() WHERE id=$1`,
			workerID, hw, hb.ThermalState, hb.Accepting); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO worker_heartbeats (worker_id, metrics) VALUES ($1,$2)`, workerID, metrics); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `DELETE FROM worker_models WHERE worker_id=$1`, workerID); err != nil {
			return err
		}
		for _, m := range hb.Models {
			tag, err := tx.Exec(ctx, `INSERT INTO worker_models (worker_id, model_id)
				SELECT $1, id FROM models WHERE slug=$2 AND sha256=$3 AND status IN ('approved','pending') ON CONFLICT DO NOTHING`,
				workerID, m.Slug, strings.ToLower(m.SHA256))
			if err != nil {
				return err
			}
			verified += int(tag.RowsAffected())
		}
		return nil
	})
	return verified, err
}

// PruneHeartbeats keeps heartbeat history bounded (7 days).
func (s *Service) PruneHeartbeats(ctx context.Context) error {
	_, err := s.DB.Exec(ctx, `DELETE FROM worker_heartbeats WHERE created_at < now() - interval '7 days'`)
	return err
}

// Worker is the owner/admin view of a worker.
type Worker struct {
	ID              string          `json:"id"`
	OwnerUserID     string          `json:"owner_user_id"`
	Kind            string          `json:"kind"`
	Name            string          `json:"name"`
	Region          string          `json:"region"`
	Status          string          `json:"status"`
	Online          bool            `json:"online"`
	Accepting       bool            `json:"accepting"`
	MaxConcurrency  int             `json:"max_concurrency"`
	ActiveJobs      int             `json:"active_jobs"`
	Hardware        json.RawMessage `json:"hardware"`
	ThermalState    string          `json:"thermal_state"`
	LastHeartbeatAt *time.Time      `json:"last_heartbeat_at"`
	JobsCompleted   int64           `json:"jobs_completed"`
	JobsFailed      int64           `json:"jobs_failed"`
	LeasesExpired   int64           `json:"leases_expired"`
	ObservedTPS     float64         `json:"observed_tokens_per_sec"`
	ObservedTTFTMS  float64         `json:"observed_ttft_ms"`
	Reliability     float64         `json:"reliability"`
	Models          []string        `json:"models"`
	CreditsEarned   int64           `json:"credits_earned"`
	CreatedAt       time.Time       `json:"created_at"`
	// Spot checks of this worker's answers by other owners' workers.
	VerificationsPassed int `json:"verifications_passed"`
	VerificationsFailed int `json:"verifications_failed"`
}

const workerCols = `w.id, w.owner_user_id, w.kind, w.name, w.region, w.status,
	(w.last_heartbeat_at > now() - $1::interval), w.accepting, w.max_concurrency,
	(SELECT count(*) FROM inference_jobs j WHERE j.assigned_worker_id=w.id AND j.status IN ('ASSIGNED','ACCEPTED','RUNNING')),
	w.hardware, w.thermal_state, w.last_heartbeat_at, w.jobs_completed, w.jobs_failed, w.leases_expired, w.observed_tps,
	w.observed_ttft_ms, ARRAY(SELECT m.slug FROM worker_models wm JOIN models m ON m.id=wm.model_id WHERE wm.worker_id=w.id ORDER BY m.slug),
	(SELECT COALESCE(sum(u.worker_reward),0) FROM usage_records u WHERE u.worker_id=w.id), w.created_at,
	w.verifications_passed, w.verifications_failed`

func scanWorker(r pgx.Row) (Worker, error) {
	var w Worker
	err := r.Scan(&w.ID, &w.OwnerUserID, &w.Kind, &w.Name, &w.Region, &w.Status, &w.Online, &w.Accepting, &w.MaxConcurrency,
		&w.ActiveJobs, &w.Hardware, &w.ThermalState, &w.LastHeartbeatAt, &w.JobsCompleted, &w.JobsFailed, &w.LeasesExpired,
		&w.ObservedTPS, &w.ObservedTTFTMS, &w.Models, &w.CreditsEarned, &w.CreatedAt,
		&w.VerificationsPassed, &w.VerificationsFailed)
	bad := w.JobsFailed + w.LeasesExpired
	w.Reliability = float64(w.JobsCompleted+1) / float64(w.JobsCompleted+bad+2)
	return w, err
}

// List returns workers. ownerID="" lists all (admin). status filters if set.
func (s *Service) List(ctx context.Context, ttl time.Duration, ownerID, status, q string, limit int) ([]Worker, error) {
	rows, err := s.DB.Query(ctx, `SELECT `+workerCols+` FROM workers w
		WHERE ($2='' OR w.owner_user_id::text=$2) AND ($3='' OR w.status=$3) AND ($4='' OR w.name ILIKE '%'||$4||'%' OR w.id::text=$4)
		ORDER BY w.created_at DESC LIMIT $5`, ttlString(ttl), ownerID, status, q, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Worker, error) { return scanWorker(r) })
}

// Get returns one worker, restricted to ownerID unless ownerID is "".
func (s *Service) Get(ctx context.Context, ttl time.Duration, id, ownerID string) (*Worker, error) {
	w, err := scanWorker(s.DB.QueryRow(ctx, `SELECT `+workerCols+` FROM workers w WHERE w.id::text=$2 AND ($3='' OR w.owner_user_id::text=$3)`,
		ttlString(ttl), id, ownerID))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, httpx.ErrNotFound
	}
	return &w, err
}

// SetStatus suspends, reinstates or revokes a worker (admin), audited.
func (s *Service) SetStatus(ctx context.Context, adminID, workerID, status, reason, ip string) error {
	if status != "active" && status != "suspended" && status != "revoked" {
		return httpx.Invalid("status", "status must be active, suspended or revoked")
	}
	return pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		var cur string
		if err := tx.QueryRow(ctx, `SELECT status FROM workers WHERE id::text=$1 FOR UPDATE`, workerID).Scan(&cur); err != nil {
			return httpx.ErrNotFound
		}
		if cur == "revoked" {
			return httpx.E(409, "worker_revoked", "revoked workers cannot change status; enrol a new key")
		}
		if _, err := tx.Exec(ctx, `UPDATE workers SET status=$2, accepting = accepting AND $2='active',
			revoked_at = CASE WHEN $2='revoked' THEN now() ELSE revoked_at END WHERE id=$1`, workerID, status); err != nil {
			return err
		}
		return audit.Log(ctx, tx, audit.Entry{ActorUserID: adminID, Action: "worker.status." + status, TargetType: "worker",
			TargetID: workerID, IP: ip, Metadata: map[string]any{"from": cur, "reason": reason}})
	})
}

// RevokeOwn lets an owner revoke their own worker.
func (s *Service) RevokeOwn(ctx context.Context, ownerID, workerID, ip string) error {
	tag, err := s.DB.Exec(ctx, `UPDATE workers SET status='revoked', accepting=false, revoked_at=now()
		WHERE id::text=$1 AND owner_user_id=$2 AND status <> 'revoked'`, workerID, ownerID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return httpx.ErrNotFound
	}
	return audit.Log(ctx, s.DB, audit.Entry{ActorUserID: ownerID, Action: "worker.revoked_by_owner", TargetType: "worker", TargetID: workerID, IP: ip})
}

func ttlString(d time.Duration) string {
	return fmt.Sprintf("%d seconds", int(d.Seconds()))
}
