package tests

import (
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/collective-ai/collective/network/protocol"
)

func TestAuthLifecycle(t *testing.T) {
	e := setup(t)
	r := e.call("POST", "/v1/auth/register", "", map[string]any{"email": "a@example.test", "password": "short"})
	if r.Status != 400 {
		t.Fatalf("weak password accepted: %d", r.Status)
	}
	m := e.must(e.call("POST", "/v1/auth/register", "", map[string]any{"email": "a@example.test", "password": "long enough password"}), 201)
	if e.call("POST", "/v1/auth/register", "", map[string]any{"email": "A@example.test", "password": "long enough password"}).code() != "email_taken" {
		t.Fatal("duplicate email (case-insensitive) accepted")
	}
	if e.call("POST", "/v1/auth/login", "", map[string]any{"email": "a@example.test", "password": "wrong password!!"}).Status != 401 {
		t.Fatal("wrong password accepted")
	}
	refresh := m["refresh_token"].(string)
	r2 := e.must(e.call("POST", "/v1/auth/refresh", "", map[string]any{"refresh_token": refresh}), 200)
	// Reusing the rotated token = theft: rejected, and the whole family revoked.
	if e.call("POST", "/v1/auth/refresh", "", map[string]any{"refresh_token": refresh}).Status != 401 {
		t.Fatal("refresh token reuse accepted")
	}
	if e.call("POST", "/v1/auth/refresh", "", map[string]any{"refresh_token": r2["refresh_token"]}).Status != 401 {
		t.Fatal("reuse detection did not revoke the token family")
	}
	if e.call("GET", "/v1/me", r2["access_token"].(string), nil).code() != "session_revoked" {
		t.Fatal("access token of revoked session still valid")
	}
	if e.call("GET", "/v1/me", "v1.forged.token", nil).Status != 401 {
		t.Fatal("forged token accepted")
	}
	if e.call("GET", "/v1/me", "", nil).Status != 401 {
		t.Fatal("missing auth accepted")
	}
}

func TestWorkerAuthenticationSecurity(t *testing.T) {
	e := setup(t)
	owner, _ := e.user("compute_contribution")
	tok := e.must(e.call("POST", "/v1/workers/enrollment-tokens", owner, map[string]any{}), 201)["token"].(string)
	pub, key, _ := ed25519.GenerateKey(rand.Reader)
	_, otherKey, _ := ed25519.GenerateKey(rand.Reader)
	reg := protocol.RegisterRequest{EnrollmentToken: tok, PublicKey: protocol.B64(pub), Name: "w", Kind: "gpu_server"}

	// Proof signed by a different key: rejected.
	reg.Proof = protocol.B64(ed25519.Sign(otherKey, protocol.RegistrationProof(tok, pub)))
	if e.call("POST", "/v1/worker/register", "", reg).code() != "invalid_proof" {
		t.Fatal("registration without key possession accepted")
	}
	reg.Proof = protocol.B64(ed25519.Sign(key, protocol.RegistrationProof(tok, pub)))
	m := e.must(e.call("POST", "/v1/worker/register", "", reg), 201)
	if m["coordinator_public_key"] != protocol.B64(e.pub) {
		t.Fatal("coordinator key not returned for pinning")
	}
	// Enrollment tokens are single-use.
	pub2, key2, _ := ed25519.GenerateKey(rand.Reader)
	if e.call("POST", "/v1/worker/register", "", protocol.RegisterRequest{EnrollmentToken: tok, PublicKey: protocol.B64(pub2),
		Proof: protocol.B64(ed25519.Sign(key2, protocol.RegistrationProof(tok, pub2))), Name: "w2", Kind: "gpu_server"}).code() != "invalid_enrollment_token" {
		t.Fatal("enrollment token reused")
	}
	w := &testWorker{e: e, id: m["worker_id"].(string), key: key}
	body := []byte(`{"thermal_state":"nominal","accepting":false}`)
	path := "/v1/worker/heartbeat"
	h := w.sign("POST", path, body, time.Now().Unix(), protocol.NewNonce())
	e.must(w.raw(path, body, h.Clone()), 200)
	// Replay of the identical signed request.
	if r := w.raw(path, body, h.Clone()); r.code() != "replayed_request" {
		t.Fatalf("replay accepted: %d %s", r.Status, r.Body)
	}
	// Expired timestamp.
	if r := w.raw(path, body, w.sign("POST", path, body, time.Now().Add(-5*time.Minute).Unix(), protocol.NewNonce())); r.code() != "invalid_signature" {
		t.Fatalf("stale request accepted: %s", r.Body)
	}
	// Signed by the wrong key.
	imp := &testWorker{e: e, id: w.id, key: otherKey}
	if r := imp.post(path, map[string]any{}); r.code() != "invalid_signature" {
		t.Fatalf("impersonation accepted: %s", r.Body)
	}
	// Body tampering after signing.
	h2 := w.sign("POST", path, body, time.Now().Unix(), protocol.NewNonce())
	if r := w.raw(path, []byte(`{"thermal_state":"nominal","accepting":true}`), h2); r.code() != "invalid_signature" {
		t.Fatal("tampered body accepted")
	}
	// A user token cannot call worker endpoints.
	if e.call("POST", path, owner, map[string]any{}).Status != 401 {
		t.Fatal("user token accepted on worker endpoint")
	}
	// Model hash tampering: a wrong hash is not counted as installed.
	r := w.post(path, protocol.Heartbeat{ThermalState: "nominal", Accepting: true,
		Models: []protocol.InstalledModel{{Slug: testModel, SHA256: strings.Repeat("0", 64)}}})
	if v := e.must(r, 200)["verified_models"].(float64); v != 0 {
		t.Fatal("model with wrong hash accepted as installed")
	}
}

