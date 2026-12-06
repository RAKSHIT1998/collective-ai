package tests

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/collective-ai/collective/backend/internal/community"
	"github.com/collective-ai/collective/backend/internal/db"
	"github.com/collective-ai/collective/backend/internal/directory"
	cp "github.com/collective-ai/collective/network/community"
	"github.com/collective-ai/collective/network/protocol"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/libp2p/go-libp2p/core/peer"
)

type member struct {
	token, id string
	key       ed25519.PrivateKey
	pub       string
}

func (e *env) member(name string) member {
	e.t.Helper()
	tok, id := e.user()
	_, k, _ := ed25519.GenerateKey(rand.Reader)
	m := member{tok, id, k, protocol.B64(k.Public().(ed25519.PublicKey))}
	e.must(e.call("POST", "/v1/community/keys", tok, map[string]string{"pubkey": m.pub, "proof": protocol.B64(ed25519.Sign(k, []byte(cp.BindPrefix+id)))}), 200)
	x := protocol.B64(make([]byte, 32))
	e.must(e.call("POST", "/v1/community/events", tok, m.sign(cp.Event{Kind: cp.KindProfile, Content: fmt.Sprintf(`{"name":%q,"x25519":%q}`, name, x)})), 201)
	return m
}

func (m member) sign(ev cp.Event) cp.Event {
	if ev.CreatedAt == 0 {
		ev.CreatedAt = time.Now().Unix()
	}
	return cp.Sign(m.key, ev)
}

func posts(e *env, tok, ch string) []any {
	return e.must(e.call("GET", "/v1/community/channels/"+ch+"/posts", tok, nil), 200)["data"].([]any)
}

