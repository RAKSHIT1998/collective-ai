package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

// A coordinator that dies is replaced by another discovered one, and each
// try is signed afresh (a nonce is never sent twice).
func TestClientFailsOverAndResigns(t *testing.T) {
	var mu sync.Mutex
	nonces := map[string]bool{}
	ok := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		n := r.Header.Get("X-Collective-Nonce")
		if nonces[n] {
			t.Errorf("nonce reused")
		}
		nonces[n] = true
		w.Write([]byte(`{"ok":true}`))
	}))
	defer ok.Close()
	dead := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	deadURL := dead.URL
	dead.Close() // connection refused from now on

	_, key, _ := ed25519.GenerateKey(rand.Reader)
	c := &Client{Base: deadURL, HTTP: &http.Client{Timeout: 2 * time.Second}, WorkerID: "w", Key: key}
	c.SetBases([]string{ok.URL})
	var out struct{ OK bool }
	if _, err := c.Signed(context.Background(), "/v1/worker/heartbeat", map[string]any{}, &out); err != nil || !out.OK {
		t.Fatalf("no failover: %v", err)
	}
	if got := c.Bases()[0]; got != ok.URL {
		t.Fatalf("current coordinator %s, want %s", got, ok.URL)
	}
	// Without alternates, a dead coordinator is a plain error.
	solo := &Client{Base: deadURL, HTTP: &http.Client{Timeout: 2 * time.Second}, WorkerID: "w", Key: key}
	if _, err := solo.Signed(context.Background(), "/v1/worker/heartbeat", map[string]any{}, nil); err == nil {
		t.Fatal("expected an error with no other coordinator")
	}
}