func TestSharedInferenceEndToEnd(t *testing.T) {
	e := setup(t)
	owner, ownerID := e.user("compute_contribution")
	alice, _ := e.user("shared_inference")
	w := e.worker(owner, "nominal")

	conv := e.must(e.call("POST", "/v1/conversations", alice, map[string]any{"title": "t", "privacy": "shared_allowed"}), 201)
	body := submitBody("k1", "hello there")
	body["conversation_id"] = conv["id"]
	j := e.must(e.call("POST", "/v1/inference/jobs", alice, body), 202)
	id := j["id"].(string)
	if _, reserved := e.balance(alice); reserved == 0 {
		t.Fatal("no credits reserved")
	}

	// Stream concurrently while the worker runs.
	streamed := make(chan []string, 1)
	go func() {
		req, _ := http.NewRequestWithContext(context.Background(), "GET", e.srv.URL+"/v1/inference/jobs/"+id+"/stream", nil)
		req.Header.Set("Authorization", "Bearer "+alice)
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			streamed <- nil
			return
		}
		defer r.Body.Close()
		var lines []string
		sc := bufio.NewScanner(r.Body)
		for sc.Scan() {
			if strings.HasPrefix(sc.Text(), "data: ") {
				lines = append(lines, sc.Text())
			}
		}
		streamed <- lines
	}()
	a := w.pollUntil()
	if a.Lease.Lease.JobID != id || a.Messages[0].Content != "hello there" {
		t.Fatalf("wrong assignment %+v", a)
	}
	// Worker claims absurd token counts; coordinator must bound them.
	w.run(a, []string{"Hi", " there", "!"}, 1_000_000, 1_000_000)
	done := e.waitStatus(alice, id, "COMPLETED")
	if done["output"] != "Hi there!" {
		t.Fatalf("output %q", done["output"])
	}
	if ct := done["completion_tokens"].(float64); ct > 9 { // ≤ output bytes
		t.Fatalf("completion tokens not bounded: %v", ct)
	}
	if done["source"].(map[string]any)["execution"] != "shared" {
		t.Fatal("source not reported")
	}
	lines := <-streamed
	joined := strings.Join(lines, "\n")
	for _, want := range []string{`"CREATED"`, `"QUEUED"`, `"ASSIGNED"`, `"ACCEPTED"`, `"RUNNING"`, `" there"`, `"COMPLETED"`} {
		if !strings.Contains(joined, want) {
			t.Fatalf("stream missing %s:\n%s", want, joined)
		}
	}
	// Resume from a sequence number replays only the tail.
	req, _ := http.NewRequest("GET", e.srv.URL+"/v1/inference/jobs/"+id+"/stream?after=6", nil)
	req.Header.Set("Authorization", "Bearer "+alice)
	r, _ := http.DefaultClient.Do(req)
	sc := bufio.NewScanner(r.Body)
	first := ""
	for sc.Scan() {
		if strings.HasPrefix(sc.Text(), "id: ") {
			first = sc.Text()
			break
		}
	}
	r.Body.Close()
	if first != "id: 7" {
		t.Fatalf("resume started at %q", first)
	}

	// Credits: zero-sum settlement, user charged, worker owner paid 70%.
	charged := int64(done["credits_charged"].(float64))
	bal, reserved := e.balance(alice)
	if reserved != 0 || bal != 10000-charged || charged <= 0 {
		t.Fatalf("alice bal=%d reserved=%d charged=%d", bal, reserved, charged)
	}
	ownerBal, _ := e.balance(owner)
	reward := charged * 7000 / 10000
	if ownerBal != 10000+reward {
		t.Fatalf("owner balance %d want %d", ownerBal, 10000+reward)
	}
	var sum int64
	e.db.QueryRow(context.Background(), `SELECT sum(amount) FROM credit_ledger WHERE kind IN ('charge','earn','platform_fee')`).Scan(&sum)
	if sum != 0 {
		t.Fatalf("settlement not zero-sum: %d", sum)
	}
	// Conversation recorded both turns, attributed to shared execution.
	msgs := e.must(e.call("GET", "/v1/conversations/"+conv["id"].(string)+"/messages", alice, nil), 200)["data"].([]any)
	if len(msgs) != 2 || msgs[0].(map[string]any)["source"] != "shared" {
		t.Fatalf("messages %v", msgs)
	}
	// Late duplicate completion is rejected (lease released).
	if r := w.post("/v1/worker/jobs/"+id+"/complete", protocol.JobCompletion{FencingToken: a.Lease.Lease.FencingToken, FinishReason: "stop"}); r.Status != 409 {
		t.Fatalf("duplicate completion accepted: %d", r.Status)
	}
	var n int
	e.db.QueryRow(context.Background(), `SELECT count(*) FROM credit_ledger WHERE job_id=$1`, id).Scan(&n)
	if n != 3 {
		t.Fatalf("expected 3 ledger rows for job, got %d (duplicate credit?)", n)
	}
	_ = ownerID
}

