// Package inference implements the shared-inference job lifecycle:
//
//	CREATED → QUEUED → ASSIGNED → ACCEPTED → RUNNING → COMPLETED
//	failure: RETRYING (→ QUEUED), EXPIRED, FAILED, CANCELLED
//
// PostgreSQL is the only source of truth: the queue is the inference_jobs
// table, assignment happens under row locks, and every state change appends
// to job_events, which is what clients stream (and replay after reconnecting).
// Each assignment carries a lease with a fencing token; reports carrying a
// stale token are rejected, so a slow or partitioned worker can never
// overwrite the result of the worker that replaced it.
package inference

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/collective-ai/collective/backend/internal/auth"
	"github.com/collective-ai/collective/backend/internal/config"
	"github.com/collective-ai/collective/backend/internal/credits"
	"github.com/collective-ai/collective/backend/internal/httpx"
	"github.com/collective-ai/collective/backend/internal/models"
	"github.com/collective-ai/collective/backend/internal/notify"
	"github.com/collective-ai/collective/network/protocol"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Status values.
const (
	Created   = "CREATED"
	Queued    = "QUEUED"
	Assigned  = "ASSIGNED"
	Accepted  = "ACCEPTED"
	Running   = "RUNNING"
	Completed = "COMPLETED"
	Expired   = "EXPIRED"
	Failed    = "FAILED"
	Retrying  = "RETRYING"
	Cancelled = "CANCELLED"
)

// Terminal reports whether a status is final.
func Terminal(s string) bool {
	return s == Completed || s == Expired || s == Failed || s == Cancelled
}

// transitions lists every legal state change. Anything else is a bug or an
// attack and is refused.
var transitions = map[string][]string{
	Created:  {Queued, Cancelled},
	Queued:   {Assigned, Expired, Cancelled},
	Assigned: {Accepted, Retrying, Failed, Cancelled},
	Accepted: {Running, Completed, Retrying, Failed, Cancelled},
	Running:  {Completed, Retrying, Failed, Cancelled},
	Retrying: {Queued, Failed, Cancelled},
}

// CanTransition validates a state change.
func CanTransition(from, to string) bool {
	for _, t := range transitions[from] {
		if t == to {
			return true
		}
	}
	return false
}

// Service runs the job lifecycle.
type Service struct {
	DB     *pgxpool.Pool
	Cfg    *config.Config
	Models *models.Registry
	Hub    *notify.Hub
	Now    func() time.Time
	// VerifyRoll overrides the spot-check dice (0..99) in tests.
	VerifyRoll func() int
}

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

// SubmitRequest is a shared inference request.
type SubmitRequest struct {
	Model          string                    `json:"model"`
	Messages       []protocol.ChatMessage    `json:"messages"`
	Params         protocol.GenerationParams `json:"params"`
	ConversationID string                    `json:"conversation_id,omitempty"`
	IdempotencyKey string                    `json:"idempotency_key"`
}

// Job is the client view of a job.
type Job struct {
	ID               string     `json:"id"`
	Status           string     `json:"status"`
	Model            string     `json:"model"`
	ConversationID   *string    `json:"conversation_id"`
	Attempts         int        `json:"attempts"`
	MaxAttempts      int        `json:"max_attempts"`
	QueuePosition    *int       `json:"queue_position,omitempty"`
	Source           *Source    `json:"source"`
	Output           string     `json:"output"`
	FinishReason     *string    `json:"finish_reason"`
	PromptTokens     int        `json:"prompt_tokens"`
	CompletionTokens int        `json:"completion_tokens"`
	CreditsReserved  int64      `json:"credits_reserved"`
	CreditsCharged   int64      `json:"credits_charged"`
	Error            *string    `json:"error"`
	CreatedAt        time.Time  `json:"created_at"`
	StartedAt        *time.Time `json:"started_at"`
	FirstTokenAt     *time.Time `json:"first_token_at"`
	CompletedAt      *time.Time `json:"completed_at"`
	LastSeq          int        `json:"last_event_seq"`
	Reused           bool       `json:"idempotent_replay,omitempty"`
}

// Source says where a job actually ran. It is never "local": jobs on this
// service always run on a shared worker.
type Source struct {
	Execution  string `json:"execution"` // always "shared"
	WorkerKind string `json:"worker_kind"`
	WorkerRef  string `json:"worker_ref"` // short, non-identifying reference
	Region     string `json:"region"`
}

// Limits on requests.
const (
	MaxMessages        = 200
	MaxMessageChars    = 32_000
	MaxTotalChars      = 120_000
	DefaultMaxTokens   = 512
	MaxTokensCeiling   = 4096
	ConsentShared      = "shared_inference"
	maxOutputBytesPerT = 32
)

