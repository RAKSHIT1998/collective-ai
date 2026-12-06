package newsbot

import (
	"crypto/ed25519"
	"encoding/json"
	"os"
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
