package tests

import (
	"context"
	"testing"
)

// Spot-check verification: a sampled temperature-0 job is re-run on another
// owner's worker; an honest worker passes, a worker returning junk fails.
// The requester pays once, the platform pays the verifier, the ledger stays
// zero-sum, and the copy of the prompt is wiped afterwards.
func TestSpotCheckVerification(t *testing.T) {
	e := setup(t)
	e.cfg.VerifySamplePercent = 100
	ctx := context.Background()
	ownerA, _ := e.user("compute_contribution")
	ownerB, _ := e.user("compute_contribution")
	alice, aliceID := e.user("shared_inference")
	wa := e.worker(ownerA, "nominal")
	wb := e.worker(ownerB, "nominal")

	const answer = "The capital of France is Paris, which is also its largest city."
	greedy := func(key string) map[string]any {
		b := submitBody(key, "What is the capital of France?")
		b["params"] = map[string]any{"max_tokens": 64, "temperature": 0}
		return b
	}
	// runOn makes `on` the only worker accepting, runs the original there,
	// then lets `checker` run the verification copy. Returns the job id.
	runOn := func(key string, on, checker *testWorker, output string) string {
		checker.heartbeat("nominal", false)
		on.heartbeat("nominal", true)
		id := e.must(e.call("POST", "/v1/inference/jobs", alice, greedy(key)), 202)["id"].(string)
		on.run(on.pollUntil(), []string{output}, 10, 12)
		e.waitStatus(alice, id, "COMPLETED")
		on.heartbeat("nominal", false)
		checker.heartbeat("nominal", true)
		a := checker.pollUntil()
		var verifies *string
		e.db.QueryRow(ctx, `SELECT verifies_job_id::text FROM inference_jobs WHERE id=$1`, a.Lease.Lease.JobID).Scan(&verifies)
		if verifies == nil || *verifies != id {
			t.Fatalf("checker got %s, not the copy of %s", a.Lease.Lease.JobID, id)
		}
		if a.Messages[0].Content != "What is the capital of France?" {
			t.Fatal("copy does not carry the original request")
		}
		checker.run(a, []string{answer}, 10, 12)
		return id
	}
	check := func(jobID string) (status string, sim float64) {
		for i := 0; i < 50; i++ {
			e.db.QueryRow(ctx, `SELECT status, COALESCE(similarity,0) FROM verification_checks WHERE job_id=$1`, jobID).Scan(&status, &sim)
			if status != "pending" {
				break
			}
		}
		return
	}

	// Honest worker: same answer.
	honest := runOn("v1", wa, wb, answer)
	if st, sim := check(honest); st != "match" || sim < 0.99 {
		t.Fatalf("honest worker: %s %.2f", st, sim)
	}
	// Cheating worker: returns junk instead of running the model.
	cheat := runOn("v2", wa, wb, "lorem ipsum dolor sit amet consectetur adipiscing")
	if st, _ := check(cheat); st != "mismatch" {
		t.Fatalf("cheating worker: %s", st)
	}
	var passed, failed int
	e.db.QueryRow(ctx, `SELECT verifications_passed, verifications_failed FROM workers WHERE id=$1`, wa.id).Scan(&passed, &failed)
	if passed != 1 || failed != 1 {
		t.Fatalf("worker record passed=%d failed=%d", passed, failed)
	}
	var audited int
	e.db.QueryRow(ctx, `SELECT count(*) FROM audit_logs WHERE action='worker.verification_failed' AND target_id=$1`, wa.id).Scan(&audited)
	if audited != 1 {
		t.Fatal("mismatch not audited")
	}

	// The copies hold no content any more, and are not the requester's jobs.
	var leftovers, owned int
	e.db.QueryRow(ctx, `SELECT count(*) FROM inference_jobs WHERE verifies_job_id IS NOT NULL AND (output_text <> '' OR request <> '{"erased":true}'::jsonb)`).Scan(&leftovers)
	e.db.QueryRow(ctx, `SELECT count(*) FROM inference_jobs WHERE verifies_job_id IS NOT NULL AND user_id=$1`, aliceID).Scan(&owned)
	if leftovers != 0 || owned != 0 {
		t.Fatalf("copies: %d still hold content, %d owned by the requester", leftovers, owned)
	}

	// Credits: alice paid for her two jobs only; ownerB was paid for checking
	// by the platform; every job settles to zero.
	var aliceCharged int64
	e.db.QueryRow(ctx, `SELECT COALESCE(sum(credits_charged),0) FROM inference_jobs WHERE user_id=$1`, aliceID).Scan(&aliceCharged)
	if bal, _ := e.balance(alice); bal != 10000-aliceCharged || aliceCharged <= 0 {
		t.Fatalf("alice balance %d, charged %d", bal, aliceCharged)
	}
	if bal, _ := e.balance(ownerB); bal <= 10000 {
		t.Fatalf("verifier owner not paid: %d", bal)
	}
	var notZero int
	e.db.QueryRow(ctx, `SELECT count(*) FROM (SELECT job_id FROM credit_ledger WHERE job_id IS NOT NULL GROUP BY job_id HAVING sum(amount) <> 0) x`).Scan(&notZero)
	if notZero != 0 {
		t.Fatalf("%d jobs not zero-sum", notZero)
	}
	// Jobs with sampling (no temperature 0) are never copied.
	wa.heartbeat("nominal", true)
	id := e.must(e.call("POST", "/v1/inference/jobs", alice, submitBody("v3", "hi")), 202)["id"].(string)
	wb.heartbeat("nominal", false)
	wa.run(wa.pollUntil(), []string{answer}, 10, 12)
	e.waitStatus(alice, id, "COMPLETED")
	var copies int
	e.db.QueryRow(ctx, `SELECT count(*) FROM inference_jobs WHERE verifies_job_id=$1`, id).Scan(&copies)
	if copies != 0 {
		t.Fatal("non-deterministic job was spot-checked")
	}
}
