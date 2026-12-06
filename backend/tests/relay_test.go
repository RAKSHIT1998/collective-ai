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

	"github.com/collective-ai/collective/backend/internal/community"
	"github.com/collective-ai/collective/backend/internal/directory"
	"github.com/collective-ai/collective/backend/internal/httpx"
	cp "github.com/collective-ai/collective/network/community"
	"github.com/collective-ai/collective/network/p2p"
	"github.com/collective-ai/collective/network/protocol"
	"github.com/libp2p/go-libp2p/core/peer"
)

const testPowBits = 8

type relayClient struct {
	t    *testing.T
	base string
}

func (c relayClient) do(method, path string, body []byte, hdr map[string]string) (int, map[string]any) {
	c.t.Helper()
	req, _ := http.NewRequest(method, c.base+path, bytes.NewReader(body))
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		c.t.Fatal(err)
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	var out map[string]any
	_ = json.Unmarshal(raw, &out)
	return res.StatusCode, out
}

func (c relayClient) get(path string) map[string]any {
	c.t.Helper()
	st, out := c.do("GET", path, nil, nil)
	if st != 200 {
		c.t.Fatalf("GET %s: %d %v", path, st, out)
	}
	return out
}

// publish sends an event, mining proof of work when bits > 0.
func (c relayClient) publish(e cp.Event, bits int) int {
	c.t.Helper()
	if bits > 0 {
		e.Pow = cp.MinePow(e.ID, bits)
	}
	b, _ := json.Marshal(e)
	st, out := c.do("POST", "/v1/relay/events", b, map[string]string{"Content-Type": "application/json"})
	if st >= 300 && st != 403 {
		c.t.Logf("publish %s: %d %v", e.Kind, st, out)
	}
	return st
}

func signedHeaders(k ed25519.PrivateKey, method, path string) map[string]string {
	ts := time.Now().Unix()
	return map[string]string{
		"X-Collective-Pubkey": protocol.B64(k.Public().(ed25519.PublicKey)),
		"X-Collective-Ts":     strconv.FormatInt(ts, 10),
		"X-Collective-Sig":    protocol.B64(ed25519.Sign(k, cp.AuthMessage(method, path, ts))),
	}
}

func newKey() (ed25519.PrivateKey, string) {
	_, k, _ := ed25519.GenerateKey(rand.Reader)
	return k, protocol.B64(k.Public().(ed25519.PublicKey))
}