func TestCommunityRelay(t *testing.T) {
	e := setup(t)
	alice, bob, carol := e.member("Alice"), e.member("Bob"), e.member("Carol")

	// Keys are bound to accounts: a bad proof, someone else's key, and posting
	// with a key that isn't yours are all refused.
	if r := e.call("POST", "/v1/community/keys", carol.token, map[string]string{"pubkey": alice.pub,
		"proof": protocol.B64(ed25519.Sign(alice.key, []byte(cp.BindPrefix+carol.id)))}); r.code() != "community_key_taken" {
		t.Fatalf("bound another account's key: %d %s", r.Status, r.Body)
	}
	if r := e.call("POST", "/v1/community/keys", carol.token, map[string]string{"pubkey": alice.pub, "proof": "AAAA"}); r.Status != 400 {
		t.Fatalf("bad proof accepted: %d", r.Status)
	}
	if r := e.call("POST", "/v1/community/events", bob.token, alice.sign(cp.Event{Kind: cp.KindPost, Channel: "general", Content: "impersonation"})); r.Status != 403 {
		t.Fatalf("posted with someone else's key: %d", r.Status)
	}

	// Posts and replies; resending is idempotent; tampering is refused.
	p1 := alice.sign(cp.Event{Kind: cp.KindPost, Channel: "general", Content: "Hello from Alice"})
	e.must(e.call("POST", "/v1/community/events", alice.token, p1), 201)
	if again := e.must(e.call("POST", "/v1/community/events", alice.token, p1), 200); again["stored"] != false {
		t.Fatal("duplicate stored twice")
	}
	reply := bob.sign(cp.Event{Kind: cp.KindPost, Channel: "general", ReplyTo: p1.ID, Content: "Hi Alice"})
	e.must(e.call("POST", "/v1/community/events", bob.token, reply), 201)
	bad := alice.sign(cp.Event{Kind: cp.KindPost, Channel: "general", Content: "original"})
	bad.Content = "edited after signing"
	if r := e.call("POST", "/v1/community/events", alice.token, bad); r.Status != 400 {
		t.Fatalf("tampered event accepted: %d", r.Status)
	}
	if got := posts(e, carol.token, "general"); len(got) != 2 {
		t.Fatalf("want 2 posts, got %d", len(got))
	}
	chs := e.must(e.call("GET", "/v1/community/channels", carol.token, nil), 200)["data"].([]any)
	if chs[0].(map[string]any)["name"] != "general" || chs[0].(map[string]any)["posts_30d"].(float64) != 2 {
		t.Fatalf("channels: %v", chs)
	}
	prof := e.must(e.call("GET", "/v1/community/profiles?q=ali", carol.token, nil), 200)["data"].([]any)
	if len(prof) != 1 || prof[0].(map[string]any)["pubkey"] != alice.pub {
		t.Fatalf("profile search: %v", prof)
	}

	// Direct messages reach sender and recipient only.
	dm := alice.sign(cp.Event{Kind: cp.KindDM, Recipient: bob.pub, Content: `{"v":1,"nonce":"bm9uY2U","ciphertext":"Y2lwaGVy"}`})
	e.must(e.call("POST", "/v1/community/events", alice.token, dm), 201)
	for who, want := range map[*member]int{&alice: 1, &bob: 1, &carol: 0} {
		got := e.must(e.call("GET", "/v1/community/dms", who.token, nil), 200)
		if n := len(got["data"].([]any)); n != want {
			t.Fatalf("dms visible: want %d got %d", want, n)
		}
	}
	cur := e.must(e.call("GET", "/v1/community/dms", bob.token, nil), 200)["cursor"].(float64)
	if n := len(e.must(e.call("GET", fmt.Sprintf("/v1/community/dms?after=%d", int64(cur)), bob.token, nil), 200)["data"].([]any)); n != 0 {
		t.Fatal("cursor did not advance")
	}

	// Only the author can delete; a deleted post disappears and its text is wiped.
	if r := e.call("POST", "/v1/community/events", bob.token, bob.sign(cp.Event{Kind: cp.KindDelete, Content: p1.ID})); r.Status != 403 {
		t.Fatalf("deleted someone else's post: %d", r.Status)
	}
	e.must(e.call("POST", "/v1/community/events", alice.token, alice.sign(cp.Event{Kind: cp.KindDelete, Content: p1.ID})), 201)
	var content string
	e.db.QueryRow(context.Background(), `SELECT content FROM community_events WHERE id=$1`, p1.ID).Scan(&content)
	if len(posts(e, carol.token, "general")) != 1 || content != "" {
		t.Fatal("deleted post still visible or its text kept")
	}

	// Reports reach moderators; removal is network-signed, audited and permanent.
	e.must(e.call("POST", "/v1/community/reports", carol.token, map[string]string{"event_id": reply.ID, "reason": "spam"}), 201)
	if e.call("GET", "/v1/admin/community/reports", carol.token, nil).Status != 403 {
		t.Fatal("non-admin read reports")
	}
	adminTok, adminID := e.user()
	e.db.Exec(context.Background(), `UPDATE users SET role='admin' WHERE id=$1`, adminID)
	reps := e.must(e.call("GET", "/v1/admin/community/reports", adminTok, nil), 200)["data"].([]any)
	if len(reps) != 1 || reps[0].(map[string]any)["event"].(map[string]any)["content"] != "Hi Alice" {
		t.Fatalf("reports: %v", reps)
	}
	e.must(e.call("POST", "/v1/admin/community/events/"+reply.ID+"/remove", adminTok, map[string]string{"reason": "spam"}), 200)
	if len(posts(e, carol.token, "general")) != 0 {
		t.Fatal("removed post still listed")
	}
	if again := e.must(e.call("POST", "/v1/community/events", bob.token, reply), 200); again["stored"] != false {
		t.Fatal("removed post came back")
	}
	var audited int
	e.db.QueryRow(context.Background(), `SELECT count(*) FROM audit_logs WHERE action='community.event_removed' AND target_id=$1`, reply.ID).Scan(&audited)
	if audited != 1 {
		t.Fatal("removal not audited")
	}

	// Deleting an account removes everything its keys published.
	e.must(e.call("DELETE", "/v1/me", alice.token, map[string]string{"confirm": "DELETE MY ACCOUNT"}), 204)
	var left int
	e.db.QueryRow(context.Background(), `SELECT count(*) FROM community_events WHERE pubkey=$1`, alice.pub).Scan(&left)
	if left != 0 {
		t.Fatalf("%d events by a deleted account remain", left)
	}
	if got := e.must(e.call("GET", "/v1/community/dms", bob.token, nil), 200)["data"].([]any); len(got) != 0 {
		t.Fatal("dm from a deleted account still delivered")
	}
}

// relay is one coordinator's community relay with its own database schema
// and libp2p node: two of these share nothing but the network key.
type relay struct {
	svc  *community.Service
	dir  *directory.Directory
	mesh *community.Mesh
	user string
}

