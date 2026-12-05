package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"time"

	"github.com/collective-ai/collective/network/protocol"
)

// Client talks to the coordinator. Every request after registration is
// signed with the worker's Ed25519 key; the coordinator never sees the key.
type Client struct {
	Base     string
	HTTP     *http.Client
	WorkerID string
	Key      ed25519.PrivateKey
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
	req, err := http.NewRequestWithContext(ctx, method, c.Base+path, bytes.NewReader(body))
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
		return 0, err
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
