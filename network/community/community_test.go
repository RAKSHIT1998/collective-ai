package community

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/collective-ai/collective/network/protocol"
)

func seedKey() ed25519.PrivateKey {
	seed := make([]byte, 32)
	for i := range seed {
		seed[i] = byte(i + 1)
	}
	return ed25519.NewKeyFromSeed(seed)
}

// The same vector is asserted by apps/mobile/__tests__/community.test.ts, so
// the app and relays agree byte for byte (multi-byte UTF-8, quotes, newlines).
func TestCrossLanguageVector(t *testing.T) {
	e := Sign(seedKey(), Event{CreatedAt: 1765000000, Kind: KindPost, Channel: "general", Content: "héllo 👋 <b>&\"x\"\nline2"})
	if e.PubKey != "ebVWLo_mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ" ||
		e.ID != "50ad1a47d36857aae163486b058e0cdbeae3258fef8955d00042c52d540ff86c" ||
		e.Sig != "m3rCCFVKGWvBzh6_tDIuGDvmFGhNmNleTUPxr7-H-sdW-EJ9rJtqCw3XTrEdgkFAAg6HNJnW5pLYkA320Kl3DA" {
		t.Fatalf("vector changed: %+v", e)
	}
	if err := Validate(e, time.Unix(1765000000, 0)); err != nil {
		t.Fatal(err)
	}
}

func TestTamperingIsDetected(t *testing.T) {
	now := time.Now()
	k := seedKey()
	e := Sign(k, Event{CreatedAt: now.Unix(), Kind: KindPost, Channel: "general", Content: "hello"})
	for name, mut := range map[string]func(*Event){
		"content": func(e *Event) { e.Content = "hell0" },
		"channel": func(e *Event) { e.Channel = "help" },
		"time":    func(e *Event) { e.CreatedAt++ },
		"author": func(e *Event) {
			_, o, _ := ed25519.GenerateKey(rand.Reader)
			e.PubKey = protocol.B64(o.Public().(ed25519.PublicKey))
		},
		"signature": func(e *Event) { e.Sig = e.Sig[:10] + "A" + e.Sig[11:] },
		"re-hashed": func(e *Event) { e.Content = "forged"; e.ID = ComputeID(*e) }, // id fixed up, signature no longer matches
	} {
		x := e
		mut(&x)
		if Validate(x, now) == nil {
			t.Errorf("%s: tampered event accepted", name)
		}
	}
	future := Sign(k, Event{CreatedAt: now.Add(time.Hour).Unix(), Kind: KindPost, Channel: "general", Content: "hi"})
	if Validate(future, now) == nil {
		t.Error("event from the future accepted")
	}
}

func TestKindRules(t *testing.T) {
	now := time.Now()
	k := seedKey()
	_, other, _ := ed25519.GenerateKey(rand.Reader)
	otherPub := protocol.B64(other.Public().(ed25519.PublicKey))
	x := protocol.B64(make([]byte, 32))
	prof, _ := json.Marshal(Profile{Name: "Ada", X25519: x})
	dm := `{"v":1,"nonce":"bm9uY2U","ciphertext":"Y2lwaGVy"}`
	id := strings.Repeat("ab", 32)
	cases := []struct {
		name string
		e    Event
		ok   bool
	}{
		{"profile", Event{Kind: KindProfile, Content: string(prof)}, true},
		{"profile without x25519", Event{Kind: KindProfile, Content: `{"name":"Ada"}`}, false},
		{"profile empty name", Event{Kind: KindProfile, Content: `{"name":"  ","x25519":"` + x + `"}`}, false},
		{"post", Event{Kind: KindPost, Channel: "show-and-tell", Content: "hi"}, true},
		{"reply", Event{Kind: KindPost, Channel: "general", ReplyTo: id, Content: "re"}, true},
		{"post bad channel", Event{Kind: KindPost, Channel: "General!", Content: "hi"}, false},
		{"post blank", Event{Kind: KindPost, Channel: "general", Content: "   "}, false},
		{"post too long", Event{Kind: KindPost, Channel: "general", Content: strings.Repeat("a", MaxPostChars+1)}, false},
		{"dm", Event{Kind: KindDM, Recipient: otherPub, Content: dm}, true},
		{"dm plaintext", Event{Kind: KindDM, Recipient: otherPub, Content: "hello"}, false},
		{"dm in channel", Event{Kind: KindDM, Recipient: otherPub, Channel: "general", Content: dm}, false},
		{"delete", Event{Kind: KindDelete, Content: id}, true},
		{"delete garbage", Event{Kind: KindDelete, Content: "x"}, false},
		{"unknown", Event{Kind: "like", Content: "x"}, false},
	}
	for _, c := range cases {
		c.e.CreatedAt = now.Unix()
		err := Validate(Sign(k, c.e), now)
		if (err == nil) != c.ok {
			t.Errorf("%s: ok=%v err=%v", c.name, c.ok, err)
		}
	}
	self := Sign(k, Event{Kind: KindDM, CreatedAt: now.Unix(), Recipient: protocol.B64(k.Public().(ed25519.PublicKey)), Content: dm})
	if Validate(self, now) == nil {
		t.Error("dm to self accepted")
	}
}