// Validate checks a submit request.
func (r *SubmitRequest) Validate(ctxLen int) error {
	if len(r.Messages) == 0 || len(r.Messages) > MaxMessages {
		return httpx.Invalid("messages", fmt.Sprintf("messages must contain 1 to %d items", MaxMessages))
	}
	total := 0
	for i, m := range r.Messages {
		switch m.Role {
		case "system", "user", "assistant":
		default:
			return httpx.Invalid(fmt.Sprintf("messages[%d].role", i), "role must be system, user or assistant")
		}
		n := utf8.RuneCountInString(m.Content)
		if n > MaxMessageChars || !utf8.ValidString(m.Content) {
			return httpx.Invalid(fmt.Sprintf("messages[%d].content", i), "content must be valid UTF-8 of at most 32000 characters")
		}
		total += n
	}
	if total > MaxTotalChars {
		return httpx.Invalid("messages", "conversation is too long; start a new conversation or trim history")
	}
	if r.Messages[len(r.Messages)-1].Role != "user" {
		return httpx.Invalid("messages", "the last message must be from the user")
	}
	p := &r.Params
	if p.MaxTokens == 0 {
		p.MaxTokens = DefaultMaxTokens
	}
	if p.MaxTokens < 1 || p.MaxTokens > MaxTokensCeiling || p.MaxTokens >= ctxLen {
		return httpx.Invalid("max_tokens", fmt.Sprintf("max_tokens must be 1 to %d", MaxTokensCeiling))
	}
	if p.Temperature != nil && (*p.Temperature < 0 || *p.Temperature > 2) {
		return httpx.Invalid("temperature", "temperature must be between 0 and 2")
	}
	if p.TopP != nil && (*p.TopP <= 0 || *p.TopP > 1) {
		return httpx.Invalid("top_p", "top_p must be in (0, 1]")
	}
	if len(p.Stop) > 4 {
		return httpx.Invalid("stop", "at most 4 stop sequences")
	}
	for _, s := range p.Stop {
		if s == "" || len(s) > 64 {
			return httpx.Invalid("stop", "stop sequences must be 1 to 64 bytes")
		}
	}
	if r.IdempotencyKey == "" || len(r.IdempotencyKey) > 128 {
		return httpx.Invalid("idempotency_key", "idempotency_key is required (1 to 128 characters)")
	}
	return nil
}

// promptBytes is an upper bound on prompt tokens: no tokenizer in use emits
// more than one token per byte, plus a per-message chat-template allowance.
func promptBytes(msgs []protocol.ChatMessage) int {
	n := 32
	for _, m := range msgs {
		n += len(m.Content) + 16
	}
	return n
}

// estimatePromptTokens is a deliberately pessimistic estimate for reserving
// credits (≈3 bytes/token; real BPE tokenizers average closer to 4).
func estimatePromptTokens(msgs []protocol.ChatMessage) int { return promptBytes(msgs)/3 + 1 }

