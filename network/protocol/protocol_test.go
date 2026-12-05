package protocol

import (
	"crypto/ed25519"
	"errors"
	"testing"
	"time"
)

func key(t *testing.T) (ed25519.PublicKey, ed25519.PrivateKey) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	return pub, priv
}

func TestRequestSignatureRoundTrip(t *testing.T) {
	pub, priv := key(t)
	now := time.Now()
	body := []byte(`{"a":1}`)
	nonce := NewNonce()
	sig := SignRequest(priv, "POST", "/v1/worker/heartbeat", now.Unix(), nonce, body)
	ts := itoa(now.Unix())
	if err := VerifyRequest(pub, "POST", "/v1/worker/heartbeat", ts, nonce, sig, body, now); err != nil {
		t.Fatalf("valid signature rejected: %v", err)
	}
	// Tampered body.
	if err := VerifyRequest(pub, "POST", "/v1/worker/heartbeat", ts, nonce, sig, []byte(`{"a":2}`), now); !errors.Is(err, ErrBadSignature) {
		t.Fatalf("tampered body accepted: %v", err)
	}
	// Different path.
	if err := VerifyRequest(pub, "POST", "/v1/worker/jobs", ts, nonce, sig, body, now); !errors.Is(err, ErrBadSignature) {
		t.Fatalf("path substitution accepted: %v", err)
	}
	// Other key.
	pub2, _ := key(t)
	if err := VerifyRequest(pub2, "POST", "/v1/worker/heartbeat", ts, nonce, sig, body, now); !errors.Is(err, ErrBadSignature) {
		t.Fatalf("wrong key accepted: %v", err)
	}
	// Stale timestamp.
	if err := VerifyRequest(pub, "POST", "/v1/worker/heartbeat", ts, nonce, sig, body, now.Add(2*time.Minute)); !errors.Is(err, ErrClockSkew) {
		t.Fatalf("stale request accepted: %v", err)
	}
}

func TestLeaseVerification(t *testing.T) {
	pub, priv := key(t)
	now := time.Now()
	sl, err := SignLease(priv, Lease{JobID: "j", WorkerID: "w1", FencingToken: 3, IssuedAt: now, ExpiresAt: now.Add(time.Minute)})
	if err != nil {
		t.Fatal(err)
	}
	if l, err := VerifyLease(pub, sl, "w1", now); err != nil || l.FencingToken != 3 {
		t.Fatalf("valid lease rejected: %v", err)
	}
	if _, err := VerifyLease(pub, sl, "w2", now); err == nil {
		t.Fatal("lease accepted by a different worker")
	}
	if _, err := VerifyLease(pub, sl, "w1", now.Add(2*time.Minute)); !errors.Is(err, ErrExpired) {
		t.Fatalf("expired lease accepted: %v", err)
	}
	// Forged payload: change fencing token but keep signature.
	forged, _ := SignLease(priv, Lease{JobID: "j", WorkerID: "w1", FencingToken: 99, IssuedAt: now, ExpiresAt: now.Add(time.Minute)})
	sl.Payload = forged.Payload
	if _, err := VerifyLease(pub, sl, "w1", now); !errors.Is(err, ErrBadSignature) {
		t.Fatalf("forged lease accepted: %v", err)
	}
}

func TestManifestTamperDetected(t *testing.T) {
	pub, priv := key(t)
	sm, err := SignManifest(priv, ModelManifest{Slug: "m", SHA256: "aa", SizeBytes: 10})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := VerifyManifest(pub, sm); err != nil {
		t.Fatal(err)
	}
	other, _ := SignManifest(priv, ModelManifest{Slug: "m", SHA256: "bb", SizeBytes: 10})
	sm.Payload = other.Payload // swap hash, keep old signature
	if _, err := VerifyManifest(pub, sm); !errors.Is(err, ErrBadSignature) {
		t.Fatalf("tampered manifest accepted: %v", err)
	}
}

func itoa(n int64) string {
	b := []byte{}
	if n == 0 {
		return "0"
	}
	for n > 0 {
		b = append([]byte{byte('0' + n%10)}, b...)
		n /= 10
	}
	return string(b)
}