func TestBindingAndPurge(t *testing.T) {
	k := seedKey()
	pub := protocol.B64(k.Public().(ed25519.PublicKey))
	proof := protocol.B64(ed25519.Sign(k, []byte(BindPrefix+"user-1")))
	if !VerifyBinding(pub, "user-1", proof) || VerifyBinding(pub, "user-2", proof) {
		t.Fatal("binding proof not tied to the user")
	}
	_, net, _ := ed25519.GenerateKey(rand.Reader)
	sp, _ := SignPurge(net, Purge{EventID: strings.Repeat("cd", 32), Reason: "spam", IssuedAt: 1})
	if _, err := VerifyPurge(net.Public().(ed25519.PublicKey), sp); err != nil {
		t.Fatal(err)
	}
	if _, err := VerifyPurge(k.Public().(ed25519.PublicKey), sp); err == nil {
		t.Fatal("purge accepted under a key that is not the network key")
	}
}

func TestPostImages(t *testing.T) {
	now := time.Now()
	h := strings.Repeat("ab", 32)
	ok := Sign(seedKey(), Event{CreatedAt: now.Unix(), Kind: KindPost, Channel: "general", Content: "look {{image:" + h + "}}"})
	if err := Validate(ok, now); err != nil {
		t.Fatal(err)
	}
	if refs := ImageRefs(ok.Content); len(refs) != 1 || refs[0] != h {
		t.Fatalf("refs %v", refs)
	}
	only := Sign(seedKey(), Event{CreatedAt: now.Unix(), Kind: KindPost, Channel: "general", Content: "{{image:" + h + "}}"})
	if err := Validate(only, now); err != nil {
		t.Fatal("image-only post refused:", err)
	}
	for name, content := range map[string]string{
		"too many":  strings.Repeat("{{image:"+h+"}}", MaxImages+1),
		"malformed": "{{image:XYZ}}",
	} {
		if Validate(Sign(seedKey(), Event{CreatedAt: now.Unix(), Kind: KindPost, Channel: "general", Content: content}), now) == nil {
			t.Errorf("%s accepted", name)
		}
	}
}

