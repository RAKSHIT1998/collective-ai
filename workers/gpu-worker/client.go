package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/collective-ai/collective/network/protocol"
)

// Client talks to the coordinator. Every request after registration is
// signed with the worker's Ed25519 key; the coordinator never sees the key.
type Client struct {
	Base     string // the configured coordinator; used until others are known
	HTTP     *http.Client
	WorkerID string
	Key      ed25519.PrivateKey

	mu    sync.Mutex
	bases []string // coordinators discovered over p2p (verified records)
	cur   int
}

// SetBases replaces the coordinators the client may use. The configured Base
// stays first unless it is absent from a non-empty discovered list.
func (c *Client) SetBases(urls []string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	prev := c.current()
	c.bases = append([]string{c.Base}, without(urls, c.Base)...)
	c.cur = 0
	for i, b := range c.bases {
		if b == prev {
			c.cur = i
		}
	}
}

// Bases lists the coordinators the client knows, current first.
func (c *Client) Bases() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.bases) == 0 {
		return []string{c.Base}
	}
	return append([]string{c.bases[c.cur]}, without(c.bases, c.bases[c.cur])...)
}

func (c *Client) current() string {
	if len(c.bases) == 0 {
		return c.Base
	}
	return c.bases[c.cur]
}

// failover moves to the next known coordinator after a transport error.
func (c *Client) failover(from string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.bases) > 1 && c.bases[c.cur] == from {
		c.cur = (c.cur + 1) % len(c.bases)
		slog.Warn("coordinator unreachable; failing over", "from", from, "to", c.bases[c.cur])
	}
}

func without(list []string, drop string) []string {
	var out []string
	for _, s := range list {
		if s != drop && s != "" {
			out = append(out, s)
		}
	}
	return out
}

// APIError is a non-2xx coordinator response.
type APIError struct {
	Status int
	Code   string
	Msg    string
}

func (e *APIError) Error() string {
	return fmt.Sprintf("coordinator %d %s: %s", e.Status, e.Code, e.Msg)
}

func (c *Client) do(ctx context.Context, method, path string, in, out any, signed bool) (int, error) {
	var body []byte
	if in != nil {
		var err error
		if body, err = json.Marshal(in); err != nil {
			return 0, err
		}
	}
	// On a transport error, try each other known coordinator once. They share
	// state, so any of them can serve any request. Every try is signed afresh:
	// nonces are single-use across the whole network.
	c.mu.Lock()
	tries := max(1, len(c.bases))
	c.mu.Unlock()
	var status int
	var err error
	for i := 0; i < tries; i++ {
		c.mu.Lock()
		base := c.current()
		c.mu.Unlock()
		var transport bool
		status, transport, err = c.once(ctx, base, method, path, body, out, signed)
		if !transport || ctx.Err() != nil {
			return status, err
		}
		c.failover(base)
	}
	return status, err
}

func (c *Client) once(ctx context.Context, base, method, path string, body []byte, out any, signed bool) (int, bool, error) {
	status, err := c.send(ctx, base, method, path, body, out, signed)
	var te *transportError
	if errors.As(err, &te) {
		return status, true, te.err
	}
	return status, false, err
}

type transportError struct{ err error }

func (e *transportError) Error() string { return e.err.Error() }

func (c *Client) send(ctx context.Context, base, method, path string, body []byte, out any, signed bool) (int, error) {
	req, err := http.NewRequestWithContext(ctx, method, base+path, bytes.NewReader(body))
	if err != nil {
		return 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "collective-gpu-worker/"+version)
	if signed {
		ts := time.Now().Unix()
		nonce := protocol.NewNonce()
		req.Header.Set(protocol.HeaderWorkerID, c.WorkerID)
		req.Header.Set(protocol.HeaderTimestamp, strconv.FormatInt(ts, 10))
		req.Header.Set(protocol.HeaderNonce, nonce)
		req.Header.Set(protocol.HeaderSignature, protocol.SignRequest(c.Key, method, path, ts, nonce, body))
	}
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return 0, &transportError{err}
	}
	if resp.StatusCode == http.StatusBadGateway || resp.StatusCode == http.StatusServiceUnavailable {
		// A proxy in front of a dead coordinator: treat like unreachable.
		resp.Body.Close()
		return resp.StatusCode, &transportError{fmt.Errorf("coordinator %s returned %d", base, resp.StatusCode)}
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return resp.StatusCode, err
	}
	if resp.StatusCode >= 300 {
		var e struct {
			Error struct{ Code, Message string } `json:"error"`
		}
		_ = json.Unmarshal(data, &e)
		return resp.StatusCode, &APIError{Status: resp.StatusCode, Code: e.Error.Code, Msg: e.Error.Message}
	}
	if out != nil && resp.StatusCode != http.StatusNoContent && len(data) > 0 {
		if err := json.Unmarshal(data, out); err != nil {
			return resp.StatusCode, fmt.Errorf("decode %s: %w", path, err)
		}
	}
	return resp.StatusCode, nil
}

// Signed issues a signed POST.
func (c *Client) Signed(ctx context.Context, path string, in, out any) (int, error) {
	return c.do(ctx, http.MethodPost, path, in, out, true)
}

// Get issues an unsigned GET (public endpoints).
func (c *Client) Get(ctx context.Context, path string, out any) error {
	_, err := c.do(ctx, http.MethodGet, path, nil, out, false)
	return err
}

// Register enrols the worker using a one-time enrollment token.
func (c *Client) Register(ctx context.Context, req protocol.RegisterRequest) (*protocol.RegisterResponse, error) {
	var out protocol.RegisterResponse
	_, err := c.do(ctx, http.MethodPost, "/v1/worker/register", req, &out, false)
	return &out, err
}