func TestLeaseExpiryRetriesOnAnotherWorkerAndFencesStaleWorker(t *testing.T) {
	e := setup(t)
	owner, _ := e.user("compute_contribution")
	alice, _ := e.user("shared_inference")
	w1 := e.worker(owner, "nominal")
	j := e.must(e.call("POST", "/v1/inference/jobs", alice, submitBody("k", "q")), 202)
	id := j["id"].(string)
	a1 := w1.pollUntil()
	l1 := a1.Lease.Lease
	e.must(w1.post("/v1/worker/jobs/"+id+"/accept", protocol.LeaseAck{FencingToken: l1.FencingToken}), 200)
	e.must(w1.post("/v1/worker/jobs/"+id+"/events", protocol.JobEventBatch{FencingToken: l1.FencingToken, Delta: "partial"}), 200)

	// w1 goes silent. A second worker joins; after lease expiry the job moves.
	w2 := e.worker(owner, "nominal")
	a2 := w2.pollUntil()
	if a2.Lease.Lease.WorkerID != w2.id || a2.Lease.Lease.FencingToken <= l1.FencingToken {
		t.Fatalf("job not reassigned with a higher fencing token: %+v", a2.Lease.Lease)
	}
	// w1 wakes up and reports with its stale token: refused.
	r := w1.post("/v1/worker/jobs/"+id+"/events", protocol.JobEventBatch{FencingToken: l1.FencingToken, Delta: "zombie"})
	if r.code() != "stale_lease" {
		t.Fatalf("stale worker report accepted: %s", r.Body)
	}
	w2.run(a2, []string{"fresh"}, 5, 1)
	done := e.waitStatus(alice, id, "COMPLETED")
	if done["output"] != "fresh" || done["attempts"].(float64) != 2 {
		t.Fatalf("got %v", done)
	}
	// Stream tells clients to discard the partial output of attempt 1.
	evs, _ := e.inf.Events(context.Background(), id, 0, 100)
	found := false
	for _, ev := range evs {
		if strings.Contains(string(ev.Data), `"reset_output": true`) {
			found = true
		}
	}
	if !found {
		t.Fatal("no reset_output event after a failed partial attempt")
	}
	var expired int
	e.db.QueryRow(context.Background(), `SELECT leases_expired FROM workers WHERE id=$1`, w1.id).Scan(&expired)
	if expired != 1 {
		t.Fatal("lease expiry not counted against worker reliability")
	}
}

