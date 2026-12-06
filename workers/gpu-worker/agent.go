package main

import (
	"context"
	"crypto/ed25519"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/collective-ai/collective/network/protocol"
)

// Agent runs the worker loops: heartbeat, assignment polling and execution.
type Agent struct {
	C           *Client
	Pinned      ed25519.PublicKey
	Runtimes    map[string]*Runtime // by model slug
	MaxJobs     int
	BuildString string

	active    atomic.Int32
	accepting atomic.Bool
	wg        sync.WaitGroup
	inflight  sync.Map // job id → fencing token currently executing
}

func (a *Agent) installed() []protocol.InstalledModel {
	var out []protocol.InstalledModel
	for slug, rt := range a.Runtimes {
		out = append(out, protocol.InstalledModel{Slug: slug, SHA256: rt.Model.Manifest.SHA256})
	}
	return out
}

func (a *Agent) heartbeat(ctx context.Context) error {
	hw := DetectHardware(ctx, a.BuildString)
	thermal := ThermalState(hw)
	healthy := true
	for _, rt := range a.Runtimes {
		healthy = healthy && rt.Healthy()
	}
	// Stop taking work when hot or when the runtime is unhealthy.
	accepting := a.accepting.Load() && healthy && thermal != "serious" && thermal != "critical"
	var resp struct {
		VerifiedModels int `json:"verified_models"`
	}
	_, err := a.C.Signed(ctx, "/v1/worker/heartbeat", protocol.Heartbeat{Hardware: hw, Models: a.installed(),
		ActiveJobs: int(a.active.Load()), ThermalState: thermal, Accepting: accepting}, &resp)
	if err == nil && resp.VerifiedModels != len(a.Runtimes) {
		slog.Warn("coordinator verified fewer models than installed", "verified", resp.VerifiedModels, "installed", len(a.Runtimes))
	}
	return err
}