func TestSocialKinds(t *testing.T) {
	now := time.Now()
	k := seedKey()
	_, other, _ := ed25519.GenerateKey(rand.Reader)
	otherPub := protocol.B64(other.Public().(ed25519.PublicKey))
	id := strings.Repeat("ab", 32)
	img := "{{image:" + strings.Repeat("cd", 32) + "}}"
	gid := "g" + strings.Repeat("0f", 15)
	env := `{"v":1,"epoch":0,"nonce":"bm9uY2U","ciphertext":"Y2lwaGVy"}`
	dev := "0123456789abcdef"
	key32 := protocol.B64(make([]byte, 32))
	prekey := func(exp int64) string {
		return `{"v":1,"x25519":"` + key32 + `","expires":` + strconv.FormatInt(exp, 10) + `}`
	}
	dm2 := func(d string) string {
		return `{"v":2,"eph":"` + key32 + `","nonce":"bm9uY2U","ciphertext":"Y2lwaGVy","keys":[{"d":"` + d + `","p":"` + key32 + `","n":"bm9uY2U","w":"d3JhcA"}]}`
	}
	cases := []struct {
		name string
		e    Event
		ok   bool
	}{
		{"timeline post", Event{Kind: KindPost, Content: "hello #world"}, true},
		{"follow", Event{Kind: KindFollow, Content: `["` + otherPub + `"]`}, true},
		{"follow none", Event{Kind: KindFollow, Content: `[]`}, true},
		{"follow garbage", Event{Kind: KindFollow, Content: `["nope"]`}, false},
		{"like", Event{Kind: KindReaction, ReplyTo: id, Content: "❤️"}, true},
		{"like text", Event{Kind: KindReaction, ReplyTo: id, Content: "nice post"}, false},
		{"like no target", Event{Kind: KindReaction, Content: "❤️"}, false},
		{"repost", Event{Kind: KindRepost, ReplyTo: id}, true},
		{"quote", Event{Kind: KindRepost, ReplyTo: id, Content: "so true"}, true},
		{"story photo", Event{Kind: KindStory, Content: img}, true},
		{"story text", Event{Kind: KindStory, Content: "good morning"}, true},
		{"story two photos", Event{Kind: KindStory, Content: img + img}, false},
		{"story empty", Event{Kind: KindStory, Content: " "}, false},
		{"group msg", Event{Kind: KindGroupMsg, Channel: gid, Content: env}, true},
		{"group msg plaintext", Event{Kind: KindGroupMsg, Channel: gid, Content: "hi"}, false},
		{"prekey", Event{Kind: KindPrekey, Channel: dev, Content: prekey(now.Unix() + 86400)}, true},
		{"prekey bad device", Event{Kind: KindPrekey, Channel: "phone", Content: prekey(now.Unix() + 86400)}, false},
		{"prekey already expired", Event{Kind: KindPrekey, Channel: dev, Content: prekey(now.Unix() - 1)}, false},
		{"prekey too long-lived", Event{Kind: KindPrekey, Channel: dev, Content: prekey(now.Unix() + 31*86400)}, false},
		{"dm v2", Event{Kind: KindDM, Recipient: otherPub, Content: dm2(dev)}, true},
		{"dm v2 bad device", Event{Kind: KindDM, Recipient: otherPub, Content: dm2("x")}, false},
		{"dm v2 no keys", Event{Kind: KindDM, Recipient: otherPub, Content: `{"v":2,"eph":"` + key32 + `","nonce":"bm9uY2U","ciphertext":"Y2lwaGVy","keys":[]}`}, false},
		{"dm v3", Event{Kind: KindDM, Recipient: otherPub, Content: `{"v":3,"nonce":"bm9uY2U","ciphertext":"Y2lwaGVy"}`}, false},
		{"group msg bad id", Event{Kind: KindGroupMsg, Channel: "general", Content: env}, false},
		{"discover", Event{Kind: KindProfile, Content: `{"name":"Ada","x25519":"` + protocol.B64(make([]byte, 32)) + `","discover":{"intent":"friends","interests":["hiking"],"area":"Lisbon"}}`}, true},
		{"profile interests bot wallet", Event{Kind: KindProfile, Content: `{"name":"World News","x25519":"` + protocol.B64(make([]byte, 32)) + `","interests":["news","tech"],"bot":true,"wallet":"11111111111111111111111111111111"}`}, true},
		{"profile bad wallet", Event{Kind: KindProfile, Content: `{"name":"Ada","x25519":"` + protocol.B64(make([]byte, 32)) + `","wallet":"0xdeadbeef"}`}, false},
		{"listing", Event{Kind: KindListing, Channel: "electronics", Content: `{"title":"Used phone","price":"120.50","currency":"USD","images":["` + id + `"],"area":"Pune","pay":"4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T"}`}, true},
		{"listing free", Event{Kind: KindListing, Channel: "other", Content: `{"title":"Free chair","price":"0","currency":"EUR"}`}, true},
		{"listing bad category", Event{Kind: KindListing, Channel: "weapons", Content: `{"title":"x","price":"1","currency":"USD"}`}, false},
		{"listing bad price", Event{Kind: KindListing, Channel: "books", Content: `{"title":"x","price":"-1","currency":"USD"}`}, false},
		{"listing no title", Event{Kind: KindListing, Channel: "books", Content: `{"title":" ","price":"1","currency":"USD"}`}, false},
		{"profile base wallet", Event{Kind: KindProfile, Content: `{"name":"Ada","x25519":"` + protocol.B64(make([]byte, 32)) + `","wallet_base":"0x2e39d5a07b96412649b75b5af10a0abe884a5131"}`}, true},
		{"profile bad base wallet", Event{Kind: KindProfile, Content: `{"name":"Ada","x25519":"` + protocol.B64(make([]byte, 32)) + `","wallet_base":"0x2e39"}`}, false},
		{"profile zero base wallet", Event{Kind: KindProfile, Content: `{"name":"Ada","x25519":"` + protocol.B64(make([]byte, 32)) + `","wallet_base":"0x0000000000000000000000000000000000000000"}`}, false},
		{"listing pay base", Event{Kind: KindListing, Channel: "books", Content: `{"title":"x","price":"25","currency":"USDC","pay_base":"0x2e39d5a07b96412649b75b5af10a0abe884a5131"}`}, true},
		{"listing bad pay base", Event{Kind: KindListing, Channel: "books", Content: `{"title":"x","price":"25","currency":"USDC","pay_base":"4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T"}`}, false},
		{"listing bad pay", Event{Kind: KindListing, Channel: "books", Content: `{"title":"x","price":"1","currency":"SOL","pay":"OOOO"}`}, false},
		{"account", Event{Kind: KindAccount, Channel: "nova_42", Content: acct(1<<16, "hkdf-sha256")}, true},
		{"account reserved name", Event{Kind: KindAccount, Channel: "admin", Content: acct(1<<16, "hkdf-sha256")}, false},
		{"account bad name", Event{Kind: KindAccount, Channel: "Nova!", Content: acct(1<<16, "hkdf-sha256")}, false},
		{"account cheap scrypt", Event{Kind: KindAccount, Channel: "nova", Content: acct(1<<12, "hkdf-sha256")}, false},
		{"account no recovery", Event{Kind: KindAccount, Channel: "nova", Content: acct(1<<16, "")}, false},
		{"discover bad intent", Event{Kind: KindProfile, Content: `{"name":"Ada","x25519":"` + protocol.B64(make([]byte, 32)) + `","discover":{"intent":"spam"}}`}, false},
	}
	for _, c := range cases {
		c.e.CreatedAt = now.Unix()
		if err := Validate(Sign(k, c.e), now); (err == nil) != c.ok {
			t.Errorf("%s: ok=%v err=%v", c.name, c.ok, err)
		}
	}
	old := Sign(k, Event{Kind: KindStory, CreatedAt: now.Add(-25 * time.Hour).Unix(), Content: "yesterday"})
	if Validate(old, now) == nil {
		t.Error("expired story accepted")
	}
	if got := Hashtags("Love #LocalAI and #localai, not a#tag; #café!"); strings.Join(got, ",") != "localai,café" {
		t.Errorf("hashtags %v", got)
	}
}

