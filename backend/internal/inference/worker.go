package inference

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/collective-ai/collective/backend/internal/credits"
	"github.com/collective-ai/collective/backend/internal/httpx"
	"github.com/collective-ai/collective/network/protocol"
	"github.com/jackc/pgx/v5"
)

var (
	errStaleLease = httpx.E(409, "stale_lease", "lease is no longer valid for this worker; stop work on this job")
	errCancelled  = httpx.E(409, "job_cancelled", "the job was cancelled; stop generating")
)

// lockedJob is the job state needed to validate a worker report.
type lockedJob struct {
	ID, UserID, Status, ModelID string
	AssignedWorker              *string
	Epoch                       int64
	MaxTokens, Attempts         int
	MaxAttempts                 int
	OutputLen                   int
	Request                     json.RawMessage
	ConversationID              *string
	APIKeyID                    *string
	StartedAt, FirstTokenAt     *time.Time
	VerifiesJobID               *string // set on a spot-check copy
}

// lockForWorker locks the job and checks the caller holds its current lease.
func lockForWorker(ctx context.Context, tx pgx.Tx, jobID, workerID string, fencing int64) (*lockedJob, error) {
	var j lockedJob
	err := tx.QueryRow(ctx, `SELECT id, user_id, status, model_id, assigned_worker_id::text, lease_epoch, max_tokens, attempts, max_attempts,
		octet_length(output_text), request, conversation_id::text, api_key_id::text, started_at, first_token_at, verifies_job_id::text
		FROM inference_jobs WHERE id::text=$1 FOR UPDATE`, jobID).
		Scan(&j.ID, &j.UserID, &j.Status, &j.ModelID, &j.AssignedWorker, &j.Epoch, &j.MaxTokens, &j.Attempts, &j.MaxAttempts,
			&j.OutputLen, &j.Request, &j.ConversationID, &j.APIKeyID, &j.StartedAt, &j.FirstTokenAt, &j.VerifiesJobID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, httpx.E(404, "job_not_found", "job not found")
	}
	if err != nil {
		return nil, err
	}
	if j.AssignedWorker == nil || *j.AssignedWorker != workerID || j.Epoch != fencing {
		return nil, errStaleLease
	}
	if j.Status == Cancelled {
		return &j, errCancelled
	}
	var live bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM job_leases WHERE job_id=$1 AND fencing_token=$2 AND worker_id=$3
		AND released_at IS NULL AND expires_at > now())`, j.ID, fencing, workerID).Scan(&live); err != nil {
		return nil, err
	}
	if !live {
		return nil, errStaleLease
	}
	return &j, nil
}

func (s *Service) extendLease(ctx context.Context, tx pgx.Tx, jobID string, fencing int64) error {
	_, err := tx.Exec(ctx, `UPDATE job_leases SET expires_at=$3 WHERE job_id=$1 AND fencing_token=$2 AND released_at IS NULL`,
		jobID, fencing, s.now().Add(s.Cfg.LeaseTTL))
	return err
}

// Poll returns the oldest live assignment for a worker, or nil. The same
// assignment is re-delivered until accepted or its lease expires, so a lost
// response is harmless.
func (s *Service) Poll(ctx context.Context, workerID string) (*protocol.Assignment, error) {
	var lease, req json.RawMessage
	err := s.DB.QueryRow(ctx, `SELECT l.signed_lease, j.request FROM job_leases l JOIN inference_jobs j ON j.id=l.job_id
		WHERE l.worker_id=$1 AND l.released_at IS NULL AND l.expires_at > now() AND j.status='ASSIGNED' AND j.lease_epoch=l.fencing_token
		ORDER BY l.issued_at LIMIT 1`, workerID).Scan(&lease, &req)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var a protocol.Assignment
	if err := json.Unmarshal(lease, &a.Lease); err != nil {
		return nil, err
	}
	var r struct {
		Messages []protocol.ChatMessage    `json:"messages"`
		Params   protocol.GenerationParams `json:"params"`
	}
	if err := json.Unmarshal(req, &r); err != nil {
		return nil, err
	}
	a.Messages, a.Params = r.Messages, r.Params
	return &a, nil
}

// Accept moves ASSIGNED → ACCEPTED and extends the lease.
func (s *Service) Accept(ctx context.Context, workerID, jobID string, fencing int64) error {
	err := pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		j, err := lockForWorker(ctx, tx, jobID, workerID, fencing)
		if err != nil {
			return err
		}
		if j.Status != Assigned {
			if j.Status == Accepted || j.Status == Running {
				return nil // duplicate accept
			}
			return errStaleLease
		}
		if _, err := tx.Exec(ctx, `UPDATE inference_jobs SET status='ACCEPTED', started_at=now(), updated_at=now() WHERE id=$1`, j.ID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE job_attempts SET status='ACCEPTED' WHERE job_id=$1 AND attempt_no=$2`, j.ID, j.Attempts); err != nil {
			return err
		}
		if err := s.extendLease(ctx, tx, j.ID, fencing); err != nil {
			return err
		}
		return appendEvent(ctx, tx, j.ID, "status", map[string]any{"status": Accepted, "attempt": j.Attempts})
	})
	if err == nil {
		s.Hub.Publish(ctx, "job:"+jobID)
	}
	return err
}