func requestHash(r *SubmitRequest) string {
	b, _ := json.Marshal(struct {
		M string
		X []protocol.ChatMessage
		P protocol.GenerationParams
		C string
	}{r.Model, r.Messages, r.Params, r.ConversationID})
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

// HasConsent reports the user's latest decision for a consent type.
func HasConsent(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, userID, kind string) (bool, error) {
	var granted bool
	err := q.QueryRow(ctx, `SELECT granted FROM consent_records WHERE user_id=$1 AND consent_type=$2 ORDER BY created_at DESC LIMIT 1`, userID, kind).Scan(&granted)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	return granted, err
}

// EligibleWorkerCount counts online, accepting, active workers with the model.
func (s *Service) EligibleWorkerCount(ctx context.Context, modelID string) (int, error) {
	var n int
	err := s.DB.QueryRow(ctx, `SELECT count(*) FROM workers w JOIN worker_models wm ON wm.worker_id=w.id
		WHERE wm.model_id=$1 AND w.status='active' AND w.accepting AND w.last_heartbeat_at > now() - make_interval(secs => $2)`,
		modelID, s.Cfg.HeartbeatTTL.Seconds()).Scan(&n)
	return n, err
}

// ErrNoCapacity means no shared worker can serve the model right now. The
// client must offer local inference; the server never switches modes itself.
var ErrNoCapacity = &httpx.Error{Status: 503, Code: "no_shared_capacity",
	Message: "no shared worker is available for this model right now; you can run it locally on your device instead",
	Details: map[string]any{"local_inference_available": true}}

// Submit validates, checks consent and privacy, reserves credits and queues a
// job. Re-submitting the same idempotency key returns the original job.
func (s *Service) Submit(ctx context.Context, p *auth.Principal, req SubmitRequest) (*Job, error) {
	m, err := s.Models.Get(ctx, req.Model, false)
	if err != nil {
		return nil, err
	}
	if err := req.Validate(m.ContextLength); err != nil {
		return nil, err
	}
	// Consumer sessions need explicit, recorded consent to shared processing.
	// API-key traffic is covered by developer terms accepted at key creation.
	if p.APIKeyID == "" {
		ok, err := HasConsent(ctx, s.DB, p.UserID, ConsentShared)
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, httpx.E(403, "shared_consent_required",
				"shared processing is off. Shared requests are read by an independently operated worker; enable it in Privacy, or use local inference")
		}
	}
	var convArg any
	if req.ConversationID != "" {
		var privacy string
		err := s.DB.QueryRow(ctx, `SELECT privacy FROM conversations WHERE id::text=$1 AND user_id=$2`, req.ConversationID, p.UserID).Scan(&privacy)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.E(404, "conversation_not_found", "conversation not found")
		}
		if err != nil {
			return nil, err
		}
		if privacy == "local_only" {
			return nil, httpx.E(409, "conversation_local_only", "this conversation is set to local-only; it will not be sent to shared workers")
		}
		convArg = req.ConversationID
	}

	// Idempotent replay check before capacity, so a retry after a dropped
	// response always finds its job.
	if j, err := s.findByKey(ctx, p.UserID, req.IdempotencyKey); err == nil {
		if j.hash != requestHash(&req) {
			return nil, httpx.E(409, "idempotency_conflict", "this idempotency key was used with a different request")
		}
		j.Job.Reused = true
		return &j.Job, nil
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}

	n, err := s.EligibleWorkerCount(ctx, m.ID)
	if err != nil {
		return nil, err
	}
	if n == 0 {
		return nil, ErrNoCapacity
	}

	reserve := m.Pricing().Cost(estimatePromptTokens(req.Messages), req.Params.MaxTokens)
	reqJSON, _ := json.Marshal(map[string]any{"messages": req.Messages, "params": req.Params, "hash": requestHash(&req)})
	var apiKey any
	if p.APIKeyID != "" {
		apiKey = p.APIKeyID
	}
	var jobID string
	err = pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		err := tx.QueryRow(ctx, `INSERT INTO inference_jobs (user_id, api_key_id, conversation_id, model_id, status, idempotency_key,
			request, max_tokens, max_attempts, credits_reserved, queue_deadline, queued_at)
			VALUES ($1,$2,$3,$4,'QUEUED',$5,$6,$7,$8,$9,$10, now()) RETURNING id`,
			p.UserID, apiKey, convArg, m.ID, req.IdempotencyKey, reqJSON, req.Params.MaxTokens, s.Cfg.MaxAttempts, reserve,
			s.now().Add(s.Cfg.QueueTimeout)).Scan(&jobID)
		if err != nil {
			return err
		}
		if err := credits.Hold(ctx, tx, p.UserID, jobID, reserve); err != nil {
			return err
		}
		if convArg != nil {
			last := req.Messages[len(req.Messages)-1]
			if _, err := tx.Exec(ctx, `INSERT INTO messages (conversation_id, role, content, model_slug, source, job_id)
				VALUES ($1,'user',$2,$3,'shared',$4)`, convArg, last.Content, m.Slug, jobID); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `UPDATE conversations SET updated_at=now() WHERE id=$1`, convArg); err != nil {
				return err
			}
		}
		if err := appendEvent(ctx, tx, jobID, "status", map[string]any{"status": Created}); err != nil {
			return err
		}
		return appendEvent(ctx, tx, jobID, "status", map[string]any{"status": Queued, "eligible_workers": n})
	})
	if err != nil {
		// A concurrent duplicate with the same key lost the race: return the winner.
		if strings.Contains(err.Error(), "inference_jobs_user_id_idempotency_key_key") {
			if j, e := s.findByKey(ctx, p.UserID, req.IdempotencyKey); e == nil {
				j.Job.Reused = true
				return &j.Job, nil
			}
		}
		return nil, err
	}
	s.Hub.Publish(ctx, "scheduler")
	return s.Get(ctx, p.UserID, jobID)
}

type jobWithHash struct {
	Job
	hash string
}

func (s *Service) findByKey(ctx context.Context, userID, key string) (*jobWithHash, error) {
	var id, hash string
	err := s.DB.QueryRow(ctx, `SELECT id, request->>'hash' FROM inference_jobs WHERE user_id=$1 AND idempotency_key=$2`, userID, key).Scan(&id, &hash)
	if err != nil {
		return nil, err
	}
	j, err := s.Get(ctx, userID, id)
	if err != nil {
		return nil, err
	}
	return &jobWithHash{*j, hash}, nil
}