// RunHeartbeats reports every interval until ctx ends.
func (a *Agent) RunHeartbeats(ctx context.Context, every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		if err := a.heartbeat(ctx); err != nil && ctx.Err() == nil {
			slog.Warn("heartbeat failed", "err", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// RunAssignments polls for work while there is free capacity.
func (a *Agent) RunAssignments(ctx context.Context) {
	slots := make(chan struct{}, a.MaxJobs)
	backoff := time.Second
	for ctx.Err() == nil {
		select {
		case slots <- struct{}{}:
		case <-ctx.Done():
			return
		}
		if !a.accepting.Load() {
			<-slots
			time.Sleep(time.Second)
			continue
		}
		var asg protocol.Assignment
		status, err := a.C.Signed(ctx, "/v1/worker/assignments/poll", map[string]any{}, &asg)
		if err != nil {
			<-slots
			if ctx.Err() != nil {
				return
			}
			var ae *APIError
			if errors.As(err, &ae) && (ae.Code == "worker_revoked" || ae.Code == "worker_suspended") {
				slog.Error("worker is no longer active; stopping", "status", ae.Code)
				a.accepting.Store(false)
				return
			}
			slog.Warn("poll failed", "err", err, "retry_in", backoff)
			time.Sleep(backoff)
			backoff = min(backoff*2, 30*time.Second)
			continue
		}
		backoff = time.Second
		if status == 204 {
			<-slots
			continue
		}
		// Verify and accept synchronously, before polling again: until the
		// accept lands, the coordinator keeps re-offering this assignment.
		l, rt, ok := a.claim(ctx, asg)
		if !ok {
			<-slots
			continue
		}
		a.wg.Add(1)
		a.active.Add(1)
		go func() {
			defer func() { a.inflight.Delete(l.JobID); a.active.Add(-1); a.wg.Done(); <-slots }()
			a.execute(asg, l, rt)
		}()
	}
}

// claim verifies the lease locally (a forged or misdirected assignment is
// refused), deduplicates re-deliveries, checks the model hash and accepts.
func (a *Agent) claim(ctx context.Context, asg protocol.Assignment) (protocol.Lease, *Runtime, bool) {
	l, err := protocol.VerifyLease(a.Pinned, asg.Lease, a.C.WorkerID, time.Now())
	if err != nil {
		slog.Error("refusing assignment with invalid lease", "err", err)
		return l, nil, false
	}
	if prev, loaded := a.inflight.LoadOrStore(l.JobID, l.FencingToken); loaded && prev.(int64) >= l.FencingToken {
		return l, nil, false // already executing this lease
	}
	log := slog.With("job", l.JobID, "fencing", l.FencingToken, "model", l.ModelSlug)
	base := "/v1/worker/jobs/" + l.JobID
	ack := protocol.LeaseAck{FencingToken: l.FencingToken}
	rt, ok := a.Runtimes[l.ModelSlug]
	if !ok || !strings.EqualFold(rt.Model.Manifest.SHA256, l.ModelSHA256) {
		ack.Reason = "model not installed or hash mismatch"
		_, _ = a.C.Signed(ctx, base+"/reject", ack, nil)
		a.inflight.Delete(l.JobID)
		log.Warn("rejected assignment", "reason", ack.Reason)
		return l, nil, false
	}
	// Accept is idempotent on the coordinator, so a lost response is retried
	// (signed afresh each time) instead of abandoning the job to lease expiry.
	// A refusal (4xx: lease gone or superseded) is final.
	for try := 0; try < 4; try++ {
		if _, err = a.C.Signed(ctx, base+"/accept", ack, nil); err == nil {
			break
		}
		var apiErr *APIError
		if errors.As(err, &apiErr) && apiErr.Status < 500 {
			break
		}
		select {
		case <-ctx.Done():
		case <-time.After(time.Duration(200*(1<<try)) * time.Millisecond):
		}
	}
	if err != nil {
		a.inflight.Delete(l.JobID)
		log.Warn("accept failed; abandoning", "err", err)
		return l, nil, false
	}
	log.Info("job accepted")
	return l, rt, true
}

// execute runs an accepted assignment to completion.
func (a *Agent) execute(asg protocol.Assignment, l protocol.Lease, rt *Runtime) {
	log := slog.With("job", l.JobID, "fencing", l.FencingToken, "model", l.ModelSlug)
	base := "/v1/worker/jobs/" + l.JobID
	start := time.Now()

	// Generation runs under its own context so the coordinator can cancel it
	// and so shutdown lets it finish (graceful drain).
	gctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var (
		mu        sync.Mutex
		buf       strings.Builder
		bufToks   int
		sendErr   error
		lastSend  = time.Now()
		sentBytes int64 // touched only by flush, which runs under flushMu
		flushMu   sync.Mutex
	)
	flush := func(force bool) {
		flushMu.Lock() // batches go out one at a time, in order
		defer flushMu.Unlock()
		mu.Lock()
		if buf.Len() == 0 || (!force && time.Since(lastSend) < 80*time.Millisecond && bufToks < 24) {
			mu.Unlock()
			return
		}
		off := sentBytes
		batch := protocol.JobEventBatch{FencingToken: l.FencingToken, Delta: buf.String(), Tokens: bufToks, Offset: &off}
		buf.Reset()
		bufToks = 0
		lastSend = time.Now()
		mu.Unlock()
		var resp struct {
			Cancel bool `json:"cancel"`
		}
		// Resend after a lost request/response: the offset makes it idempotent.
		var err error
		for attempt := 0; attempt < 5; attempt++ {
			var status int
			status, err = a.C.Signed(context.Background(), base+"/events", batch, &resp)
			if err == nil || (status >= 400 && status < 500) {
				break
			}
			time.Sleep(time.Duration(250<<attempt) * time.Millisecond)
		}
		if err != nil {
			mu.Lock()
			sendErr = err
			mu.Unlock()
			cancel()
			return
		}
		sentBytes += int64(len(batch.Delta))
		if resp.Cancel {
			log.Info("job cancelled by coordinator; stopping")
			mu.Lock()
			sendErr = errCancelled
			mu.Unlock()
			cancel()
		}
	}
	// Periodic flush so slow token streams still reach the user promptly.
	ticker := time.NewTicker(100 * time.Millisecond)
	tickDone := make(chan struct{})
	go func() {
		for {
			select {
			case <-ticker.C:
				flush(false)
			case <-tickDone:
				return
			}
		}
	}()
	res, genErr := rt.Generate(gctx, asg.Messages, asg.Params, func(s string) {
		mu.Lock()
		buf.WriteString(s)
		bufToks++
		mu.Unlock()
		flush(false)
	})
	ticker.Stop()
	close(tickDone)
	flush(true)

	mu.Lock()
	se := sendErr
	mu.Unlock()
	switch {
	case errors.Is(se, errCancelled):
		return
	case se != nil:
		// Lost the lease (stale / expired) or coordinator unreachable: stop;
		// the coordinator's reaper reassigns the job.
		log.Warn("stopped: could not report output", "err", se)
		return
	case genErr != nil:
		log.Error("generation failed", "err", genErr)
		_, _ = a.C.Signed(context.Background(), base+"/fail", protocol.JobFailure{FencingToken: l.FencingToken,
			Reason: "runtime error: " + truncate(genErr.Error(), 200), Retryable: true}, nil)
		return
	}
	_, err := a.C.Signed(context.Background(), base+"/complete", protocol.JobCompletion{FencingToken: l.FencingToken,
		FinishReason: res.FinishReason, PromptTokens: res.PromptTokens, CompletionTokens: res.CompletionTokens,
		RuntimeMS: time.Since(start).Milliseconds()}, nil)
	if err != nil {
		log.Warn("complete failed", "err", err)
		return
	}
	log.Info("job completed", "completion_tokens", res.CompletionTokens, "ms", time.Since(start).Milliseconds())
}

var errCancelled = errors.New("cancelled")

// Drain stops accepting work and waits for running jobs (bounded).
func (a *Agent) Drain(ctx context.Context, timeout time.Duration) {
	a.accepting.Store(false)
	_ = a.heartbeat(ctx) // tell the scheduler immediately
	done := make(chan struct{})
	go func() { a.wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(timeout):
		slog.Warn("drain timeout; abandoning running jobs (their leases will expire and be retried)")
	}
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n]
}