// Reject declines an assignment; the job is re-queued for another worker.
func (s *Service) Reject(ctx context.Context, workerID, jobID string, fencing int64, reason string) error {
	err := pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		j, err := lockForWorker(ctx, tx, jobID, workerID, fencing)
		if err != nil {
			return err
		}
		return s.requeue(ctx, tx, j, workerID, "REJECTED", "worker declined: "+truncate(reason, 200))
	})
	if err == nil {
		s.Hub.Publish(ctx, "job:"+jobID)
		s.Hub.Publish(ctx, "scheduler")
	}
	return err
}

// AppendOutput records streamed output. It returns cancel=true when the job
// was cancelled so the worker stops generating.
func (s *Service) AppendOutput(ctx context.Context, workerID, jobID string, b protocol.JobEventBatch) (cancel bool, err error) {
	if b.Delta == "" {
		return false, httpx.Invalid("delta", "delta must not be empty")
	}
	if b.Tokens < 0 || b.Tokens > 4096 {
		return false, httpx.Invalid("tokens", "tokens out of range")
	}
	dup := false
	err = pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		j, err := lockForWorker(ctx, tx, jobID, workerID, b.FencingToken)
		if err != nil {
			return err
		}
		if j.Status != Accepted && j.Status != Running {
			return errStaleLease
		}
		// Retry safety: with an offset, a batch whose response was lost can be
		// resent. A batch that already landed is acknowledged, not re-applied.
		if b.Offset != nil {
			switch off := *b.Offset; {
			case off == int64(j.OutputLen):
			case off+int64(len(b.Delta)) == int64(j.OutputLen):
				dup = true
				return s.extendLease(ctx, tx, j.ID, b.FencingToken)
			default:
				return httpx.E(409, "offset_mismatch", "batch offset does not match stored output")
			}
		}
		// Output can't plausibly exceed max_tokens × 32 bytes; a worker
		// streaming more is misbehaving.
		if j.OutputLen+len(b.Delta) > j.MaxTokens*maxOutputBytesPerT {
			return httpx.E(422, "output_limit_exceeded", "output exceeds the job's token budget")
		}
		if j.Status == Accepted {
			if _, err := tx.Exec(ctx, `UPDATE inference_jobs SET status='RUNNING', first_token_at=now() WHERE id=$1`, j.ID); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `UPDATE job_attempts SET status='RUNNING' WHERE job_id=$1 AND attempt_no=$2`, j.ID, j.Attempts); err != nil {
				return err
			}
			if err := appendEvent(ctx, tx, j.ID, "status", map[string]any{"status": Running, "attempt": j.Attempts}); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, `UPDATE inference_jobs SET output_text=output_text||$2, updated_at=now() WHERE id=$1`, j.ID, b.Delta); err != nil {
			return err
		}
		if err := s.extendLease(ctx, tx, j.ID, b.FencingToken); err != nil {
			return err
		}
		return appendEvent(ctx, tx, j.ID, "delta", map[string]any{"text": b.Delta, "attempt": j.Attempts})
	})
	if errors.Is(err, errCancelled) {
		return true, nil
	}
	if err == nil && !dup {
		s.Hub.Publish(ctx, "job:"+jobID)
	}
	return false, err
}

