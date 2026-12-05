package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"log/slog"
	"time"

	"github.com/collective-ai/collective/network/p2p"
)

// startDiscovery joins the Collective DHT as a client and keeps the client's
// list of coordinators up to date. Only records signed by the pinned network
// key are used. The p2p identity is a fresh key per run, separate from the
// worker's signing key, so the worker's peer id can't be linked to it.
func startDiscovery(ctx context.Context, bootstrap []string, pinned ed25519.PublicKey, c *Client) (func(), error) {
	_, id, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	n, err := p2p.New(ctx, p2p.Config{Identity: id, Bootstrap: bootstrap})
	if err != nil {
		return nil, err
	}
	dctx, cancel := context.WithCancel(ctx)
	refresh := func() {
		fctx, fcancel := context.WithTimeout(dctx, 20*time.Second)
		defer fcancel()
		recs, err := n.Discover(fctx, pinned)
		if err != nil {
			slog.Warn("p2p discovery failed", "err", err)
			return
		}
		var urls []string
		for _, r := range recs {
			urls = append(urls, r.Record.URL)
		}
		if len(urls) > 0 {
			c.SetBases(urls)
		}
		slog.Info("p2p: coordinators discovered", "count", len(urls), "coordinators", c.Bases())
	}
	refresh()
	go func() {
		t := time.NewTicker(time.Minute)
		defer t.Stop()
		for {
			select {
			case <-dctx.Done():
				return
			case <-t.C:
				refresh()
			}
		}
	}()
	return func() { cancel(); _ = n.Close() }, nil
}
