package inference

import (
	"context"
	"encoding/json"
	"log/slog"
	"time"

	"github.com/collective-ai/collective/backend/internal/credits"
	"github.com/collective-ai/collective/backend/internal/scheduler"
	"github.com/collective-ai/collective/network/protocol"
	"github.com/jackc/pgx/v5"
)

// RunDispatcher assigns queued jobs and reaps expired leases until ctx ends.
func (s *Service) RunDispatcher(ctx context.Context) {
	wake, cancel := s.Hub.Subscribe("scheduler")
	defer cancel()
	tick := time.NewTicker(500 * time.Millisecond)
	defer tick.Stop()
	reap := time.NewTicker(time.Second)
	defer reap.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-wake:
		case <-tick.C:
		case <-reap.C:
			if err := s.Reap(ctx); err != nil && ctx.Err() == nil {
				slog.Error("reaper", "err", err)
			}
			continue
		}
		if _, err := s.AssignPending(ctx); err != nil && ctx.Err() == nil {
			slog.Error("dispatcher", "err", err)
		}
	}
}

type queuedJob struct {
	ID, ModelID, ModelSlug, ModelSHA string
	RequiredRAM                      int
	Attempts, MaxAttempts            int
	Epoch                            int64
	Excluded                         []string
	Deadline                         time.Time
}