// openSchema gives a test relay its own migrated schema in the test database.
func openSchema(t *testing.T, ctx context.Context, schema string) *pgxpool.Pool {
	t.Helper()
	dsn := os.Getenv("TEST_DATABASE_URL")
	admin, err := db.Open(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	_, err = admin.Exec(ctx, fmt.Sprintf(`CREATE SCHEMA IF NOT EXISTS public; CREATE EXTENSION IF NOT EXISTS pgcrypto SCHEMA public;
		CREATE EXTENSION IF NOT EXISTS citext SCHEMA public; DROP SCHEMA IF EXISTS %s CASCADE; CREATE SCHEMA %s;`, schema, schema))
	admin.Close()
	if err != nil {
		t.Fatal(err)
	}
	sep := "?"
	if strings.Contains(dsn, "?") {
		sep = "&"
	}
	pool, err := db.Open(ctx, dsn+sep+"search_path="+schema+",public")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if _, err := db.Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	return pool
}

func startRelay(t *testing.T, ctx context.Context, schema string, netKey ed25519.PrivateKey, bootstrap []string, peers ...peer.AddrInfo) *relay {
	t.Helper()
	pool := openSchema(t, ctx, schema)
	var uid string
	if err := pool.QueryRow(ctx, `INSERT INTO users (email, password_hash) VALUES ($1,'x') RETURNING id`, schema+"@example.test").Scan(&uid); err != nil {
		t.Fatal(err)
	}
	dir, err := directory.Start(ctx, netKey, "http://"+schema+".test", "", filepath.Join(t.TempDir(), "p2p.key"), []string{"/ip4/127.0.0.1/tcp/0"}, bootstrap)
	if err != nil {
		t.Fatal(err)
	}
	svc := &community.Service{DB: pool, NetKey: netKey}
	mesh, err := community.StartMesh(ctx, svc, community.MeshConfig{Host: dir.Node.Host, Dir: dir, Peers: peers, SyncEvery: 500 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	svc.Mesh = mesh
	return &relay{svc: svc, dir: dir, mesh: mesh, user: uid}
}

func (r *relay) has(t *testing.T, id string) bool {
	var n int
	if err := r.svc.DB.QueryRow(context.Background(), `SELECT count(*) FROM community_events WHERE id=$1`, id).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n == 1
}

func eventually(t *testing.T, what string, f func() bool) {
	t.Helper()
	for deadline := time.Now().Add(20 * time.Second); time.Now().Before(deadline); time.Sleep(200 * time.Millisecond) {
		if f() {
			return
		}
	}
	t.Fatalf("timed out waiting for %s", what)
}

// Two coordinators with separate databases exchange community events over
// libp2p: a late joiner catches up by sync, new events spread by gossip,
// removals spread too, and forged events are refused.
func TestCommunityRelaysReplicateOverP2P(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	_, netKey, _ := ed25519.GenerateKey(rand.Reader)
	a := startRelay(t, ctx, "relay_a", netKey, nil)

	_, k, _ := ed25519.GenerateKey(rand.Reader)
	pub := protocol.B64(k.Public().(ed25519.PublicKey))
	if err := a.svc.BindKey(ctx, a.user, pub, protocol.B64(ed25519.Sign(k, []byte(cp.BindPrefix+a.user)))); err != nil {
		t.Fatal(err)
	}
	post := func(text string) cp.Event {
		ev := cp.Sign(k, cp.Event{Kind: cp.KindPost, Channel: "general", CreatedAt: time.Now().Unix(), Content: text})
		if ok, err := a.svc.Submit(ctx, a.user, ev); err != nil || !ok {
			t.Fatalf("submit: %v %v", ok, err)
		}
		return ev
	}
	early := post("posted before relay B existed")

	b := startRelay(t, ctx, "relay_b", netKey, a.dir.Node.Addrs())
	eventually(t, "B to catch up on the early post by sync", func() bool { return b.has(t, early.ID) })
	eventually(t, "the relays to see each other", func() bool { return len(a.mesh.Peers()) == 1 && len(b.mesh.Peers()) == 1 })

	live := post("posted while both relays are up")
	eventually(t, "B to receive the new post", func() bool { return b.has(t, live.ID) })

	// A removal made on B reaches A.
	if err := b.svc.Purge(ctx, cp.Purge{EventID: live.ID, Reason: "test removal"}); err != nil {
		t.Fatal(err)
	}
	eventually(t, "A to apply B's removal", func() bool { return !a.has(t, live.ID) })

	// An image uploaded on A is fetched by B from A on first request, by
	// hash; removing the post removes the image on both relays.
	img := []byte("\xff\xd8\xff fake jpeg bytes for the relay test")
	hash, err := a.svc.PutBlob(ctx, a.user, img)
	if err != nil {
		t.Fatal(err)
	}
	pic := post("a picture {{image:" + hash + "}}")
	eventually(t, "B to receive the picture post", func() bool { return b.has(t, pic.ID) })
	if got, err := b.svc.GetBlob(ctx, hash); err != nil || string(got) != string(img) {
		t.Fatalf("B could not fetch the image from A: %v", err)
	}
	if err := a.svc.Purge(ctx, cp.Purge{EventID: pic.ID, Reason: "test removal"}); err != nil {
		t.Fatal(err)
	}
	eventually(t, "B to drop the removed image", func() bool { _, err := b.svc.GetBlob(ctx, hash); return err != nil })
	if _, err := a.svc.GetBlob(ctx, hash); err == nil {
		t.Fatal("A still serves the removed image")
	}

	// A forged event (valid shape, wrong signature) is never stored.
	forged := cp.Sign(k, cp.Event{Kind: cp.KindPost, Channel: "general", CreatedAt: time.Now().Unix(), Content: "real"})
	forged.Content = "forged"
	if _, rejected, _ := b.svc.ApplyPage(ctx, community.SyncPage{Events: []cp.Event{forged}}, "test"); rejected != 1 || b.has(t, forged.ID) {
		t.Fatal("forged event accepted by a relay")
	}
}

// Images: only members with a linked key can upload; posts reference images
// by hash; deleting the post deletes the image and it can't be re-uploaded.
// Key backups are per account and opaque. Deleting the account removes both.
func TestCommunityImagesAndBackup(t *testing.T) {
	e := setup(t)
	alice := e.member("Alice")
	stranger, _ := e.user()
	img := []byte("\xff\xd8\xff pretend this is a JPEG")
	if r := e.call("POST", "/v1/community/blobs", stranger, map[string]string{"data": protocol.B64(img)}); r.Status != 403 {
		t.Fatalf("upload without a community key: %d", r.Status)
	}
	if r := e.call("POST", "/v1/community/blobs", alice.token, map[string]string{"data": protocol.B64(make([]byte, community.MaxBlobBytes+1))}); r.Status != 413 {
		t.Fatalf("oversized upload: %d", r.Status)
	}
	up := e.must(e.call("POST", "/v1/community/blobs", alice.token, map[string]string{"data": protocol.B64(img)}), 201)
	hash := up["hash"].(string)
	if hash != community.BlobHash(img) {
		t.Fatal("hash is not the SHA-256 of the bytes")
	}
	got := e.must(e.call("GET", "/v1/community/blobs/"+hash, stranger, nil), 200)
	if b, _ := protocol.FromB64(got["data"].(string)); string(b) != string(img) {
		t.Fatal("blob changed")
	}
	pic := alice.sign(cp.Event{Kind: cp.KindPost, Channel: "show-and-tell", Content: "my cat {{image:" + hash + "}}"})
	e.must(e.call("POST", "/v1/community/events", alice.token, pic), 201)
	e.must(e.call("POST", "/v1/community/events", alice.token, alice.sign(cp.Event{Kind: cp.KindDelete, Content: pic.ID})), 201)
	if r := e.call("GET", "/v1/community/blobs/"+hash, stranger, nil); r.Status != 404 {
		t.Fatalf("deleted post's image still served: %d", r.Status)
	}
	if r := e.call("POST", "/v1/community/blobs", alice.token, map[string]string{"data": protocol.B64(img)}); r.Status != 410 {
		t.Fatalf("removed image re-uploaded: %d", r.Status)
	}

	// Backups.
	if r := e.call("GET", "/v1/community/backup", alice.token, nil); r.Status != 404 {
		t.Fatalf("backup before saving: %d", r.Status)
	}
	if r := e.call("PUT", "/v1/community/backup", alice.token, map[string]string{"backup": strings.Repeat("x", community.MaxBackupChars+1)}); r.Status != 400 {
		t.Fatalf("oversized backup: %d", r.Status)
	}
	e.must(e.call("PUT", "/v1/community/backup", alice.token, map[string]string{"backup": `{"v":1,"ciphertext":"opaque"}`}), 204)
	if b := e.must(e.call("GET", "/v1/community/backup", alice.token, nil), 200); b["backup"] != `{"v":1,"ciphertext":"opaque"}` {
		t.Fatalf("backup %v", b)
	}
	if r := e.call("GET", "/v1/community/backup", stranger, nil); r.Status != 404 {
		t.Fatal("another account's backup visible")
	}

	// Account deletion removes uploads (including unreferenced ones, like DM
	// image ciphertext) and the backup.
	dm := []byte("ciphertext of a DM image")
	e.must(e.call("POST", "/v1/community/blobs", alice.token, map[string]string{"data": protocol.B64(dm)}), 201)
	e.must(e.call("DELETE", "/v1/me", alice.token, map[string]string{"confirm": "DELETE MY ACCOUNT"}), 204)
	var blobs, backups int
	e.db.QueryRow(context.Background(), `SELECT count(*) FROM community_blobs`).Scan(&blobs)
	e.db.QueryRow(context.Background(), `SELECT count(*) FROM community_key_backups`).Scan(&backups)
	if blobs != 0 || backups != 0 {
		t.Fatalf("after account deletion: %d blobs, %d backups", blobs, backups)
	}
}
