package p2p

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"testing"
	"time"
)

func key(t *testing.T) ed25519.PrivateKey {
	_, k, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func TestRecordSignatureBindingAndExpiry(t *testing.T) {
	net := key(t)
	pub := net.Public().(ed25519.PublicKey)
	now := time.Now()
	sr, err := SignRecord(net, Record{PeerID: "peerA", URL: "https://a.example", IssuedAt: now, ExpiresAt: now.Add(time.Hour)})
	if err != nil {
		t.Fatal(err)
	}
	if r, err := VerifyRecord(pub, sr, "peerA", now); err != nil || r.URL != "https://a.example" {
		t.Fatalf("valid record refused: %v", err)
	}
	if _, err := VerifyRecord(pub, sr, "peerB", now); err == nil {
		t.Fatal("record accepted from a peer it doesn't name")
	}
	if _, err := VerifyRecord(pub, sr, "peerA", now.Add(2*time.Hour)); err == nil {
		t.Fatal("expired record accepted")
	}
	other := key(t)
	if _, err := VerifyRecord(other.Public().(ed25519.PublicKey), sr, "peerA", now); err == nil {
		t.Fatal("record accepted under another network key")
	}
	// Swapping the unsigned copy changes nothing: only the signed payload counts.
	forged := sr
	forged.Record.URL = "https://evil.example"
	if r, _ := VerifyRecord(pub, forged, "peerA", now); r.URL != "https://a.example" {
		t.Fatal("unsigned record fields were trusted")
	}
}

// Three coordinators-to-be and one worker on loopback: the worker knows only
// one bootstrap address, discovers both honest coordinators through the
// DHT, and ignores a rogue node whose record isn't signed by the network key.
func TestDiscoveryAcrossNodes(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	netKey := key(t)
	pub := netKey.Public().(ed25519.PublicKey)
	listen := []string{"/ip4/127.0.0.1/tcp/0"}

	start := func(boot []string, server bool, url string, signer ed25519.PrivateKey) *Node {
		n, err := New(ctx, Config{Identity: key(t), Listen: listen, Bootstrap: boot, Server: server})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = n.Close() })
		if url != "" {
			sr, err := SignRecord(signer, Record{PeerID: n.Host.ID().String(), URL: url, IssuedAt: time.Now(), ExpiresAt: time.Now().Add(time.Hour)})
			if err != nil {
				t.Fatal(err)
			}
			n.SetRecord(sr)
			go n.Advertise(ctx)
		}
		return n
	}
	a := start(nil, true, "http://coord-a.test", netKey)
	b := start(a.Addrs(), true, "http://coord-b.test", netKey)
	_ = start(a.Addrs(), true, "http://rogue.test", key(t)) // not signed by the network key
	worker := start(a.Addrs(), false, "", nil)
	_ = b

	var urls []string
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		recs, err := worker.Discover(ctx, pub)
		if err != nil {
			t.Fatal(err)
		}
		urls = urls[:0]
		for _, r := range recs {
			urls = append(urls, r.Record.URL)
		}
		if len(urls) >= 2 {
			break
		}
		time.Sleep(500 * time.Millisecond)
	}
	if len(urls) != 2 || urls[0] != "http://coord-a.test" || urls[1] != "http://coord-b.test" {
		t.Fatalf("discovered %v, want both honest coordinators and not the rogue one", urls)
	}
}
