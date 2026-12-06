package community

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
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
