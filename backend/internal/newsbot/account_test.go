package newsbot

import (
	"crypto/ed25519"
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	cp "github.com/collective-ai/collective/network/community"
)

// The app tests open apps/mobile/__tests__/fixtures/go-account.json with
// its password and recovery code, proving the formats match. Regenerate it
// with WRITE_ACCOUNT_FIXTURE=1 go test ./backend/internal/newsbot.
func TestAccountFixture(t *testing.T) {
	seed, x := make([]byte, 32), make([]byte, 32)
	for i := range seed {
		seed[i], x[i] = byte(i), byte(255-i)
	}
	code, err := NewRecoveryCode()
	if err != nil || len(code) != 32 {
		t.Fatalf("code %q %v", code, err)
	}
	content, err := SealAccount(seed, x, "gobot", "go side password", code, 1<<15)
	if err != nil {
		t.Fatal(err)
	}
	ev := cp.Sign(ed25519.NewKeyFromSeed(seed), cp.Event{Kind: cp.KindAccount, Channel: "gobot", CreatedAt: time.Now().Unix(), Content: content})
	if err := cp.Validate(ev, time.Now()); err != nil {
		t.Fatalf("relays would refuse it: %v", err)
	}
	if os.Getenv("WRITE_ACCOUNT_FIXTURE") == "" {
		return
	}
	b, _ := json.MarshalIndent(map[string]any{"event": ev, "password": "go side password", "recovery_code": code}, "", "  ")
	if err := os.WriteFile("../../../apps/mobile/__tests__/fixtures/go-account.json", b, 0o644); err != nil {
		t.Fatal(err)
	}
}

// With a seed, the bots' keys (and their login) come back the same after the
// key directory is lost.
func TestSeedDerivesTheSameBots(t *testing.T) {
	seed := make([]byte, 32)
	seed[0] = 7
	a := &Runner{Seed: seed, KeyDir: t.TempDir()}
	b := &Runner{Seed: seed, KeyDir: t.TempDir()}
	c := &Runner{Seed: append([]byte{8}, seed[1:]...), KeyDir: t.TempDir()}
	pa, _, ka, err := a.loadKeys("world")
	if err != nil {
		t.Fatal(err)
	}
	pb, _, kb, _ := b.loadKeys("world")
	pc, _, _, _ := c.loadKeys("world")
	po, _, _, _ := a.loadKeys("tech")
	if !pa.Equal(pb) || ka.AccountPassword != kb.AccountPassword || ka.RecoveryCode != kb.RecoveryCode || len(ka.RecoveryCode) != 32 {
		t.Fatal("same seed gave different bots")
	}
	if pa.Equal(pc) || pa.Equal(po) {
		t.Fatal("different seed or bot gave the same key")
	}
}

func TestDefaultBotsAreValidAndLabelled(t *testing.T) {
	ids, handles := map[string]bool{}, map[string]bool{}
	for _, b := range DefaultBots {
		if ids[b.ID] || handles[b.Handle] {
			t.Fatalf("duplicate bot %s / @%s", b.ID, b.Handle)
		}
		ids[b.ID], handles[b.Handle] = true, true
		if !cp.IsHandle(b.Handle) {
			t.Errorf("@%s is not a valid username", b.Handle)
		}
		if !strings.HasPrefix(b.About, "Automated account") {
			t.Errorf("%s: About must say it is automated", b.ID)
		}
		if len(b.Feeds) == 0 || len(b.Interests) > cp.MaxInterests {
			t.Errorf("%s: needs feeds and at most %d interests", b.ID, cp.MaxInterests)
		}
	}
}
