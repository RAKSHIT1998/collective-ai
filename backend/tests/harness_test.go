// Package tests holds integration tests that run the real coordinator
// (in-process HTTP server, real PostgreSQL and Redis). Workers in these tests
// speak the real signed protocol; only token generation is scripted so that
// assertions are deterministic. Real llama.cpp inference is exercised by
// scripts/e2e.sh.
//
// Requires TEST_DATABASE_URL (a database that will be WIPED) and REDIS_URL.
package tests

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/collective-ai/collective/backend/internal/api"
	"github.com/collective-ai/collective/backend/internal/auth"
	"github.com/collective-ai/collective/backend/internal/community"
	"github.com/collective-ai/collective/backend/internal/config"
	"github.com/collective-ai/collective/backend/internal/credits"
	"github.com/collective-ai/collective/backend/internal/db"
	"github.com/collective-ai/collective/backend/internal/inference"
	"github.com/collective-ai/collective/backend/internal/models"
	"github.com/collective-ai/collective/backend/internal/notify"
	"github.com/collective-ai/collective/backend/internal/ratelimit"
	"github.com/collective-ai/collective/backend/internal/workers"
	"github.com/collective-ai/collective/network/protocol"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
)

const testModel = "qwen2.5-0.5b-instruct-q4_k_m"

var testSHA = models.Seed[0].SHA256

type env struct {
	t    *testing.T
	srv  *httptest.Server
	db   *pgxpool.Pool
	cfg  *config.Config
	inf  *inference.Service
	pub  ed25519.PublicKey
	stop context.CancelFunc
}

func setup(t *testing.T) *env {
	t.Helper()
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("TEST_DATABASE_URL not set; skipping integration tests")
	}
	ctx := context.Background()
	pool, err := db.Open(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `DROP SCHEMA public CASCADE; CREATE SCHEMA public;`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	if _, err := models.SeedModels(ctx, pool); err != nil {
		t.Fatal(err)
	}
	ropt, _ := redis.ParseURL(envOr("REDIS_URL", "redis://localhost:6379/0"))
	ropt.DB = 15
	rdb := redis.NewClient(ropt)
	if err := rdb.FlushDB(ctx).Err(); err != nil {
		t.Skip("redis unavailable: ", err)
	}
	_, key, _ := ed25519.GenerateKey(rand.Reader)
	cfg := &config.Config{Env: "test", AccessTokenSecret: []byte(strings.Repeat("s", 32)), AccessTokenTTL: time.Minute,
		RefreshTokenTTL: time.Hour, SigningKey: key, SignupGrantCredits: 10000, WorkerRewardBPS: 7000, PreferMobile: true,
		QueueTimeout: 4 * time.Second, AssignTimeout: 2 * time.Second, LeaseTTL: 2 * time.Second, HeartbeatTTL: 30 * time.Second,
		MaxAttempts: 3, RateLimitPerMinute: 10000, PolicyVersion: "2026-12-01"}
	hub := notify.New(rdb)
	authSvc := &auth.Service{DB: pool, Secret: cfg.AccessTokenSecret, AccessTTL: cfg.AccessTokenTTL, RefreshTTL: cfg.RefreshTokenTTL,
		OnUserCreated: func(ctx context.Context, tx pgx.Tx, uid string) error {
			a, err := credits.EnsureAccount(ctx, tx, uid)
			if err != nil {
				return err
			}
			_, err = credits.Post(ctx, tx, a, cfg.SignupGrantCredits, "grant", "grant:signup:"+uid, "", "welcome", "")
			return err
		}}
	reg := &models.Registry{DB: pool, Key: key, HeartbeatTTL: cfg.HeartbeatTTL}
	inf := &inference.Service{DB: pool, Cfg: cfg, Models: reg, Hub: hub}
	pub := key.Public().(ed25519.PublicKey)
	s := &api.Server{Cfg: cfg, DB: pool, Redis: rdb, Auth: authSvc, Workers: &workers.Service{DB: pool, Redis: rdb, PubKey: pub},
		Models: reg, Inference: inf, Hub: hub, Limiter: &ratelimit.Limiter{R: rdb}, Community: &community.Service{DB: pool, NetKey: key}}
	bg, cancel := context.WithCancel(ctx)
	go hub.Run(bg)
	go inf.RunDispatcher(bg)
	srv := httptest.NewServer(s.Routes())
	e := &env{t: t, srv: srv, db: pool, cfg: cfg, inf: inf, pub: pub, stop: cancel}
	t.Cleanup(func() { srv.Close(); cancel(); rdb.Close(); pool.Close() })
	return e
}

