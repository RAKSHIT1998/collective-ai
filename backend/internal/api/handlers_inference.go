package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"time"

	"github.com/collective-ai/collective/backend/internal/auth"
	"github.com/collective-ai/collective/backend/internal/httpx"
	"github.com/collective-ai/collective/backend/internal/inference"
)

func (s *Server) ownerFilter(p *auth.Principal) string { return p.UserID }

func (s *Server) submitJob(w http.ResponseWriter, r *http.Request) error {
	var in inference.SubmitRequest
	if err := httpx.Decode(r, &in, 512<<10); err != nil {
		return err
	}
	if k := r.Header.Get("Idempotency-Key"); k != "" && in.IdempotencyKey == "" {
		in.IdempotencyKey = k
	}
	j, err := s.Inference.Submit(r.Context(), auth.FromContext(r.Context()), in)
	if err != nil {
		return err
	}
	status := 202
	if j.Reused {
		status = 200
	}
	httpx.JSON(w, status, j)
	return nil
}

func (s *Server) listJobs(w http.ResponseWriter, r *http.Request) error {
	limit, err := httpx.IntQuery(r, "limit", 20, 1, 100)
	if err != nil {
		return err
	}
	jobs, err := s.Inference.List(r.Context(), auth.FromContext(r.Context()).UserID, limit)
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"data": jobs})
	return nil
}

func (s *Server) getJob(w http.ResponseWriter, r *http.Request) error {
	j, err := s.Inference.Get(r.Context(), s.ownerFilter(auth.FromContext(r.Context())), r.PathValue("id"))
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, j)
	return nil
}

func (s *Server) cancelJob(w http.ResponseWriter, r *http.Request) error {
	j, err := s.Inference.Cancel(r.Context(), s.ownerFilter(auth.FromContext(r.Context())), r.PathValue("id"))
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, j)
	return nil
}

// follow replays the job's events after `after`, then follows live events
// until the job is terminal and fully delivered. emit returning an error
// (client gone) stops it.
func (s *Server) follow(r *http.Request, jobID string, after int, emit func(inference.Event) error, ping func() error) error {
	wake, cancel := s.Hub.Subscribe("job:" + jobID)
	defer cancel()
	keepalive := time.NewTicker(15 * time.Second)
	defer keepalive.Stop()
	for {
		evs, err := s.Inference.Events(r.Context(), jobID, after, 500)
		if err != nil {
			return err
		}
		terminal := false
		for _, e := range evs {
			if err := emit(e); err != nil {
				return nil
			}
			after = e.Seq
			if e.Type == "status" {
				var d struct{ Status string }
				_ = json.Unmarshal(e.Data, &d)
				terminal = inference.Terminal(d.Status)
			}
		}
		if terminal {
			return nil
		}
		if len(evs) == 500 {
			continue
		}
		select {
		case <-r.Context().Done():
			return nil
		case <-wake:
		case <-time.After(2 * time.Second): // safety net if a notification is lost
		case <-keepalive.C:
			if err := ping(); err != nil {
				return nil
			}
		}
	}
}

func sse(w http.ResponseWriter) (http.Flusher, error) {
	f, ok := w.(http.Flusher)
	if !ok {
		return nil, fmt.Errorf("streaming unsupported")
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(200)
	f.Flush()
	return f, nil
}

// streamJob serves the job's event log as SSE. Clients resume after a
// disconnect with ?after=<seq> or the Last-Event-ID header and receive
// everything they missed, in order, exactly once.
func (s *Server) streamJob(w http.ResponseWriter, r *http.Request) error {
	p := auth.FromContext(r.Context())
	j, err := s.Inference.Get(r.Context(), s.ownerFilter(p), r.PathValue("id"))
	if err != nil {
		return err
	}
	after := 0
	if v := r.Header.Get("Last-Event-ID"); v != "" {
		after, _ = strconv.Atoi(v)
	}
	if v := r.URL.Query().Get("after"); v != "" {
		if after, err = strconv.Atoi(v); err != nil || after < 0 {
			return httpx.Invalid("after", "after must be a non-negative integer")
		}
	}
	f, err := sse(w)
	if err != nil {
		return err
	}
	return s.follow(r, j.ID, after, func(e inference.Event) error {
		_, err := fmt.Fprintf(w, "id: %d\nevent: %s\ndata: %s\n\n", e.Seq, e.Type, e.Data)
		f.Flush()
		return err
	}, func() error {
		_, err := fmt.Fprint(w, ": keepalive\n\n")
		f.Flush()
		return err
	})
}
