package api

import (
	"net/http"
	"time"

	"github.com/collective-ai/collective/backend/internal/auth"
	"github.com/collective-ai/collective/backend/internal/httpx"
	"github.com/collective-ai/collective/backend/internal/workers"
	"github.com/collective-ai/collective/network/protocol"
)

// ---------------------------------------------------------------- owner side

func (s *Server) createEnrollment(w http.ResponseWriter, r *http.Request) error {
	var in struct {
		Label string `json:"label"`
	}
	if err := httpx.Decode(r, &in, smallBody); err != nil {
		return err
	}
	ok, err := s.hasConsent(r, "compute_contribution")
	if err != nil {
		return err
	}
	if !ok {
		return httpx.E(403, "contribution_consent_required", "record compute_contribution consent before enrolling a worker")
	}
	t, err := s.Workers.CreateEnrollmentToken(r.Context(), auth.FromContext(r.Context()).UserID, in.Label)
	if err != nil {
		return err
	}
	httpx.JSON(w, 201, t)
	return nil
}

func (s *Server) myWorkers(w http.ResponseWriter, r *http.Request) error {
	ws, err := s.Workers.List(r.Context(), s.Cfg.HeartbeatTTL, auth.FromContext(r.Context()).UserID, "", "", 100)
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"data": ws})
	return nil
}

func (s *Server) myWorker(w http.ResponseWriter, r *http.Request) error {
	wk, err := s.Workers.Get(r.Context(), s.Cfg.HeartbeatTTL, r.PathValue("id"), auth.FromContext(r.Context()).UserID)
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, wk)
	return nil
}

func (s *Server) revokeMyWorker(w http.ResponseWriter, r *http.Request) error {
	if err := s.Workers.RevokeOwn(r.Context(), auth.FromContext(r.Context()).UserID, r.PathValue("id"), s.ip(r)); err != nil {
		return err
	}
	w.WriteHeader(204)
	return nil
}

// ---------------------------------------------------------------- worker protocol

func (s *Server) workerRegister(w http.ResponseWriter, r *http.Request) error {
	var in protocol.RegisterRequest
	if err := httpx.Decode(r, &in, 64<<10); err != nil {
		return err
	}
	out, err := s.Workers.Register(r.Context(), in, s.ip(r))
	if err != nil {
		return err
	}
	httpx.JSON(w, 201, out)
	return nil
}

func (s *Server) workerHeartbeat(w http.ResponseWriter, r *http.Request) error {
	id := workers.FromContext(r.Context())
	var hb protocol.Heartbeat
	if err := httpx.DecodeBytes(id.Body, &hb); err != nil {
		return err
	}
	n, err := s.Workers.Heartbeat(r.Context(), id.WorkerID, hb)
	if err != nil {
		return err
	}
	if hb.Accepting {
		s.Hub.Publish(r.Context(), "scheduler")
	}
	httpx.JSON(w, 200, map[string]any{"verified_models": n, "heartbeat_interval_sec": int(s.Cfg.HeartbeatTTL.Seconds() / 3)})
	return nil
}

// workerPoll long-polls up to 25 s for an assignment.
func (s *Server) workerPoll(w http.ResponseWriter, r *http.Request) error {
	id := workers.FromContext(r.Context())
	wake, cancel := s.Hub.Subscribe("worker:" + id.WorkerID)
	defer cancel()
	deadline := time.NewTimer(25 * time.Second)
	defer deadline.Stop()
	for {
		a, err := s.Inference.Poll(r.Context(), id.WorkerID)
		if err != nil {
			return err
		}
		if a != nil {
			httpx.JSON(w, 200, a)
			return nil
		}
		select {
		case <-r.Context().Done():
			return nil
		case <-deadline.C:
			w.WriteHeader(204)
			return nil
		case <-wake:
		case <-time.After(time.Second):
		}
	}
}

func (s *Server) workerAccept(w http.ResponseWriter, r *http.Request) error {
	id := workers.FromContext(r.Context())
	var in protocol.LeaseAck
	if err := httpx.DecodeBytes(id.Body, &in); err != nil {
		return err
	}
	if err := s.Inference.Accept(r.Context(), id.WorkerID, r.PathValue("id"), in.FencingToken); err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"ok": true, "lease_ttl_sec": int(s.Cfg.LeaseTTL.Seconds())})
	return nil
}

func (s *Server) workerReject(w http.ResponseWriter, r *http.Request) error {
	id := workers.FromContext(r.Context())
	var in protocol.LeaseAck
	if err := httpx.DecodeBytes(id.Body, &in); err != nil {
		return err
	}
	if err := s.Inference.Reject(r.Context(), id.WorkerID, r.PathValue("id"), in.FencingToken, in.Reason); err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"ok": true})
	return nil
}

func (s *Server) workerEvents(w http.ResponseWriter, r *http.Request) error {
	id := workers.FromContext(r.Context())
	var in protocol.JobEventBatch
	if err := httpx.DecodeBytes(id.Body, &in); err != nil {
		return err
	}
	cancel, err := s.Inference.AppendOutput(r.Context(), id.WorkerID, r.PathValue("id"), in)
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"cancel": cancel})
	return nil
}

func (s *Server) workerComplete(w http.ResponseWriter, r *http.Request) error {
	id := workers.FromContext(r.Context())
	var in protocol.JobCompletion
	if err := httpx.DecodeBytes(id.Body, &in); err != nil {
		return err
	}
	if err := s.Inference.Complete(r.Context(), id.WorkerID, id.OwnerID, r.PathValue("id"), in); err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"ok": true})
	return nil
}

func (s *Server) workerFail(w http.ResponseWriter, r *http.Request) error {
	id := workers.FromContext(r.Context())
	var in protocol.JobFailure
	if err := httpx.DecodeBytes(id.Body, &in); err != nil {
		return err
	}
	if err := s.Inference.Fail(r.Context(), id.WorkerID, r.PathValue("id"), in); err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"ok": true})
	return nil
}
