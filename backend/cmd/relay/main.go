// Command relay runs an independent community relay: no network key, no
// coordinator account, no Redis. It stores signed community events in
// Postgres, serves the open /v1/relay API to phones, and federates over
// libp2p with the relays its operator chooses (RELAY_PEERS).
//
//	relay serve                       run the relay (default)
//	relay migrate                     apply database migrations
//	relay remove <event-id|pubkey> [reason]
//	                                  remove content from this relay only
//
// Environment:
//
//	DATABASE_URL             Postgres connection string (required)
//	HTTP_ADDR                HTTP listen address (default :8090)
//	P2P_LISTEN               libp2p listen multiaddrs (default /ip4/0.0.0.0/tcp/4201)
//	P2P_KEY_FILE             this relay's libp2p identity (default .relay-p2p.key)
//	RELAY_PEERS              relays to federate with: multiaddrs with /p2p/<peer id>
//	RELAY_NAME               name shown to apps
//	RELAY_POW_BITS           proof of work asked of each event and upload (default 12)
//	NETWORK_PUBLIC_KEY       optional: follow removals signed by this network key (base64)
//	TRUST_PROXY_HEADERS      true behind a reverse proxy that sets X-Forwarded-For
//	COMMUNITY_SYNC_INTERVAL  how often to pull missed events from peers (default 30s)
package main

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/collective-ai/collective/backend/internal/community"
	"github.com/collective-ai/collective/backend/internal/config"
	"github.com/collective-ai/collective/backend/internal/db"
	"github.com/collective-ai/collective/backend/internal/directory"
	"github.com/collective-ai/collective/backend/internal/httpx"
	"github.com/collective-ai/collective/network/p2p"
)

func main() {
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo})))
	cmd := "serve"
	if len(os.Args) > 1 {
		cmd = os.Args[1]
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, cmd, os.Args[min(2, len(os.Args)):]); err != nil {
		fmt.Fprintln(os.Stderr, "relay:", err)
		os.Exit(1)
	}
}

func env(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func run(ctx context.Context, cmd string, args []string) error {
	dsn := os.Getenv("DATABASE_URL")
	if dsn == "" {
		return errors.New("DATABASE_URL is required")
	}
	pool, err := db.Open(ctx, dsn)
	if err != nil {
		return err
	}
	defer pool.Close()
	applied, err := db.Migrate(ctx, pool)
	if err != nil {
		return fmt.Errorf("migrations: %w", err)
	}
	if len(applied) > 0 {
		slog.Info("applied migrations", "migrations", applied)
	}
	svc := &community.Service{DB: pool}
	if k := os.Getenv("NETWORK_PUBLIC_KEY"); k != "" {
		b, err := base64.StdEncoding.DecodeString(k)
		if err != nil || len(b) != ed25519.PublicKeySize {
			return errors.New("NETWORK_PUBLIC_KEY must be a base64 Ed25519 public key")
		}
		svc.NetPub = b
	}
	switch cmd {
	case "migrate":
		return nil
	case "remove":
		if len(args) < 1 {
			return errors.New("usage: relay remove <event-id|pubkey> [reason]")
		}
		id, pub := args[0], ""
		if len(id) != 64 {
			id, pub = "", args[0]
		}
		if err := svc.RemoveLocal(ctx, id, pub, strings.Join(args[1:], " ")); err != nil {
			return err
		}
		fmt.Println("removed from this relay; it will not be accepted again")
		return nil
	case "serve":
		return serve(ctx, svc)
	}
	return fmt.Errorf("unknown command %q", cmd)
}

func serve(ctx context.Context, svc *community.Service) error {
	powBits, err := strconv.Atoi(env("RELAY_POW_BITS", "12"))
	if err != nil || powBits < 0 || powBits > 28 {
		return errors.New("RELAY_POW_BITS must be 0 to 28")
	}
	syncEvery, err := time.ParseDuration(env("COMMUNITY_SYNC_INTERVAL", "30s"))
	if err != nil || syncEvery <= 0 {
		return errors.New("COMMUNITY_SYNC_INTERVAL must be a positive duration")
	}
	peers, err := config.ParsePeers(os.Getenv("RELAY_PEERS"))
	if err != nil {
		return err
	}
	id, err := directory.LoadOrCreateKey(env("P2P_KEY_FILE", ".relay-p2p.key"))
	if err != nil {
		return err
	}
	var bootstrap []string
	for _, p := range strings.Split(os.Getenv("RELAY_PEERS"), ",") {
		if p = strings.TrimSpace(p); p != "" {
			bootstrap = append(bootstrap, p)
		}
	}
	node, err := p2p.New(ctx, p2p.Config{Identity: id, Listen: strings.Split(env("P2P_LISTEN", "/ip4/0.0.0.0/tcp/4201"), ","), Bootstrap: bootstrap, Server: true})
	if err != nil {
		return fmt.Errorf("p2p: %w", err)
	}
	defer node.Close()
	mesh, err := community.StartMesh(ctx, svc, community.MeshConfig{Host: node.Host, Peers: peers, SyncEvery: syncEvery})
	if err != nil {
		return err
	}
	svc.Mesh = mesh

	trust := env("TRUST_PROXY_HEADERS", "false") == "true"
	loc, err := community.ParseLocation(os.Getenv("RELAY_LOCATION"))
	if err != nil {
		return err
	}
	api := &community.RelayAPI{Svc: svc, Name: env("RELAY_NAME", "Independent Collective relay"), PowBits: powBits, Location: loc,
		ClientIP: func(r *http.Request) string { return httpx.ClientIP(r, trust) }, Peers: mesh.Peers}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { httpx.JSON(w, 200, map[string]string{"status": "ok"}) })
	api.Mount(mux)
	addr := env("HTTP_ADDR", ":8090")
	srv := &http.Server{Addr: addr, Handler: httpx.Middleware(httpx.RelayCORS(mux)), ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 120 * time.Second}
	errCh := make(chan error, 1)
	go func() { errCh <- srv.ListenAndServe() }()
	slog.Info("relay listening", "addr", addr, "peer_id", node.Host.ID().String(), "p2p_addrs", node.Addrs(),
		"peers", len(peers), "pow_bits", powBits, "follows_network_moderation", svc.NetPub != nil)
	select {
	case err := <-errCh:
		return err
	case <-ctx.Done():
	}
	sctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return srv.Shutdown(sctx)
}