func TestRetryLimitFailsAndReleasesCredits(t *testing.T) {
	e := setup(t)
	owner, _ := e.user("compute_contribution")
	alice, _ := e.user("shared_inference")
	var ws []*testWorker
	for i := 0; i < 3; i++ {
		ws = append(ws, e.worker(owner, "nominal"))
	}
	id := e.must(e.call("POST", "/v1/inference/jobs", alice, submitBody("k", "q")), 202)["id"].(string)
	byID := map[string]*testWorker{}
	for _, w := range ws {
		byID[w.id] = w
	}
	seen := map[string]bool{}
	for attempt := 0; attempt < 3; attempt++ {
		w := byID[e.assignedWorker(id)]
		if seen[w.id] {
			t.Fatal("job re-assigned to a worker that already failed it")
		}
		seen[w.id] = true
		a := w.pollUntil()
		e.must(w.post("/v1/worker/jobs/"+id+"/fail", protocol.JobFailure{FencingToken: a.Lease.Lease.FencingToken, Reason: "boom", Retryable: true}), 200)
	}
	j := e.waitStatus(alice, id, "FAILED")
	if j["attempts"].(float64) != 3 {
		t.Fatalf("attempts %v", j["attempts"])
	}
	if bal, res := e.balance(alice); bal != 10000 || res != 0 {
		t.Fatalf("credits not released: bal=%d reserved=%d", bal, res)
	}
}

func TestIdempotencyCancelAndIsolation(t *testing.T) {
	e := setup(t)
	owner, _ := e.user("compute_contribution")
	alice, _ := e.user("shared_inference")
	bob, _ := e.user("shared_inference")
	e.worker(owner, "nominal")

	j1 := e.must(e.call("POST", "/v1/inference/jobs", alice, submitBody("same", "q")), 202)
	j2 := e.must(e.call("POST", "/v1/inference/jobs", alice, submitBody("same", "q")), 200)
	if j1["id"] != j2["id"] {
		t.Fatal("idempotent resubmission created a second job")
	}
	if e.call("POST", "/v1/inference/jobs", alice, submitBody("same", "different")).code() != "idempotency_conflict" {
		t.Fatal("idempotency key reused for a different request")
	}
	if _, res := e.balance(alice); res == 0 {
		t.Fatal("expected one reservation")
	}
	id := j1["id"].(string)
	// Bob can't see, stream or cancel Alice's job.
	for _, r := range []resp{e.call("GET", "/v1/inference/jobs/"+id, bob, nil), e.call("GET", "/v1/inference/jobs/"+id+"/stream", bob, nil),
		e.call("POST", "/v1/inference/jobs/"+id+"/cancel", bob, nil)} {
		if r.Status != 404 {
			t.Fatalf("cross-user access: %d %s", r.Status, r.Body)
		}
	}
	c := e.must(e.call("POST", "/v1/inference/jobs/"+id+"/cancel", alice, nil), 200)
	if c["status"] != "CANCELLED" {
		t.Fatal("not cancelled")
	}
	if bal, res := e.balance(alice); bal != 10000 || res != 0 {
		t.Fatalf("cancel did not release hold: %d %d", bal, res)
	}
	// Bob can't touch Alice's conversations.
	conv := e.must(e.call("POST", "/v1/conversations", alice, map[string]any{"privacy": "shared_allowed"}), 201)
	if e.call("DELETE", "/v1/conversations/"+conv["id"].(string), bob, nil).Status != 404 {
		t.Fatal("cross-user conversation delete")
	}
}

