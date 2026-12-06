package inference

import (
	"context"
	"encoding/json"
	"math/rand/v2"

	"github.com/collective-ai/collective/backend/internal/credits"
	"github.com/collective-ai/collective/backend/internal/verify"
	"github.com/jackc/pgx/v5"
)

// Spot-check verification.
//
// A sample (VERIFY_SAMPLE_PERCENT) of paid jobs that asked for temperature 0
// is copied into a verification job: owned by the system verification
// account, low priority, and never assigned to a worker of the original
// worker's owner or of the requester. When the copy completes its answer is
// compared with the original (package verify) and the result is recorded on
// the original worker. The platform pays the verifying worker the normal
// reward; the requester pays nothing extra. The copy's text is wiped as soon
// as it reaches a final state (a database trigger, migration 0003).

const verificationEmail = "verification@system.invalid"

func (s *Service) rollPercent() int {
	if s.VerifyRoll != nil {
		return s.VerifyRoll()
	}
	return rand.IntN(100)
}

// deterministic reports whether the request asked for greedy decoding.
func deterministic(request json.RawMessage) bool {
	var r struct {
		Params struct {
			Temperature *float64 `json:"temperature"`
		} `json:"params"`
	}
	return json.Unmarshal(request, &r) == nil && r.Params.Temperature != nil && *r.Params.Temperature == 0
}

// maybeSpotCheck queues a verification copy of a just-completed job.
// Runs inside Complete's transaction.
func (s *Service) maybeSpotCheck(ctx context.Context, tx pgx.Tx, j *lockedJob, workerID, ownerID string, st credits.Settlement) (bool, error) {
	if s.Cfg.VerifySamplePercent <= 0 || j.VerifiesJobID != nil || st.SelfDeal || st.Reward <= 0 || !deterministic(j.Request) {
		return false, nil
	}
	if s.rollPercent() >= s.Cfg.VerifySamplePercent {
		return false, nil
	}
	var copyID string
	err := tx.QueryRow(ctx, `INSERT INTO inference_jobs (user_id, model_id, status, idempotency_key, request, max_tokens, max_attempts,
		credits_reserved, queue_deadline, queued_at, priority, verifies_job_id, excluded_workers)
		SELECT u.id, $2::uuid, 'QUEUED', 'verify:'||$1::text, $3::jsonb, $4::int, $5::int, 0, now() + interval '10 minutes', now(), -1, $1::uuid,
			ARRAY(SELECT id FROM workers WHERE owner_user_id IN ($6::uuid, $7::uuid))
		FROM users u WHERE u.email=$8
		ON CONFLICT DO NOTHING RETURNING id`,
		j.ID, j.ModelID, j.Request, j.MaxTokens, s.Cfg.MaxAttempts, ownerID, j.UserID, verificationEmail).Scan(&copyID)
	if err == pgx.ErrNoRows {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO verification_checks (job_id, worker_id, verify_job_id) VALUES ($1, $2, $3)`, j.ID, workerID, copyID); err != nil {
		return false, err
	}
	return true, appendEvent(ctx, tx, copyID, "status", map[string]any{"status": Queued})
}

// payVerifier pays the verifying worker's owner the normal reward for the
// copy, from the platform account. Zero-sum per job, like Settle.
func payVerifier(ctx context.Context, tx pgx.Tx, jobID, ownerID string, cost, rewardBPS int64) (credits.Settlement, error) {
	reward, _ := credits.Split(cost, rewardBPS)
	st := credits.Settlement{Charged: reward, Reward: reward}
	if reward <= 0 {
		return st, nil
	}
	pacct, err := credits.PlatformAccount(ctx, tx)
	if err != nil {
		return st, err
	}
	if _, err := credits.Post(ctx, tx, pacct, -reward, "charge", "charge:"+jobID, jobID, "verification", ""); err != nil {
		return st, err
	}
	wacct, err := credits.EnsureAccount(ctx, tx, ownerID)
	if err != nil {
		return st, err
	}
	_, err = credits.Post(ctx, tx, wacct, reward, "earn", "earn:"+jobID, jobID, "verification", "")
	return st, err
}

// judgeCopy compares a completed copy with the original and records the
// result. Must run before the copy's status changes (the trigger then
// wipes its text).
func judgeCopy(ctx context.Context, tx pgx.Tx, copyID, originalID, verifierID string) error {
	var checked, original string
	var erased bool
	var workerID *string
	if err := tx.QueryRow(ctx, `SELECT c.output_text, o.output_text, o.request = '{"erased":true}'::jsonb, v.worker_id::text
		FROM inference_jobs c JOIN inference_jobs o ON o.id=c.verifies_job_id JOIN verification_checks v ON v.job_id=o.id
		WHERE c.id=$1 AND o.id=$2 FOR UPDATE OF v`, copyID, originalID).Scan(&checked, &original, &erased, &workerID); err != nil {
		if err == pgx.ErrNoRows {
			return nil // the original was deleted
		}
		return err
	}
	sim, verdict := verify.Judge(original, checked)
	if erased {
		sim, verdict = 0, verify.Inconclusive // the requester erased their content meanwhile
	}
	if _, err := tx.Exec(ctx, `UPDATE verification_checks SET status=$2, similarity=$3, verifier_worker_id=$4, resolved_at=now()
		WHERE job_id=$1 AND status='pending'`, originalID, verdict, sim, verifierID); err != nil {
		return err
	}
	if workerID == nil {
		return nil
	}
	switch verdict {
	case verify.Match:
		_, err := tx.Exec(ctx, `UPDATE workers SET verifications_passed=verifications_passed+1 WHERE id=$1`, *workerID)
		return err
	case verify.Mismatch:
		// A mismatch counts as a failed job, lowering the worker's
		// reliability (and so its share of work); admins see the record.
		if _, err := tx.Exec(ctx, `UPDATE workers SET verifications_failed=verifications_failed+1, jobs_failed=jobs_failed+1 WHERE id=$1`, *workerID); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `INSERT INTO audit_logs (action, target_type, target_id, metadata)
			VALUES ('worker.verification_failed', 'worker', $1::text, jsonb_build_object('job_id', $2::text, 'verifier', $3::text, 'similarity', $4::real))`,
			*workerID, originalID, verifierID, sim)
		return err
	}
	return nil
}