// Complete finalises a job, bounding the worker's token claims with
// coordinator-side limits, then settles credits and records usage.
func (s *Service) Complete(ctx context.Context, workerID, ownerID, jobID string, c protocol.JobCompletion) error {
	switch c.FinishReason {
	case "stop", "length":
	default:
		return httpx.Invalid("finish_reason", "finish_reason must be stop or length")
	}
	spotChecked := false
	err := pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		j, err := lockForWorker(ctx, tx, jobID, workerID, c.FencingToken)
		if err != nil {
			return err
		}
		if j.Status != Accepted && j.Status != Running {
			return errStaleLease
		}
		var req struct {
			Messages []protocol.ChatMessage `json:"messages"`
		}
		_ = json.Unmarshal(j.Request, &req)

		// Never trust usage claims: each token yields ≥1 byte of output, the
		// prompt can't exceed its byte length plus template overhead, and
		// completion can't exceed max_tokens.
		completion := clamp(c.CompletionTokens, 0, min(j.MaxTokens, j.OutputLen))
		if j.OutputLen > 0 && completion == 0 {
			completion = 1
		}
		prompt := clamp(c.PromptTokens, 1, promptBytes(req.Messages))

		var pin, pout int64
		var slug string
		if err := tx.QueryRow(ctx, `SELECT price_input_per_mtok, price_output_per_mtok, slug FROM models WHERE id=$1`, j.ModelID).Scan(&pin, &pout, &slug); err != nil {
			return err
		}
		cost := credits.Pricing{InputPerMTok: pin, OutputPerMTok: pout}.Cost(prompt, completion)
		var st credits.Settlement
		if j.VerifiesJobID != nil {
			// A spot-check copy: compare before the status change wipes it,
			// and the platform (not the requester) pays the verifier.
			if err := judgeCopy(ctx, tx, j.ID, *j.VerifiesJobID, workerID); err != nil {
				return err
			}
			st, err = payVerifier(ctx, tx, j.ID, ownerID, cost, s.Cfg.WorkerRewardBPS)
		} else {
			st, err = credits.Settle(ctx, tx, j.ID, j.UserID, ownerID, cost, s.Cfg.WorkerRewardBPS)
		}
		if err != nil {
			return err
		}
		if spotChecked, err = s.maybeSpotCheck(ctx, tx, j, workerID, ownerID, st); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE inference_jobs SET status='COMPLETED', completed_at=now(), updated_at=now(), finish_reason=$2,
			prompt_tokens=$3, completion_tokens=$4, credits_charged=$5 WHERE id=$1`, j.ID, c.FinishReason, prompt, completion, st.Charged); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE job_leases SET released_at=now() WHERE job_id=$1 AND released_at IS NULL`, j.ID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE job_attempts SET status='COMPLETED', ended_at=now() WHERE job_id=$1 AND attempt_no=$2`, j.ID, j.Attempts); err != nil {
			return err
		}
		// Coordinator-measured performance: throughput from first token to
		// completion, TTFT from acceptance. Exponential moving average.
		now := s.now()
		tps, ttft := 0.0, 0.0
		if j.FirstTokenAt != nil && completion > 1 {
			if d := now.Sub(*j.FirstTokenAt).Seconds(); d > 0.05 {
				tps = float64(completion-1) / d
			}
		}
		if j.FirstTokenAt != nil && j.StartedAt != nil {
			ttft = float64(j.FirstTokenAt.Sub(*j.StartedAt).Milliseconds())
		}
		if _, err := tx.Exec(ctx, `UPDATE workers SET jobs_completed=jobs_completed+1,
			observed_tps = CASE WHEN $2 <= 0 THEN observed_tps WHEN observed_tps=0 THEN $2 ELSE observed_tps*0.8 + $2*0.2 END,
			observed_ttft_ms = CASE WHEN $3 <= 0 THEN observed_ttft_ms WHEN observed_ttft_ms=0 THEN $3 ELSE observed_ttft_ms*0.8 + $3*0.2 END
			WHERE id=$1`, workerID, tps, ttft); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO usage_records (user_id, api_key_id, job_id, model_id, worker_id, prompt_tokens,
			completion_tokens, credits_charged, worker_reward, platform_fee) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
			j.UserID, j.APIKeyID, j.ID, j.ModelID, workerID, prompt, completion, st.Charged, st.Reward, st.Fee); err != nil {
			return err
		}
		if j.ConversationID != nil {
			if _, err := tx.Exec(ctx, `INSERT INTO messages (conversation_id, role, content, model_slug, source, job_id)
				SELECT $1, 'assistant', output_text, $2, 'shared', id FROM inference_jobs WHERE id=$3`, *j.ConversationID, slug, j.ID); err != nil {
				return err
			}
		}
		if err := appendEvent(ctx, tx, j.ID, "usage", map[string]any{"prompt_tokens": prompt, "completion_tokens": completion,
			"credits_charged": st.Charged, "self_hosted": st.SelfDeal, "tokens_per_sec": tps}); err != nil {
			return err
		}
		return appendEvent(ctx, tx, j.ID, "status", map[string]any{"status": Completed, "finish_reason": c.FinishReason})
	})
	if err == nil {
		s.Hub.Publish(ctx, "job:"+jobID)
		if spotChecked {
			s.Hub.Publish(ctx, "scheduler")
		}
	}
	return err
}

// Fail records a failed attempt; retryable failures are re-queued on
// another worker until max_attempts.
func (s *Service) Fail(ctx context.Context, workerID, jobID string, f protocol.JobFailure) error {
	err := pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		j, err := lockForWorker(ctx, tx, jobID, workerID, f.FencingToken)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE workers SET jobs_failed=jobs_failed+1 WHERE id=$1`, workerID); err != nil {
			return err
		}
		reason := truncate(f.Reason, 300)
		if !f.Retryable {
			return s.finalFail(ctx, tx, j, "FAILED", "worker reported a non-retryable error: "+reason)
		}
		return s.requeue(ctx, tx, j, workerID, "FAILED", reason)
	})
	if err == nil {
		s.Hub.Publish(ctx, "job:"+jobID)
		s.Hub.Publish(ctx, "scheduler")
	}
	return err
}