// Vectors shared with apps/mobile/__tests__/community.test.ts.
func TestPowAndAuthVectors(t *testing.T) {
	id := strings.Repeat("ab", 32)
	if b := PowBits(id, "0"); b != 3 {
		t.Errorf("PowBits(id, 0) = %d", b)
	}
	n := MinePow(id, 12)
	if n != "5861" || PowBits(id, n) < 12 {
		t.Errorf("MinePow = %s (%d bits)", n, PowBits(id, n))
	}
	k := seedKey()
	pub := protocol.B64(k.Public().(ed25519.PublicKey))
	sig := protocol.B64(ed25519.Sign(k, AuthMessage("GET", "/v1/relay/inbox", 1765000000)))
	// Pinned so the app's implementation can be checked against it.
	if pub != "ebVWLo_mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ" || sig != "IkWUpo8-0wZpNakSMvPBvjlJBKBacQpBkU73-RRf9uqDT00P5J94dUHtQGu_v3A63szaM28ID1FPTc9ilPKmCg" {
		t.Errorf("auth vector changed: %s %s", pub, sig)
	}
	now := time.Unix(1765000100, 0)
	if !VerifyAuth(pub, sig, "GET", "/v1/relay/inbox", 1765000000, now, 5*time.Minute) {
		t.Fatal("valid auth refused")
	}
	if VerifyAuth(pub, sig, "GET", "/v1/relay/other", 1765000000, now, 5*time.Minute) || VerifyAuth(pub, sig, "GET", "/v1/relay/inbox", 1765000000, now.Add(time.Hour), 5*time.Minute) {
		t.Fatal("auth for another path or an old timestamp accepted")
	}
}

// acct builds account content with the given scrypt cost and recovery KDF.
func acct(n int, recoveryKDF string) string {
	b := func(l int) string { return protocol.B64(make([]byte, l)) }
	rec := `null`
	if recoveryKDF != "" {
		rec = `{"kdf":"` + recoveryKDF + `","salt":"` + b(16) + `","nonce":"` + b(24) + `","ct":"` + b(80) + `"}`
	}
	return `{"v":1,"password":{"kdf":"scrypt","N":` + strconv.Itoa(n) + `,"r":8,"p":1,"salt":"` + b(16) + `","nonce":"` + b(24) + `","ct":"` + b(80) + `"},"recovery":` + rec + `}`
}