func TestPrivacyAndCapacityRules(t *testing.T) {
	e := setup(t)
	alice, _ := e.user()
	if e.call("POST", "/v1/inference/jobs", alice, submitBody("k", "q")).code() != "shared_consent_required" {
		t.Fatal("shared inference allowed without consent")
	}
	e.must(e.call("POST", "/v1/consents", alice, map[string]any{"consent_type": "shared_inference", "granted": true, "policy_version": "2026-12-01"}), 201)
	// No workers online → explicit no-capacity, never a silent fallback.
	r := e.call("POST", "/v1/inference/jobs", alice, submitBody("k", "q"))
	if r.Status != 503 || r.code() != "no_shared_capacity" {
		t.Fatalf("got %d %s", r.Status, r.Body)
	}
	owner, _ := e.user("compute_contribution")
	e.worker(owner, "nominal")
	local := e.must(e.call("POST", "/v1/conversations", alice, map[string]any{"privacy": "local_only"}), 201)
	b := submitBody("k2", "q")
	b["conversation_id"] = local["id"]
	if e.call("POST", "/v1/inference/jobs", alice, b).code() != "conversation_local_only" {
		t.Fatal("local-only conversation sent to shared worker")
	}
	// Withdrawing consent takes effect immediately.
	e.must(e.call("POST", "/v1/consents", alice, map[string]any{"consent_type": "shared_inference", "granted": false, "policy_version": "2026-12-01"}), 201)
	if e.call("POST", "/v1/inference/jobs", alice, submitBody("k3", "q")).code() != "shared_consent_required" {
		t.Fatal("withdrawn consent ignored")
	}
}

func TestSchedulerNeverRoutesToHotWorkerAndSelfDealingEarnsNothing(t *testing.T) {
	e := setup(t)
	owner, _ := e.user("compute_contribution", "shared_inference")
	hot := e.worker(owner, "critical")
	id := e.must(e.call("POST", "/v1/inference/jobs", owner, submitBody("k", "q")), 202)["id"].(string)
	time.Sleep(1200 * time.Millisecond) // several scheduler passes
	var status string
	e.db.QueryRow(context.Background(), `SELECT status FROM inference_jobs WHERE id=$1`, id).Scan(&status)
	if status != "QUEUED" {
		t.Fatalf("job routed to a critically hot worker (status %s)", status)
	}
	hot.heartbeat("nominal", true)
	a := hot.pollUntil()
	hot.run(a, []string{"ok"}, 3, 1)
	j := e.waitStatus(owner, id, "COMPLETED")
	if j["credits_charged"].(float64) != 0 {
		t.Fatal("self-served job was charged")
	}
	if bal, _ := e.balance(owner); bal != 10000 {
		t.Fatalf("self-dealing changed balance: %d", bal)
	}
}

func TestQueueDeadlineExpires(t *testing.T) {
	e := setup(t)
	owner, _ := e.user("compute_contribution")
	alice, _ := e.user("shared_inference")
	w := e.worker(owner, "nominal")
	id := e.must(e.call("POST", "/v1/inference/jobs", alice, submitBody("k", "q")), 202)["id"].(string)
	w.heartbeat("nominal", false) // stops accepting before taking the job
	// The job may have been assigned before the heartbeat; never accept it.
	j := e.waitStatus(alice, id, "EXPIRED", "FAILED")
	if bal, res := e.balance(alice); bal != 10000 || res != 0 {
		t.Fatalf("expired job kept credits: %v %d %d", j["status"], bal, res)
	}
}

func TestLedgerIsAppendOnly(t *testing.T) {
	e := setup(t)
	e.user()
	if _, err := e.db.Exec(context.Background(), `UPDATE credit_ledger SET amount=999999`); err == nil {
		t.Fatal("ledger row was modified")
	}
	if _, err := e.db.Exec(context.Background(), `DELETE FROM credit_ledger`); err == nil {
		t.Fatal("ledger row was deleted")
	}
	if _, err := e.db.Exec(context.Background(), `DELETE FROM audit_logs`); err == nil {
		t.Fatal("audit log deleted")
	}
}