// requeue ends the current attempt and either re-queues the job (excluding
// that worker) or fails it when attempts are exhausted. Any partial output
// is discarded and clients are told to reset what they displayed.
// maxOffersPerAttempt bounds how many times a job may be offered and declined.
const maxOffersPerAttempt = 4

func (s *Service) requeue(ctx context.Context, tx pgx.Tx, j *lockedJob, workerID, attemptStatus, reason string) error {
	if _, err := tx.Exec(ctx, `UPDATE job_attempts SET status=$3, ended_at=now(), error=$4 WHERE job_id=$1 AND attempt_no=$2`,
		j.ID, j.Attempts, attemptStatus, reason); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `UPDATE job_leases SET released_at=now() WHERE job_id=$1 AND released_at IS NULL`, j.ID); err != nil {
		return err
	}
	// A worker declining an offer before running anything (unplugged phone,
	// model missing) doesn't use up the job's retry budget; only attempts
	// that actually ran or went silent do. Offers are still bounded overall.
	var counted int
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM job_attempts WHERE job_id=$1 AND status <> 'REJECTED'`, j.ID).Scan(&counted); err != nil {
		return err
	}
	if counted >= j.MaxAttempts || j.Attempts >= j.MaxAttempts*maxOffersPerAttempt {
		return s.finalFail(ctx, tx, j, "", "all attempts failed; last error: "+reason)
	}
	if _, err := tx.Exec(ctx, `UPDATE inference_jobs SET status='QUEUED', assigned_worker_id=NULL, output_text='',
		excluded_workers=array_append(excluded_workers, $2::uuid), started_at=NULL, first_token_at=NULL,
		queue_deadline=$3, updated_at=now() WHERE id=$1`, j.ID, workerID, s.now().Add(s.Cfg.QueueTimeout)); err != nil {
		return err
	}
	if err := appendEvent(ctx, tx, j.ID, "status", map[string]any{"status": Retrying, "reset_output": j.OutputLen > 0 || j.Status == Running,
		"attempt": j.Attempts, "reason": reason}); err != nil {
		return err
	}
	return appendEvent(ctx, tx, j.ID, "status", map[string]any{"status": Queued})
}

func (s *Service) finalFail(ctx context.Context, tx pgx.Tx, j *lockedJob, attemptStatus, msg string) error {
	if attemptStatus != "" {
		if _, err := tx.Exec(ctx, `UPDATE job_attempts SET status=$3, ended_at=now(), error=$4 WHERE job_id=$1 AND attempt_no=$2 AND ended_at IS NULL`,
			j.ID, j.Attempts, attemptStatus, msg); err != nil {
			return err
		}
	}
	if _, err := tx.Exec(ctx, `UPDATE job_leases SET released_at=now() WHERE job_id=$1 AND released_at IS NULL`, j.ID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `UPDATE inference_jobs SET status='FAILED', error=$2, completed_at=now(), updated_at=now() WHERE id=$1`, j.ID, msg); err != nil {
		return err
	}
	if err := credits.Release(ctx, tx, j.ID); err != nil {
		return err
	}
	return appendEvent(ctx, tx, j.ID, "status", map[string]any{"status": Failed, "error": msg})
}

func clamp(v, lo, hi int) int {
	if hi < lo {
		hi = lo
	}
	return max(lo, min(v, hi))
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n]
}