// Get returns a job owned by userID (userID "" = any, for admins).
func (s *Service) Get(ctx context.Context, userID, id string) (*Job, error) {
	var j Job
	var wKind, wID, wRegion *string
	err := s.DB.QueryRow(ctx, `SELECT j.id, j.status, m.slug, j.conversation_id::text, j.attempts, j.max_attempts, j.output_text,
		j.finish_reason, j.prompt_tokens, j.completion_tokens, j.credits_reserved, j.credits_charged, j.error, j.created_at,
		j.started_at, j.first_token_at, j.completed_at, COALESCE((SELECT max(seq) FROM job_events e WHERE e.job_id=j.id),0),
		w.kind, w.id::text, w.region,
		CASE WHEN j.status='QUEUED' THEN (SELECT count(*) FROM inference_jobs q WHERE q.status='QUEUED'
		     AND (q.priority > j.priority OR (q.priority=j.priority AND q.created_at < j.created_at))) END
		FROM inference_jobs j JOIN models m ON m.id=j.model_id LEFT JOIN workers w ON w.id=j.assigned_worker_id
		WHERE j.id::text=$1 AND ($2='' OR j.user_id::text=$2)`, id, userID).
		Scan(&j.ID, &j.Status, &j.Model, &j.ConversationID, &j.Attempts, &j.MaxAttempts, &j.Output, &j.FinishReason,
			&j.PromptTokens, &j.CompletionTokens, &j.CreditsReserved, &j.CreditsCharged, &j.Error, &j.CreatedAt,
			&j.StartedAt, &j.FirstTokenAt, &j.CompletedAt, &j.LastSeq, &wKind, &wID, &wRegion, &j.QueuePosition)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, httpx.E(404, "job_not_found", "job not found")
	}
	if err != nil {
		return nil, err
	}
	if wKind != nil {
		j.Source = &Source{Execution: "shared", WorkerKind: *wKind, WorkerRef: (*wID)[:8], Region: *wRegion}
	}
	return &j, nil
}

// List returns a user's recent jobs.
func (s *Service) List(ctx context.Context, userID string, limit int) ([]Job, error) {
	rows, err := s.DB.Query(ctx, `SELECT id FROM inference_jobs WHERE user_id=$1 ORDER BY created_at DESC LIMIT $2`, userID, limit)
	if err != nil {
		return nil, err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, err
	}
	out := make([]Job, 0, len(ids))
	for _, id := range ids {
		j, err := s.Get(ctx, userID, id)
		if err != nil {
			return nil, err
		}
		out = append(out, *j)
	}
	return out, nil
}

// Cancel stops a job. Credits held for it are released; no charge is made.
// A worker mid-generation learns of the cancellation on its next report.
func (s *Service) Cancel(ctx context.Context, userID, id string) (*Job, error) {
	err := pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		var status string
		err := tx.QueryRow(ctx, `SELECT status FROM inference_jobs WHERE id::text=$1 AND ($2='' OR user_id::text=$2) FOR UPDATE`, id, userID).Scan(&status)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpx.E(404, "job_not_found", "job not found")
		}
		if err != nil {
			return err
		}
		if Terminal(status) {
			return nil // idempotent
		}
		if _, err := tx.Exec(ctx, `UPDATE inference_jobs SET status='CANCELLED', completed_at=now(), updated_at=now(), finish_reason='cancelled' WHERE id=$1`, id); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE job_leases SET released_at=now() WHERE job_id=$1 AND released_at IS NULL`, id); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE job_attempts SET status='CANCELLED', ended_at=now() WHERE job_id=$1 AND ended_at IS NULL`, id); err != nil {
			return err
		}
		if err := credits.Release(ctx, tx, id); err != nil {
			return err
		}
		return appendEvent(ctx, tx, id, "status", map[string]any{"status": Cancelled})
	})
	if err != nil {
		return nil, err
	}
	s.Hub.Publish(ctx, "job:"+id)
	return s.Get(ctx, userID, id)
}

// Event is one entry of the job event log.
type Event struct {
	Seq       int             `json:"seq"`
	Type      string          `json:"type"`
	Data      json.RawMessage `json:"data"`
	CreatedAt time.Time       `json:"created_at"`
}

// Events returns events after seq.
func (s *Service) Events(ctx context.Context, jobID string, after, limit int) ([]Event, error) {
	rows, err := s.DB.Query(ctx, `SELECT seq, type, data, created_at FROM job_events WHERE job_id=$1 AND seq>$2 ORDER BY seq LIMIT $3`, jobID, after, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Event, error) {
		var e Event
		err := r.Scan(&e.Seq, &e.Type, &e.Data, &e.CreatedAt)
		return e, err
	})
}

// appendEvent adds the next event. Callers must hold the job row lock, which
// serialises sequence numbers.
func appendEvent(ctx context.Context, tx pgx.Tx, jobID, typ string, data any) error {
	b, err := json.Marshal(data)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO job_events (job_id, seq, type, data)
		VALUES ($1, COALESCE((SELECT max(seq) FROM job_events WHERE job_id=$1),0)+1, $2, $3)`, jobID, typ, b)
	return err
}