func TestOpenAICompatibleEndpoint(t *testing.T) {
	e := setup(t)
	owner, _ := e.user("compute_contribution")
	dev, _ := e.user()
	w := e.worker(owner, "nominal")
	k := e.must(e.call("POST", "/v1/developer/api-keys", dev, map[string]any{"name": "ci"}), 201)
	key := k["secret"].(string)
	if !strings.HasPrefix(key, "cai_sk_") {
		t.Fatal("bad key format")
	}
	if list := e.must(e.call("GET", "/v1/developer/api-keys", dev, nil), 200); strings.Contains(string(mustJSON(list)), key) {
		t.Fatal("API key secret returned after creation")
	}
	r := e.call("POST", "/v1/chat/completions", key, map[string]any{"model": testModel, "messages": []any{map[string]any{"role": "user", "content": "x"}}, "tools": []any{}})
	if r.Status != 400 || !strings.Contains(string(r.Body), "unsupported_parameter") {
		t.Fatalf("unsupported param not rejected: %s", r.Body)
	}
	// API keys can't manage the account.
	if e.call("POST", "/v1/developer/api-keys", key, map[string]any{"name": "x"}).Status != 403 {
		t.Fatal("API key used to mint API keys")
	}
	go func() {
		a := w.pollUntil()
		w.run(a, []string{"Hello", " world"}, 4, 2)
	}()
	req, _ := http.NewRequest("POST", e.srv.URL+"/v1/chat/completions", strings.NewReader(
		`{"model":"`+testModel+`","messages":[{"role":"user","content":[{"type":"text","text":"hi"}]}],"stream":true,"stream_options":{"include_usage":true},"max_tokens":16}`))
	req.Header.Set("Authorization", "Bearer "+key)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var content strings.Builder
	var sawDone, sawUsage, sawFinish bool
	sc := bufio.NewScanner(resp.Body)
	for sc.Scan() {
		data, ok := strings.CutPrefix(sc.Text(), "data: ")
		if !ok {
			continue
		}
		if data == "[DONE]" {
			sawDone = true
			break
		}
		var c struct {
			Object  string
			Choices []struct {
				Delta        struct{ Content string }
				FinishReason *string `json:"finish_reason"`
			}
			Usage *struct {
				TotalTokens int `json:"total_tokens"`
			}
		}
		if err := json.Unmarshal([]byte(data), &c); err != nil {
			t.Fatalf("bad chunk %s", data)
		}
		if c.Object != "chat.completion.chunk" {
			t.Fatalf("object %q", c.Object)
		}
		for _, ch := range c.Choices {
			content.WriteString(ch.Delta.Content)
			if ch.FinishReason != nil && *ch.FinishReason == "stop" {
				sawFinish = true
			}
		}
		if c.Usage != nil && c.Usage.TotalTokens > 0 {
			sawUsage = true
		}
	}
	if content.String() != "Hello world" || !sawDone || !sawUsage || !sawFinish {
		t.Fatalf("content=%q done=%v usage=%v finish=%v", content.String(), sawDone, sawUsage, sawFinish)
	}
	usage := e.must(e.call("GET", "/v1/developer/usage", dev, nil), 200)
	if len(usage["recent_requests"].([]any)) != 1 {
		t.Fatal("API request not recorded in developer usage")
	}
}

func TestAdminRequiresRoleAndIsAudited(t *testing.T) {
	e := setup(t)
	u, uid := e.user()
	if e.call("GET", "/v1/admin/overview", u, nil).Status != 403 {
		t.Fatal("non-admin reached admin API")
	}
	e.db.Exec(context.Background(), `UPDATE users SET role='admin' WHERE id=$1`, uid)
	e.must(e.call("GET", "/v1/admin/overview", u, nil), 200)
	// Approving a model demands an explicit license review.
	if e.call("POST", "/v1/admin/models/llama-3.2-1b-instruct-q4_k_m/status", u, map[string]any{"status": "approved"}).Status != 400 {
		t.Fatal("model approved without license review")
	}
	e.must(e.call("POST", "/v1/admin/models/llama-3.2-1b-instruct-q4_k_m/status", u, map[string]any{"status": "approved", "license_reviewed": true, "note": "Llama 3.2 community license reviewed"}), 200)
	bob, bobID := e.user()
	e.must(e.call("POST", "/v1/admin/credits/adjust", u, map[string]any{"user_id": bobID, "amount": 500, "kind": "grant", "reason": "pilot", "idempotency_key": "g1"}), 200)
	dup := e.must(e.call("POST", "/v1/admin/credits/adjust", u, map[string]any{"user_id": bobID, "amount": 500, "kind": "grant", "reason": "pilot", "idempotency_key": "g1"}), 200)
	if dup["duplicate"] != true {
		t.Fatal("duplicate grant posted twice")
	}
	if bal, _ := e.balance(bob); bal != 10500 {
		t.Fatalf("bob balance %d", bal)
	}
	audit := e.must(e.call("GET", "/v1/admin/audit", u, nil), 200)["data"].([]any)
	actions := map[string]bool{}
	for _, a := range audit {
		actions[a.(map[string]any)["action"].(string)] = true
	}
	if !actions["model.status.approved"] || !actions["credits.grant"] {
		t.Fatalf("privileged actions not audited: %v", actions)
	}
}