func ids(v any) []string {
	var out []string
	for _, x := range v.([]any) {
		out = append(out, x.(map[string]any)["id"].(string))
	}
	return out
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// An independent relay (no network key, no accounts, no Redis) federates
// with a coordinator's relay that chose it as a peer. Phones publish to it
// with proof of work, read their DMs with key signatures, and every social
// kind works through the open API.
func TestIndependentRelayFederatesAndServesSocialAPI(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// The independent relay's node first, so the coordinator can list it.
	id, err := directory.LoadOrCreateKey(t.TempDir() + "/relay.key")
	if err != nil {
		t.Fatal(err)
	}
	node, err := p2p.New(ctx, p2p.Config{Identity: id, Listen: []string{"/ip4/127.0.0.1/tcp/0"}, Server: true})
	if err != nil {
		t.Fatal(err)
	}
	defer node.Close()
	_, netKey, _ := ed25519.GenerateKey(rand.Reader)
	coord := startRelay(t, ctx, "relay_coord", netKey, nil, peer.AddrInfo{ID: node.Host.ID(), Addrs: node.Host.Addrs()})

	indep := &community.Service{DB: openSchema(t, ctx, "relay_indep")} // no NetKey, no NetPub
	coordInfo := peer.AddrInfo{ID: coord.dir.Node.Host.ID(), Addrs: coord.dir.Node.Host.Addrs()}
	mesh, err := community.StartMesh(ctx, indep, community.MeshConfig{Host: node.Host, Peers: []peer.AddrInfo{coordInfo}, SyncEvery: 500 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	indep.Mesh = mesh
	mux := http.NewServeMux()
	loc, err := community.ParseLocation("18.52,73.86,Pune")
	if err != nil {
		t.Fatal(err)
	}
	(&community.RelayAPI{Svc: indep, Name: "test relay", PowBits: testPowBits, Peers: mesh.Peers, Location: loc}).Mount(mux)
	srv := httptest.NewServer(httpx.RelayCORS(mux))
	defer srv.Close()
	c := relayClient{t, srv.URL}

	// Web clients on any origin may use the relay API (no cookies involved).
	pre, _ := http.NewRequest("OPTIONS", srv.URL+"/v1/relay/inbox", nil)
	pre.Header.Set("Origin", "https://some-web-client.example")
	pre.Header.Set("Access-Control-Request-Headers", "x-collective-sig")
	if res, err := http.DefaultClient.Do(pre); err != nil || res.StatusCode != 204 || res.Header.Get("Access-Control-Allow-Origin") != "*" ||
		!strings.Contains(res.Header.Get("Access-Control-Allow-Headers"), "X-Collective-Sig") {
		t.Fatalf("CORS preflight: %v %v", err, res)
	}

	info := c.get("/v1/relay/info")
	if info["pow_bits"].(float64) != testPowBits || info["follows_network_moderation"] != false {
		t.Fatalf("info %v", info)
	}

	alice, alicePub := newKey()
	bob, bobPub := newKey()
	carol, _ := newKey()
	x := protocol.B64(make([]byte, 32))
	now := time.Now().Unix()

	// Proof of work gates anonymous publishing.
	hello := cp.Sign(alice, cp.Event{Kind: cp.KindPost, CreatedAt: now, Content: "hello from an independent relay #Decentralised #p2p"})
	if st := c.publish(hello, 0); st != 403 {
		t.Fatalf("event without proof of work: %d", st)
	}
	if st := c.publish(hello, testPowBits); st != 201 {
		t.Fatalf("event with proof of work: %d", st)
	}
	if st := c.publish(hello, testPowBits); st != 200 {
		t.Fatalf("resend: %d", st)
	}
	eventually(t, "the coordinator relay to receive the independent relay's post", func() bool { return coord.has(t, hello.ID) })

	// And the other way: a member posting on the coordinator reaches the relay.
	ck, ckPub := newKey()
	if err := coord.svc.BindKey(ctx, coord.user, ckPub, protocol.B64(ed25519.Sign(ck, []byte(cp.BindPrefix+coord.user)))); err != nil {
		t.Fatal(err)
	}
	fromCoord := cp.Sign(ck, cp.Event{Kind: cp.KindPost, Channel: "general", CreatedAt: now, Content: "from a coordinator member"})
	if ok, err := coord.svc.Submit(ctx, coord.user, fromCoord); err != nil || !ok {
		t.Fatal(err)
	}
	eventually(t, "the independent relay to receive the coordinator's post", func() bool {
		evs, _ := indep.EventsByID(ctx, []string{fromCoord.ID})
		return len(evs) == 1
	})

	// Profiles with a discovery card, follows, the home feed.
	for _, p := range []struct {
		k    ed25519.PrivateKey
		body string
	}{
		{alice, fmt.Sprintf(`{"name":"Alice","x25519":%q,"discover":{"intent":"dating","bio":"hiking and tea","interests":["hiking","tea"],"area":"Berlin"}}`, x)},
		{bob, fmt.Sprintf(`{"name":"Bob","x25519":%q,"discover":{"intent":"friends","bio":"board games"}}`, x)},
		{carol, fmt.Sprintf(`{"name":"Carol","x25519":%q}`, x)},
	} {
		if st := c.publish(cp.Sign(p.k, cp.Event{Kind: cp.KindProfile, CreatedAt: now, Content: p.body}), testPowBits); st != 201 {
			t.Fatalf("profile: %d", st)
		}
	}
	follow, _ := json.Marshal([]string{alicePub})
	if st := c.publish(cp.Sign(bob, cp.Event{Kind: cp.KindFollow, CreatedAt: now, Content: string(follow)}), testPowBits); st != 201 {
		t.Fatalf("follow: %d", st)
	}
	fi := c.get("/v1/relay/follows/" + bobPub)
	if f := fi["following"].([]any); len(f) != 1 || f[0] != alicePub {
		t.Fatalf("bob follows %v", fi)
	}
	if n := c.get("/v1/relay/follows/" + alicePub)["followers"].(float64); n != 1 {
		t.Fatalf("alice followers %v", n)
	}
	// A newer follow list replaces the old one.
	follow2, _ := json.Marshal([]string{})
	c.publish(cp.Sign(bob, cp.Event{Kind: cp.KindFollow, CreatedAt: now + 1, Content: string(follow2)}), testPowBits)
	if n := c.get("/v1/relay/follows/" + alicePub)["followers"].(float64); n != 0 {
		t.Fatalf("unfollow not applied: %v", n)
	}
	if feed := ids(c.get("/v1/relay/feed?authors=" + alicePub)["data"]); !contains(feed, hello.ID) {
		t.Fatalf("feed %v", feed)
	}

	// Reactions, reposts, replies and their counts.
	like := cp.Sign(bob, cp.Event{Kind: cp.KindReaction, ReplyTo: hello.ID, CreatedAt: now, Content: "❤️"})
	c.publish(like, testPowBits)
	c.publish(cp.Sign(carol, cp.Event{Kind: cp.KindReaction, ReplyTo: hello.ID, CreatedAt: now, Content: "❤️"}), testPowBits)
	c.publish(cp.Sign(carol, cp.Event{Kind: cp.KindRepost, ReplyTo: hello.ID, CreatedAt: now, Content: "worth reading"}), testPowBits)
	c.publish(cp.Sign(bob, cp.Event{Kind: cp.KindPost, ReplyTo: hello.ID, CreatedAt: now, Content: "nice!"}), testPowBits)
	st := c.get("/v1/relay/stats?ids=" + hello.ID + "&viewer=" + bobPub)["data"].(map[string]any)[hello.ID].(map[string]any)
	if st["reactions"].(map[string]any)["❤️"].(float64) != 2 || st["reposts"].(float64) != 1 || st["replies"].(float64) != 1 || st["my_reaction"] != like.ID {
		t.Fatalf("stats %v", st)
	}
	// Undoing a like is deleting the reaction event.
	c.publish(cp.Sign(bob, cp.Event{Kind: cp.KindDelete, CreatedAt: now + 2, Content: like.ID}), testPowBits)
	st = c.get("/v1/relay/stats?ids=" + hello.ID + "&viewer=" + bobPub)["data"].(map[string]any)[hello.ID].(map[string]any)
	if st["reactions"].(map[string]any)["❤️"].(float64) != 1 || st["my_reaction"] != nil {
		t.Fatalf("stats after unlike %v", st)
	}
	// Someone else can't delete Alice's post.
	if code := c.publish(cp.Sign(carol, cp.Event{Kind: cp.KindDelete, CreatedAt: now, Content: hello.ID}), testPowBits); code != 403 {
		t.Fatalf("deleting someone else's post: %d", code)
	}

	// Hashtags.
	if tagged := ids(c.get("/v1/relay/tags/decentralised")["data"]); !contains(tagged, hello.ID) {
		t.Fatalf("tagged %v", tagged)
	}
	if tags := c.get("/v1/relay/tags")["data"].([]any); len(tags) != 2 {
		t.Fatalf("trending %v", tags)
	}

	// Stories: live ones are listed, expired ones are refused.
	story := cp.Sign(alice, cp.Event{Kind: cp.KindStory, CreatedAt: now, Content: "sunset at the lake"})
	c.publish(story, testPowBits)
	if s := ids(c.get("/v1/relay/stories?authors=" + alicePub)["data"]); len(s) != 1 || s[0] != story.ID {
		t.Fatalf("stories %v", s)
	}
	old := cp.Sign(alice, cp.Event{Kind: cp.KindStory, CreatedAt: now - 25*3600, Content: "yesterday"})
	if code := c.publish(old, testPowBits); code != 400 {
		t.Fatalf("expired story: %d", code)
	}

	// Encrypted group messages are public ciphertext, fetched by group id.
	group := "g" + fmt.Sprintf("%030x", 12345)
	gm := cp.Sign(alice, cp.Event{Kind: cp.KindGroupMsg, Channel: group, CreatedAt: now, Content: `{"v":1,"epoch":0,"nonce":"bm9uY2U","ciphertext":"Y2lwaGVy"}`})
	c.publish(gm, testPowBits)
	g := c.get("/v1/relay/groups/" + group)
	if got := ids(g["data"]); len(got) != 1 || got[0] != gm.ID || g["cursor"].(float64) == 0 {
		t.Fatalf("group %v", g)
	}
	if again := c.get(fmt.Sprintf("/v1/relay/groups/%s?after=%v", group, g["cursor"])); len(again["data"].([]any)) != 0 {
		t.Fatal("group cursor doesn't advance")
	}

	// Discover lists only opt-in cards, filtered by intent.
	if d := c.get("/v1/relay/discover")["data"].([]any); len(d) != 2 {
		t.Fatalf("discover %d", len(d))
	}
	if d := ids(c.get("/v1/relay/discover?intent=dating")["data"]); len(d) != 1 {
		t.Fatalf("discover dating %v", d)
	}

	// DMs: listed only for a request signed by one of the two keys.
	dm := cp.Sign(alice, cp.Event{Kind: cp.KindDM, Recipient: bobPub, CreatedAt: now, Content: `{"v":1,"nonce":"bm9uY2U","ciphertext":"c2VhbGVk"}`})
	c.publish(dm, testPowBits)
	if code, _ := c.do("GET", "/v1/relay/inbox", nil, nil); code != 401 {
		t.Fatalf("unsigned inbox: %d", code)
	}
	code, in := c.do("GET", "/v1/relay/inbox", nil, signedHeaders(bob, "GET", "/v1/relay/inbox"))
	if code != 200 || len(in["data"].([]any)) != 1 {
		t.Fatalf("bob's inbox: %d %v", code, in)
	}
	_, in = c.do("GET", "/v1/relay/inbox", nil, signedHeaders(carol, "GET", "/v1/relay/inbox"))
	if len(in["data"].([]any)) != 0 {
		t.Fatal("carol sees bob's DMs")
	}
	stale := signedHeaders(bob, "GET", "/v1/relay/inbox")
	stale["X-Collective-Ts"] = strconv.FormatInt(time.Now().Add(-time.Hour).Unix(), 10)
	if code, _ := c.do("GET", "/v1/relay/inbox", nil, stale); code != 401 {
		t.Fatalf("stale signature: %d", code)
	}

	// Market: a listing is published, federates, and is found by category
	// and by text; the seller's deletion removes it everywhere.
	listing := cp.Sign(bob, cp.Event{Kind: cp.KindListing, Channel: "books", CreatedAt: now,
		Content: `{"title":"Signed first edition","description":"Well kept, 1999 print","price":"25","currency":"USD","area":"Pune"}`})
	if st := c.publish(listing, testPowBits); st != 201 {
		t.Fatalf("listing: %d", st)
	}
	bad := cp.Sign(bob, cp.Event{Kind: cp.KindListing, Channel: "weapons", CreatedAt: now, Content: `{"title":"x","price":"1","currency":"USD"}`})
	if st := c.publish(bad, testPowBits); st != 400 {
		t.Fatalf("listing in an unknown category: %d", st)
	}
	for _, q := range []string{"/v1/relay/market", "/v1/relay/market?category=books", "/v1/relay/market?q=FIRST%20edition", "/v1/relay/market?q=1999"} {
		if !contains(ids(c.get(q)["data"]), listing.ID) {
			t.Fatalf("%s doesn't list the listing", q)
		}
	}
	if contains(ids(c.get("/v1/relay/market?category=art")["data"]), listing.ID) || contains(ids(c.get("/v1/relay/market?q=50%25")["data"]), listing.ID) {
		t.Fatal("listing matched the wrong category or search")
	}
	if code, _ := c.do("GET", "/v1/relay/market?category=nope", nil, nil); code != 400 {
		t.Fatalf("unknown category: %d", code)
	}
	eventually(t, "the coordinator relay to receive the listing", func() bool { return coord.has(t, listing.ID) })
	info = c.get("/v1/relay/info")
	act := info["activity"].(map[string]any)
	if act["listings"].(float64) < 1 || act["active_people_24h"].(float64) < 2 || info["location"].(map[string]any)["label"] != "Pune" {
		t.Fatalf("info activity/location %v %v", act, info["location"])
	}
	sold := cp.Sign(bob, cp.Event{Kind: cp.KindDelete, CreatedAt: now + 1, Content: listing.ID})
	if st := c.publish(sold, testPowBits); st != 201 {
		t.Fatalf("delete listing: %d", st)
	}
	if contains(ids(c.get("/v1/relay/market")["data"]), listing.ID) {
		t.Fatal("deleted listing still listed")
	}

	// Accounts: a username is first come, first served on a relay; the
	// holder can replace its account (new password) or move to another
	// name, which frees the old one; accounts federate.
	acc := func(k ed25519.PrivateKey, handle string, at int64) cp.Event {
		b := func(l int) string { return protocol.B64(make([]byte, l)) }
		return cp.Sign(k, cp.Event{Kind: cp.KindAccount, Channel: handle, CreatedAt: at, Content: `{"v":1,"password":{"kdf":"scrypt","N":65536,"r":8,"p":1,"salt":"` +
			b(16) + `","nonce":"` + b(24) + `","ct":"` + b(80) + `"},"recovery":{"kdf":"hkdf-sha256","salt":"` + b(16) + `","nonce":"` + b(24) + `","ct":"` + b(64) + `"}}`})
	}
	bobAcc := acc(bob, "bob_builder", now)
	if st := c.publish(bobAcc, testPowBits); st != 201 {
		t.Fatalf("account: %d", st)
	}
	stolen := acc(carol, "bob_builder", now)
	stolen.Pow = cp.MinePow(stolen.ID, testPowBits)
	stolenJSON, _ := json.Marshal(stolen)
	if code, out := c.do("POST", "/v1/relay/events", stolenJSON, nil); code != 409 || out["error"].(map[string]any)["code"] != "handle_taken" {
		t.Fatalf("taken username: %d %v", code, out)
	}
	if st := c.publish(bobAcc, testPowBits); st != 200 && st != 201 { // the same event again (a retry, or sync bringing it back)
		t.Fatalf("account again: %d", st)
	}
	got := c.get("/v1/relay/accounts/bob_builder")["data"].([]any)
	if len(got) != 1 || got[0].(map[string]any)["id"] != bobAcc.ID {
		t.Fatalf("account lookup %v", got)
	}
	if code, _ := c.do("GET", "/v1/relay/accounts/Bob!", nil, nil); code != 400 {
		t.Fatalf("bad username lookup: %d", code)
	}
	newPass := acc(bob, "bob_builder", now+2)
	if st := c.publish(newPass, testPowBits); st != 201 {
		t.Fatalf("password change: %d", st)
	}
	got = c.get("/v1/relay/accounts/bob_builder")["data"].([]any)
	if len(got) != 1 || got[0].(map[string]any)["id"] != newPass.ID {
		t.Fatalf("after password change %v", got)
	}
	if st := c.publish(acc(bob, "bob_builder", now+1), testPowBits); st != 201 { // older, arrives late: kept only as a tombstone
		t.Fatalf("late older account: %d", st)
	}
	if got = c.get("/v1/relay/accounts?pubkey=" + protocol.B64(bob.Public().(ed25519.PublicKey)))["data"].([]any); len(got) != 1 || got[0].(map[string]any)["id"] != newPass.ID {
		t.Fatalf("by key after late older event %v", got)
	}
	eventually(t, "the coordinator relay to receive the account", func() bool { return coord.has(t, newPass.ID) })
	if st := c.publish(acc(bob, "bob_the_second", now+3), testPowBits); st != 201 {
		t.Fatalf("rename: %d", st)
	}
	if len(c.get("/v1/relay/accounts/bob_builder")["data"].([]any)) != 0 {
		t.Fatal("old username still held after rename")
	}
	if st := c.publish(acc(carol, "bob_builder", now+4), testPowBits); st != 201 {
		t.Fatalf("freed username: %d", st)
	}

	// Prekeys: the newest live one per device; expired and deleted ones are left out.
	pk := func(device string, at, exp int64) cp.Event {
		x := make([]byte, 32)
		_, _ = rand.Read(x)
		return cp.Sign(bob, cp.Event{Kind: cp.KindPrekey, Channel: device, CreatedAt: at,
			Content: fmt.Sprintf(`{"v":1,"x25519":"%s","expires":%d}`, protocol.B64(x), exp)})
	}
	oldPhone, phone := pk("00000000000000aa", now-100, now+86400), pk("00000000000000aa", now-50, now+86400)
	laptop, stalePK := pk("00000000000000bb", now-10, now+86400), pk("00000000000000cc", now-3*86400, now-86400)
	for _, e := range []cp.Event{oldPhone, phone, laptop, stalePK} {
		if st := c.publish(e, testPowBits); st != 201 {
			t.Fatalf("prekey: %d", st)
		}
	}
	if got := ids(c.get("/v1/relay/prekeys/" + bobPub)["data"]); len(got) != 2 || got[0] != laptop.ID || got[1] != phone.ID {
		t.Fatalf("prekeys %v", got)
	}
	if st := c.publish(cp.Sign(bob, cp.Event{Kind: cp.KindDelete, CreatedAt: now + 5, Content: laptop.ID}), testPowBits); st != 201 {
		t.Fatalf("remove device: %d", st)
	}
	if got := ids(c.get("/v1/relay/prekeys/" + bobPub)["data"]); len(got) != 1 || got[0] != phone.ID {
		t.Fatalf("prekeys after removing a device %v", got)
	}
	if code, _ := c.do("GET", "/v1/relay/prekeys/nope", nil, nil); code != 400 {
		t.Fatalf("bad prekeys lookup: %d", code)
	}

	// Images: signed, proof of work over the hash, body must match the hash.
	img := []byte("\xff\xd8\xff an image uploaded to an independent relay")
	hash := community.BlobHash(img)
	path := "/v1/relay/blobs/" + hash
	h := signedHeaders(alice, "PUT", path)
	if code, _ := c.do("PUT", path, img, h); code != 403 {
		t.Fatalf("upload without proof of work: %d", code)
	}
	h["X-Collective-Pow"] = cp.MinePow(hash, testPowBits)
	if code, _ := c.do("PUT", path, []byte("other bytes"), h); code != 400 {
		t.Fatalf("upload with mismatched body: %d", code)
	}
	if code, out := c.do("PUT", path, img, h); code != 201 {
		t.Fatalf("upload: %d %v", code, out)
	}
	if got, err := coord.svc.GetBlob(ctx, hash); err != nil || !bytes.Equal(got, img) {
		t.Fatalf("coordinator couldn't fetch the relay's image: %v", err)
	}

	// The independent relay doesn't follow network moderation: a network
	// purge from the coordinator is applied there but ignored here. Its
	// operator removes content with its own local removal, which sync
	// doesn't undo.
	if err := coord.svc.Purge(ctx, cp.Purge{EventID: hello.ID, Reason: "test"}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(1500 * time.Millisecond)
	if evs, _ := indep.EventsByID(ctx, []string{hello.ID}); len(evs) != 1 {
		t.Fatal("independent relay applied a network purge it doesn't follow")
	}
	if err := indep.RemoveLocal(ctx, fromCoord.ID, "", "operator decision"); err != nil {
		t.Fatal(err)
	}
	time.Sleep(1500 * time.Millisecond)
	if evs, _ := indep.EventsByID(ctx, []string{fromCoord.ID}); len(evs) != 0 {
		t.Fatal("locally removed event came back")
	}
	if code := c.publish(fromCoord, testPowBits); code != 200 {
		t.Fatalf("republishing a locally removed event: %d", code)
	}
	if evs, _ := indep.EventsByID(ctx, []string{fromCoord.ID}); len(evs) != 0 {
		t.Fatal("locally removed event accepted again")
	}
}
