// Package directory runs the coordinator's peer-to-peer node: it publishes
// this coordinator's signed record on the Collective DHT and keeps a cached,
// verified list of the other coordinators it discovers. Clients that can't
// run libp2p (the mobile app) read that list over HTTPS and verify each
// record's signature themselves.
package directory

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"log/slog"
	"os"
	"sync"
	"time"

	"github.com/collective-ai/collective/network/p2p"
	"github.com/collective-ai/collective/network/protocol"
)

const recordTTL = time.Hour

type Directory struct {
	Node      *p2p.Node
	key       ed25519.PrivateKey
	publicURL string
	region    string

	mu      sync.Mutex
	self    p2p.SignedRecord
	cached  []p2p.SignedRecord
	fetched time.Time
}

// Start launches the node, publishes this coordinator and advertises it until ctx ends.
func Start(ctx context.Context, signing ed25519.PrivateKey, publicURL, region, keyFile string, listen, bootstrap []string) (*Directory, error) {
	id, err := LoadOrCreateKey(keyFile)
	if err != nil {
		return nil, err
	}
	n, err := p2p.New(ctx, p2p.Config{Identity: id, Listen: listen, Bootstrap: bootstrap, Server: true})
	if err != nil {
		return nil, err
	}
	d := &Directory{Node: n, key: signing, publicURL: publicURL, region: region}
	if err := d.publish(); err != nil {
		_ = n.Close()
		return nil, err
	}
	go n.Advertise(ctx)
	go func() {
		t := time.NewTicker(recordTTL / 2)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				_ = n.Close()
				return
			case <-t.C:
				if err := d.publish(); err != nil {
					slog.Error("p2p: re-signing record", "err", err)
				}
			}
		}
	}()
	slog.Info("p2p node started", "peer_id", n.Host.ID().String(), "addrs", n.Addrs(), "public_url", publicURL)
	return d, nil
}

func (d *Directory) publish() error {
	now := time.Now()
	pub := d.key.Public().(ed25519.PublicKey)
	sr, err := p2p.SignRecord(d.key, p2p.Record{PeerID: d.Node.Host.ID().String(), URL: d.publicURL, Region: d.region,
		KeyID: protocol.KeyID(pub), IssuedAt: now, ExpiresAt: now.Add(recordTTL)})
	if err != nil {
		return err
	}
	d.Node.SetRecord(sr)
	d.mu.Lock()
	d.self = sr
	d.mu.Unlock()
	return nil
}

// Records returns verified coordinator records: this one first, then the
// others found on the DHT (cached for 30 s, or 3 s while no other
// coordinator has been found, so a node that just joined finds peers fast).
func (d *Directory) Records(ctx context.Context) []p2p.SignedRecord {
	d.mu.Lock()
	ttl := 30 * time.Second
	if len(d.cached) <= 1 {
		ttl = 3 * time.Second
	}
	if time.Since(d.fetched) < ttl && d.cached != nil {
		out := d.cached
		d.mu.Unlock()
		return out
	}
	d.mu.Unlock()
	cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	found, err := d.Node.Discover(cctx, d.key.Public().(ed25519.PublicKey))
	if err != nil {
		slog.Warn("p2p discovery failed", "err", err)
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	out := []p2p.SignedRecord{d.self}
	for _, r := range found {
		if r.Record.PeerID != d.self.Record.PeerID {
			out = append(out, r)
		}
	}
	d.cached, d.fetched = out, time.Now()
	return out
}

// LoadOrCreateKey reads a libp2p identity seed from path, creating it on first run.
func LoadOrCreateKey(path string) (ed25519.PrivateKey, error) {
	if b, err := os.ReadFile(path); err == nil {
		seed, err := protocol.FromB64(string(b))
		if err != nil || len(seed) != ed25519.SeedSize {
			return nil, errors.New("p2p key file is corrupt: " + path)
		}
		return ed25519.NewKeyFromSeed(seed), nil
	} else if !os.IsNotExist(err) {
		return nil, err
	}
	_, k, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	if err := os.WriteFile(path, []byte(protocol.B64(k.Seed())), 0o600); err != nil {
		return nil, err
	}
	return k, nil
}