func envOr(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

// ---------------------------------------------------------------- HTTP helpers

type resp struct {
	Status int
	Body   []byte
	Header http.Header
}

func (r resp) json(t *testing.T) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(r.Body, &m); err != nil {
		t.Fatalf("decode %d %s: %v", r.Status, r.Body, err)
	}
	return m
}

func (r resp) code() string {
	var m struct{ Error struct{ Code string } }
	_ = json.Unmarshal(r.Body, &m)
	return m.Error.Code
}

func (e *env) call(method, path, token string, body any, hdr ...string) resp {
	e.t.Helper()
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, _ := http.NewRequest(method, e.srv.URL+path, rd)
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	r, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer r.Body.Close()
	b, _ := io.ReadAll(r.Body)
	return resp{r.StatusCode, b, r.Header}
}

func (e *env) must(r resp, status int) map[string]any {
	e.t.Helper()
	if r.Status != status {
		e.t.Fatalf("want %d got %d: %s", status, r.Status, r.Body)
	}
	if len(r.Body) == 0 {
		return nil
	}
	return r.json(e.t)
}

var userN int

func (e *env) user(consents ...string) (token, id string) {
	e.t.Helper()
	userN++
	m := e.must(e.call("POST", "/v1/auth/register", "", map[string]any{"email": fmt.Sprintf("u%d-%d@example.test", userN, time.Now().UnixNano()),
		"password": "correct horse battery"}), 201)
	token = m["access_token"].(string)
	for _, c := range consents {
		e.must(e.call("POST", "/v1/consents", token, map[string]any{"consent_type": c, "granted": true, "policy_version": "2026-12-01"}), 201)
	}
	return token, m["user"].(map[string]any)["id"].(string)
}

// ---------------------------------------------------------------- test worker

type testWorker struct {
	e       *env
	id      string
	ownerID string
	key     ed25519.PrivateKey
}

func (e *env) worker(ownerToken string, thermal string) *testWorker {
	e.t.Helper()
	tok := e.must(e.call("POST", "/v1/workers/enrollment-tokens", ownerToken, map[string]any{"label": "t"}), 201)["token"].(string)
	pub, key, _ := ed25519.GenerateKey(rand.Reader)
	m := e.must(e.call("POST", "/v1/worker/register", "", protocol.RegisterRequest{EnrollmentToken: tok, PublicKey: protocol.B64(pub),
		Proof: protocol.B64(ed25519.Sign(key, protocol.RegistrationProof(tok, pub))), Name: "w", Kind: "gpu_server", MaxConcurrency: 1}), 201)
	w := &testWorker{e: e, id: m["worker_id"].(string), key: key}
	w.heartbeat(thermal, true)
	return w
}

func (w *testWorker) sign(method, path string, body []byte, ts int64, nonce string) http.Header {
	h := http.Header{}
	h.Set(protocol.HeaderWorkerID, w.id)
	h.Set(protocol.HeaderTimestamp, strconv.FormatInt(ts, 10))
	h.Set(protocol.HeaderNonce, nonce)
	h.Set(protocol.HeaderSignature, protocol.SignRequest(w.key, method, path, ts, nonce, body))
	return h
}

func (w *testWorker) raw(path string, body []byte, h http.Header) resp {
	req, _ := http.NewRequest("POST", w.e.srv.URL+path, bytes.NewReader(body))
	req.Header = h
	req.Header.Set("Content-Type", "application/json")
	r, err := http.DefaultClient.Do(req)
	if err != nil {
		w.e.t.Fatal(err)
	}
	defer r.Body.Close()
	b, _ := io.ReadAll(r.Body)
	return resp{r.StatusCode, b, r.Header}
}