func mustJSON(v any) []byte { b, _ := json.Marshal(v); return b }

func TestEraseSharedContent(t *testing.T) {
	e := setup(t)
	if r := e.call("GET", "/v1/developer/api-keys", func() string { tk, _ := e.user(); return tk }(), nil); !strings.Contains(string(r.Body), `"data":[]`) {
		t.Fatalf("empty list must be [] not null: %s", r.Body)
	}
	owner, _ := e.user("compute_contribution")
	alice, _ := e.user("shared_inference")
	bob, _ := e.user("shared_inference")
	w := e.worker(owner, "nominal")

	id := e.must(e.call("POST", "/v1/inference/jobs", alice, submitBody("e1", "my secret question")), 202)["id"].(string)
	w.run(w.pollUntil(), []string{"secret", " answer"}, 3, 2)
	done := e.waitStatus(alice, id, "COMPLETED")
	charged := done["credits_charged"]

	// Another user's call never touches alice's data.
	e.must(e.call("POST", "/v1/me/shared-content/erase", bob, nil), 200)
	if j := e.must(e.call("GET", "/v1/inference/jobs/"+id, alice, nil), 200); j["output"] != "secret answer" {
		t.Fatalf("bob erased alice's job: %v", j["output"])
	}

	r := e.must(e.call("POST", "/v1/me/shared-content/erase", alice, nil), 200)
	if r["erased_jobs"].(float64) != 1 {
		t.Fatalf("erased %v", r["erased_jobs"])
	}
	j := e.must(e.call("GET", "/v1/inference/jobs/"+id, alice, nil), 200)
	if j["output"] != "" || j["credits_charged"] != charged {
		t.Fatalf("after erase: output=%q charged=%v (billing must be preserved)", j["output"], j["credits_charged"])
	}
	var req string
	var deltas int
	e.db.QueryRow(context.Background(), `SELECT request::text FROM inference_jobs WHERE id=$1`, id).Scan(&req)
	e.db.QueryRow(context.Background(), `SELECT count(*) FROM job_events WHERE job_id=$1 AND type='delta'`, id).Scan(&deltas)
	if strings.Contains(req, "secret") || deltas != 0 {
		t.Fatalf("content remains: request=%s deltas=%d", req, deltas)
	}
	// Idempotent.
	if r := e.must(e.call("POST", "/v1/me/shared-content/erase", alice, nil), 200); r["erased_jobs"].(float64) != 0 {
		t.Fatalf("second erase %v", r["erased_jobs"])
	}
}