// AssignPending runs one scheduling pass and returns how many jobs it
// assigned. A transaction-scoped advisory lock makes exactly one coordinator
// schedule at a time, so worker capacity is never double-booked.
func (s *Service) AssignPending(ctx context.Context) (int, error) {
	assigned := 0
	var notifyWorkers, notifyJobs []string
	err := pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		var got bool
		if err := tx.QueryRow(ctx, `SELECT pg_try_advisory_xact_lock(727275)`).Scan(&got); err != nil || !got {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT j.id, j.model_id, m.slug, m.sha256, m.required_ram_mb, j.attempts, j.max_attempts,
			j.lease_epoch, j.excluded_workers::text[], j.queue_deadline
			FROM inference_jobs j JOIN models m ON m.id=j.model_id
			WHERE j.status='QUEUED' ORDER BY j.priority DESC, j.created_at LIMIT 32 FOR UPDATE OF j SKIP LOCKED`)
		if err != nil {
			return err
		}
		jobs, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (queuedJob, error) {
			var q queuedJob
			err := r.Scan(&q.ID, &q.ModelID, &q.ModelSlug, &q.ModelSHA, &q.RequiredRAM, &q.Attempts, &q.MaxAttempts, &q.Epoch, &q.Excluded, &q.Deadline)
			return q, err
		})
		if err != nil {
			return err
		}
		for _, q := range jobs {
			if !s.now().Before(q.Deadline) {
				if err := s.expireQueued(ctx, tx, q.ID); err != nil {
					return err
				}
				notifyJobs = append(notifyJobs, q.ID)
				continue
			}
			cands, err := s.candidates(ctx, tx, q.ModelID, q.ModelSlug)
			if err != nil {
				return err
			}
			req := scheduler.Requirement{RequiredRAMMB: q.RequiredRAM, Excluded: map[string]bool{}, MobileOnly: s.Cfg.MobileOnly}
			for _, w := range q.Excluded {
				req.Excluded[w] = true
			}
			ranked, _ := scheduler.Rank(cands, req, scheduler.DefaultWeights, s.Cfg.PreferMobile, s.Cfg.HeartbeatTTL)
			if len(ranked) == 0 {
				continue // stays queued until a worker frees up or the deadline passes
			}
			best := ranked[0]
			if err := s.assign(ctx, tx, q, best); err != nil {
				return err
			}
			assigned++
			notifyWorkers = append(notifyWorkers, best.WorkerID)
			notifyJobs = append(notifyJobs, q.ID)
		}
		return nil
	})
	for _, w := range notifyWorkers {
		s.Hub.Publish(ctx, "worker:"+w)
	}
	for _, j := range notifyJobs {
		s.Hub.Publish(ctx, "job:"+j)
	}
	return assigned, err
}

// candidates loads workers that are active, recently seen, accepting and have
// the model hash-verified, with their current load.
func (s *Service) candidates(ctx context.Context, tx pgx.Tx, modelID, modelSlug string) ([]scheduler.Candidate, error) {
	rows, err := tx.Query(ctx, `SELECT w.id, w.kind, w.region, w.hardware, w.thermal_state, w.max_concurrency,
		(SELECT count(*) FROM inference_jobs j WHERE j.assigned_worker_id=w.id AND j.status IN ('ASSIGNED','ACCEPTED','RUNNING')),
		w.observed_tps, w.observed_ttft_ms, w.jobs_completed, w.jobs_failed, w.leases_expired,
		EXTRACT(EPOCH FROM (now() - w.last_heartbeat_at)),
		(SELECT count(*) FROM job_attempts a WHERE a.worker_id=w.id AND a.started_at > now() - interval '10 minutes')
		FROM workers w JOIN worker_models wm ON wm.worker_id=w.id
		WHERE wm.model_id=$1 AND w.status='active' AND w.accepting AND w.last_heartbeat_at > now() - make_interval(secs => $2)`,
		modelID, s.Cfg.HeartbeatTTL.Seconds())
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (scheduler.Candidate, error) {
		var c scheduler.Candidate
		var hw json.RawMessage
		var age float64
		err := r.Scan(&c.WorkerID, &c.Kind, &c.Region, &hw, &c.ThermalState, &c.MaxConcurrency, &c.ActiveJobs,
			&c.ObservedTPS, &c.ObservedTTFTMS, &c.JobsCompleted, &c.JobsFailed, &c.LeasesExpired, &age, &c.RecentJobs)
		var h protocol.WorkerHardware
		_ = json.Unmarshal(hw, &h)
		c.RAMFreeMB = h.RAMFreeMB
		for _, m := range h.LoadedModels {
			if m == modelSlug {
				c.ModelResident = true
			}
		}
		for _, g := range h.GPUs {
			c.HasGPU = true
			c.VRAMFreeMB = max(c.VRAMFreeMB, g.VRAMFreeMB)
		}
		c.HeartbeatAge = time.Duration(age * float64(time.Second))
		return c, err
	})
}

func (s *Service) assign(ctx context.Context, tx pgx.Tx, q queuedJob, w scheduler.Ranked) error {
	epoch := q.Epoch + 1
	attempt := q.Attempts + 1
	now := s.now()
	sl, err := protocol.SignLease(s.Cfg.SigningKey, protocol.Lease{
		JobID: q.ID, WorkerID: w.WorkerID, FencingToken: epoch, ModelSlug: q.ModelSlug, ModelSHA256: q.ModelSHA,
		IssuedAt: now, ExpiresAt: now.Add(s.Cfg.AssignTimeout),
	})
	if err != nil {
		return err
	}
	b, _ := json.Marshal(sl)
	if _, err := tx.Exec(ctx, `UPDATE inference_jobs SET status='ASSIGNED', lease_epoch=$2, attempts=$3, assigned_worker_id=$4, updated_at=now() WHERE id=$1`,
		q.ID, epoch, attempt, w.WorkerID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO job_leases (job_id, worker_id, fencing_token, signed_lease, expires_at) VALUES ($1,$2,$3,$4,$5)`,
		q.ID, w.WorkerID, epoch, b, sl.Lease.ExpiresAt); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO job_attempts (job_id, worker_id, attempt_no, status, score) VALUES ($1,$2,$3,'ASSIGNED',$4)`,
		q.ID, w.WorkerID, attempt, w.Score); err != nil {
		return err
	}
	return appendEvent(ctx, tx, q.ID, "status", map[string]any{"status": Assigned, "attempt": attempt,
		"worker_kind": w.Kind, "worker_ref": w.WorkerID[:8], "region": w.Region})
}

func (s *Service) expireQueued(ctx context.Context, tx pgx.Tx, jobID string) error {
	if _, err := tx.Exec(ctx, `UPDATE inference_jobs SET status='EXPIRED', completed_at=now(), updated_at=now(),
		error='no shared worker became available in time' WHERE id=$1`, jobID); err != nil {
		return err
	}
	if err := credits.Release(ctx, tx, jobID); err != nil {
		return err
	}
	return appendEvent(ctx, tx, jobID, "status", map[string]any{"status": Expired, "error": "no_shared_capacity",
		"local_inference_available": true})
}

// Reap expires leases whose holder went silent (crash, network loss, refusal
// to ack) and queued jobs past their deadline. Expired leases count against
// the worker's reliability and the job is retried elsewhere.
func (s *Service) Reap(ctx context.Context) error {
	var jobs []string
	err := pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT j.id, l.worker_id::text FROM job_leases l JOIN inference_jobs j ON j.id=l.job_id
			WHERE l.released_at IS NULL AND l.expires_at <= now() AND j.lease_epoch=l.fencing_token
			  AND j.status IN ('ASSIGNED','ACCEPTED','RUNNING')
			ORDER BY l.expires_at LIMIT 50 FOR UPDATE OF j SKIP LOCKED`)
		if err != nil {
			return err
		}
		type pair struct{ job, worker string }
		ps, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (pair, error) {
			var p pair
			return p, r.Scan(&p.job, &p.worker)
		})
		if err != nil {
			return err
		}
		for _, p := range ps {
			var j lockedJob
			if err := tx.QueryRow(ctx, `SELECT id, user_id, status, attempts, max_attempts, octet_length(output_text) FROM inference_jobs WHERE id=$1`, p.job).
				Scan(&j.ID, &j.UserID, &j.Status, &j.Attempts, &j.MaxAttempts, &j.OutputLen); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `UPDATE workers SET leases_expired=leases_expired+1 WHERE id=$1`, p.worker); err != nil {
				return err
			}
			if err := s.requeue(ctx, tx, &j, p.worker, "EXPIRED", "lease expired: worker stopped responding"); err != nil {
				return err
			}
			jobs = append(jobs, p.job)
		}
		// Queued jobs past deadline (the dispatcher also does this, but only
		// when it gets the scheduling lock).
		rows, err = tx.Query(ctx, `SELECT id FROM inference_jobs WHERE status='QUEUED' AND queue_deadline <= now() LIMIT 50 FOR UPDATE SKIP LOCKED`)
		if err != nil {
			return err
		}
		ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return err
		}
		for _, id := range ids {
			if err := s.expireQueued(ctx, tx, id); err != nil {
				return err
			}
			jobs = append(jobs, id)
		}
		return nil
	})
	for _, id := range jobs {
		s.Hub.Publish(ctx, "job:"+id)
	}
	if len(jobs) > 0 {
		s.Hub.Publish(ctx, "scheduler")
	}
	return err
}