func (w *testWorker) post(path string, v any) resp {
	b, _ := json.Marshal(v)
	return w.raw(path, b, w.sign("POST", path, b, time.Now().Unix(), protocol.NewNonce()))
}

func (w *testWorker) heartbeat(thermal string, accepting bool) {
	w.e.t.Helper()
	w.e.must(w.post("/v1/worker/heartbeat", protocol.Heartbeat{
		Hardware: protocol.WorkerHardware{RAMFreeMB: 8000, CPUCores: 8}, ThermalState: thermal, Accepting: accepting,
		Models: []protocol.InstalledModel{{Slug: testModel, SHA256: testSHA}}}), 200)
}

func (w *testWorker) poll() *protocol.Assignment {
	w.e.t.Helper()
	r := w.post("/v1/worker/assignments/poll", map[string]any{})
	if r.Status == 204 {
		return nil
	}
	var a protocol.Assignment
	if r.Status != 200 || json.Unmarshal(r.Body, &a) != nil {
		w.e.t.Fatalf("poll %d %s", r.Status, r.Body)
	}
	if _, err := protocol.VerifyLease(w.e.pub, a.Lease, w.id, time.Now()); err != nil {
		w.e.t.Fatalf("lease signature invalid: %v", err)
	}
	return &a
}

// run executes an assignment with scripted output.
func (w *testWorker) run(a *protocol.Assignment, parts []string, promptTok, compTok int) {
	w.e.t.Helper()
	l := a.Lease.Lease
	base := "/v1/worker/jobs/" + l.JobID
	w.e.must(w.post(base+"/accept", protocol.LeaseAck{FencingToken: l.FencingToken}), 200)
	for _, p := range parts {
		w.e.must(w.post(base+"/events", protocol.JobEventBatch{FencingToken: l.FencingToken, Delta: p, Tokens: 1}), 200)
	}
	w.e.must(w.post(base+"/complete", protocol.JobCompletion{FencingToken: l.FencingToken, FinishReason: "stop",
		PromptTokens: promptTok, CompletionTokens: compTok}), 200)
}

func submitBody(key, text string) map[string]any {
	return map[string]any{"model": testModel, "messages": []map[string]string{{"role": "user", "content": text}},
		"params": map[string]any{"max_tokens": 64}, "idempotency_key": key}
}

// waitStatus polls until the job reaches one of the statuses.
func (e *env) waitStatus(token, id string, statuses ...string) map[string]any {
	e.t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		j := e.must(e.call("GET", "/v1/inference/jobs/"+id, token, nil), 200)
		for _, s := range statuses {
			if j["status"] == s {
				return j
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	e.t.Fatalf("job %s never reached %v", id, statuses)
	return nil
}

// pollUntil polls the worker until an assignment arrives.
func (w *testWorker) pollUntil() *protocol.Assignment {
	w.e.t.Helper()
	for i := 0; i < 10; i++ {
		if a := w.poll(); a != nil {
			return a
		}
	}
	w.e.t.Fatal("no assignment received")
	return nil
}

func (e *env) balance(token string) (bal, reserved int64) {
	m := e.must(e.call("GET", "/v1/credits/balance", token, nil), 200)
	return int64(m["balance"].(float64)), int64(m["reserved"].(float64))
}

// assignedWorker waits until the job is ASSIGNED and returns the worker id.
func (e *env) assignedWorker(jobID string) string {
	e.t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		var status string
		var wid *string
		_ = e.db.QueryRow(context.Background(), `SELECT status, assigned_worker_id::text FROM inference_jobs WHERE id=$1`, jobID).Scan(&status, &wid)
		if status == "ASSIGNED" && wid != nil {
			return *wid
		}
		time.Sleep(50 * time.Millisecond)
	}
	e.t.Fatal("job never assigned")
	return ""
}
