package newsbot

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

// A bot started next to its relay waits until the relay answers before its
// first run, instead of failing that run with "connection refused".
func TestWaitForRelayWaitsUntilTheRelayAnswers(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/relay/info" {
			http.NotFound(w, r)
			return
		}
		if calls.Add(1) < 3 { // still starting
			http.Error(w, "starting", http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()
	r := &Runner{Relays: []string{srv.URL}, StartWait: 30 * time.Second}
	start := time.Now()
	r.waitForRelay(context.Background())
	if got := calls.Load(); got != 3 {
		t.Fatalf("relay asked %d times, want 3 (two refusals, then ready)", got)
	}
	if d := time.Since(start); d < 2*time.Second || d > 10*time.Second {
		t.Fatalf("waited %v, want about 2s", d)
	}
}

func TestWaitForRelayGivesUpAtTheDeadline(t *testing.T) {
	r := &Runner{Relays: []string{"http://127.0.0.1:1"}, StartWait: 1500 * time.Millisecond}
	start := time.Now()
	r.waitForRelay(context.Background())
	if d := time.Since(start); d < 1500*time.Millisecond || d > 5*time.Second {
		t.Fatalf("gave up after %v, want about 1.5s", d)
	}
}