// Found by the fleet simulation: phones that decline offers (unplugged, not
// on Wi-Fi) must not use up a job's retry budget, and a worker on a lossy
// network must be able to resend an output batch without duplicating text.
func TestDeclinesDoNotConsumeRetriesAndResendsAreIdempotent(t *testing.T) {
	e := setup(t)
	owner, _ := e.user("compute_contribution")
	alice, _ := e.user("shared_inference")
	var ws []*testWorker
	for i := 0; i < 5; i++ {
		ws = append(ws, e.worker(owner, "nominal"))
	}
	byID := map[string]*testWorker{}
	for _, w := range ws {
		byID[w.id] = w
	}
	id := e.must(e.call("POST", "/v1/inference/jobs", alice, submitBody("k", "q")), 202)["id"].(string)
	// Four workers in a row decline the offer: more than max_attempts (3).
	for i := 0; i < 4; i++ {
		w := byID[e.assignedWorker(id)]
		a := w.pollUntil()
		e.must(w.post("/v1/worker/jobs/"+id+"/reject", protocol.LeaseAck{FencingToken: a.Lease.Lease.FencingToken, Reason: "device not eligible: unplugged"}), 200)
		w.heartbeat("nominal", false)
	}
	w := byID[e.assignedWorker(id)]
	a := w.pollUntil()
	ft := a.Lease.Lease.FencingToken
	e.must(w.post("/v1/worker/jobs/"+id+"/accept", protocol.LeaseAck{FencingToken: ft}), 200)
	off := func(n int64) *int64 { return &n }
	e.must(w.post("/v1/worker/jobs/"+id+"/events", protocol.JobEventBatch{FencingToken: ft, Delta: "héllo ", Tokens: 1, Offset: off(0)}), 200)
	// Response lost; the worker resends the same batch: acknowledged, not re-applied.
	e.must(w.post("/v1/worker/jobs/"+id+"/events", protocol.JobEventBatch{FencingToken: ft, Delta: "héllo ", Tokens: 1, Offset: off(0)}), 200)
	// A batch with a gap is refused rather than corrupting the output.
	if r := w.post("/v1/worker/jobs/"+id+"/events", protocol.JobEventBatch{FencingToken: ft, Delta: "x", Tokens: 1, Offset: off(99)}); r.code() != "offset_mismatch" {
		t.Fatalf("gap accepted: %s", r.Body)
	}
	e.must(w.post("/v1/worker/jobs/"+id+"/events", protocol.JobEventBatch{FencingToken: ft, Delta: "world", Tokens: 1, Offset: off(int64(len("héllo ")))}), 200)
	e.must(w.post("/v1/worker/jobs/"+id+"/complete", protocol.JobCompletion{FencingToken: ft, FinishReason: "stop", PromptTokens: 5, CompletionTokens: 2}), 200)
	j := e.waitStatus(alice, id, "COMPLETED")
	if j["output"] != "héllo world" {
		t.Fatalf("output %q", j["output"])
	}
	if j["attempts"].(float64) != 5 {
		t.Fatalf("attempts %v", j["attempts"])
	}
}

// A contributor sees what each of their devices earned, by day and model,
// and the totals match the ledger. Nobody sees another owner's earnings.
func TestEarningsBreakdown(t *testing.T) {
	e := setup(t)
	owner, ownerID := e.user("compute_contribution")
	alice, _ := e.user("shared_inference")
	stranger, _ := e.user()
	w := e.worker(owner, "nominal")
	var total int64
	for i := 0; i < 2; i++ {
		id := e.must(e.call("POST", "/v1/inference/jobs", alice, submitBody(fmt.Sprintf("earn-%d", i), "hi")), 202)["id"].(string)
		w.run(w.pollUntil(), []string{"hello", " world"}, 3, 2)
		done := e.waitStatus(alice, id, "COMPLETED")
		total += int64(done["credits_charged"].(float64)) * 7000 / 10000
	}
	got := e.must(e.call("GET", "/v1/credits/earnings?days=7", owner, nil), 200)
	if int64(got["credits"].(float64)) != total || got["jobs"].(float64) != 2 || total <= 0 {
		t.Fatalf("earnings %v, want %d credits over 2 jobs", got, total)
	}
	var ledger int64
	e.db.QueryRow(context.Background(), `SELECT COALESCE(sum(l.amount),0) FROM credit_ledger l JOIN credit_accounts a ON a.id=l.account_id
		WHERE l.kind='earn' AND a.owner_user_id=$1::uuid`, ownerID).Scan(&ledger)
	if ledger != total {
		t.Fatalf("ledger earn %d != earnings view %d", ledger, total)
	}
	byWorker := got["by_worker"].([]any)
	if len(byWorker) != 1 || byWorker[0].(map[string]any)["key"] != w.id || byWorker[0].(map[string]any)["jobs"].(float64) != 2 {
		t.Fatalf("by_worker %v", byWorker)
	}
	if len(got["by_day"].([]any)) != 1 || len(got["by_model"].([]any)) != 1 {
		t.Fatalf("by_day/by_model %v %v", got["by_day"], got["by_model"])
	}
	if s := e.must(e.call("GET", "/v1/credits/earnings", stranger, nil), 200); s["jobs"].(float64) != 0 {
		t.Fatal("another user's earnings leaked")
	}
	if r := e.call("GET", "/v1/credits/earnings?days=0", owner, nil); r.Status != 400 {
		t.Fatalf("days=0 gave %d", r.Status)
	}
}
