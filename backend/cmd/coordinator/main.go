// Command coordinator runs the Collective AI control plane.
//
//	coordinator serve        run the HTTP API, dispatcher and reaper
//	coordinator migrate      apply database migrations
//	coordinator seed         upsert the verified model registry
//	coordinator make-admin   grant the admin role to an existing user (by email)
//	coordinator keygen       print a new random Ed25519 signing seed (base64)
//	coordinator check        production readiness checks (config, db, redis, migrations)
package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/collective-ai/collective/backend/internal/api"
	"github.com/collective-ai/collective/backend/internal/auth"
	"github.com/collective-ai/collective/backend/internal/community"
	"github.com/collective-ai/collective/backend/internal/config"
	"github.com/collective-ai/collective/backend/internal/credits"
	"github.com/collective-ai/collective/backend/internal/db"
	"github.com/collective-ai/collective/backend/internal/directory"
	"github.com/collective-ai/collective/backend/internal/inference"
	"github.com/collective-ai/collective/backend/internal/models"
	"github.com/collective-ai/collective/backend/internal/notify"
	"github.com/collective-ai/collective/backend/internal/ratelimit"
	"github.com/collective-ai/collective/backend/internal/workers"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
)

func main() {
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo})))
	cmd := "serve"
	if len(os.Args) > 1 {
		cmd = os.Args[1]
	}
	if cmd == "keygen" {
		seed := make([]byte, ed25519.SeedSize)
		_, _ = rand.Read(seed)
		fmt.Println(base64.StdEncoding.EncodeToString(seed))
		return
	}
	if cmd == "production-check" { // static config audit; no services contacted
		cfg, err := config.Load()
		if err != nil {
			fmt.Fprintln(os.Stderr, "configuration invalid:\n  "+strings.ReplaceAll(err.Error(), "\n", "\n  "))
			os.Exit(1)
		}
		if issues := cfg.ProductionIssues(); len(issues) > 0 {
			fmt.Fprintln(os.Stderr, "NOT production ready:")
			for _, i := range issues {
				fmt.Fprintln(os.Stderr, "  - "+i)
			}
			os.Exit(1)
		}
		fmt.Println("production configuration: ok")
		return
	}
	if cmd == "healthcheck" { // for container HEALTHCHECK; images ship no curl
		addr := os.Getenv("HTTP_ADDR")
		if addr == "" || strings.HasPrefix(addr, ":") {
			addr = "127.0.0.1" + addr
		}
		if !strings.Contains(addr, ":") {
			addr += ":8080"
		}
		res, err := (&http.Client{Timeout: 2 * time.Second}).Get("http://" + addr + "/healthz")
		if err != nil || res.StatusCode != 200 {
			os.Exit(1)
		}
		return
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, cmd, os.Args[2:]); err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}

func run(ctx context.Context, cmd string, args []string) error {
	cfg, err := config.Load()
	if err != nil {
		return fmt.Errorf("configuration:\n  %s", strings.ReplaceAll(err.Error(), "\n", "\n  "))
	}
	pool, err := db.Open(ctx, cfg.DatabaseURL)
	if err != nil {
		return err
	}
	defer pool.Close()

	switch cmd {
	case "migrate":
		applied, err := db.Migrate(ctx, pool)
		if err != nil {
			return err
		}
		fmt.Printf("migrations applied: %d %v\n", len(applied), applied)
		return nil
	case "seed":
		n, err := models.SeedModels(ctx, pool)
		if err != nil {
			return err
		}
		fmt.Printf("model registry: %d verified models upserted\n", n)
		return nil
	case "make-admin":
		if len(args) != 1 {
			return errors.New("usage: coordinator make-admin <email>")
		}
		return pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
			var id string
			if err := tx.QueryRow(ctx, `UPDATE users SET role='admin' WHERE email=$1 AND status='active' RETURNING id`, strings.ToLower(args[0])).Scan(&id); err != nil {
				return fmt.Errorf("no active user with that email")
			}
			if _, err := tx.Exec(ctx, `INSERT INTO admin_users (user_id) VALUES ($1) ON CONFLICT DO NOTHING`, id); err != nil {
				return err
			}
			_, err := tx.Exec(ctx, `INSERT INTO audit_logs (action, target_type, target_id, metadata) VALUES ('admin.granted_via_cli','user',$1,'{}')`, id)
			fmt.Println("admin role granted")
			return err
		})
	case "check":
		return check(ctx, cfg, pool)
	case "serve":
		return serve(ctx, cfg, pool)
	default:
		return fmt.Errorf("unknown command %q", cmd)
	}
}

// check verifies deployment readiness without printing secret values.
func check(ctx context.Context, cfg *config.Config, pool *pgxpool.Pool) error {
	var problems []string
	if cfg.Env == "production" {
		if len(cfg.CORSOrigins) == 0 {
			problems = append(problems, "CORS_ORIGINS is empty")
		}
		if strings.Contains(string(cfg.AccessTokenSecret), "change-me") {
			problems = append(problems, "ACCESS_TOKEN_SECRET is a placeholder")
		}
	}
	if err := pool.Ping(ctx); err != nil {
		problems = append(problems, "postgres: "+err.Error())
	}
	if pending, err := db.Pending(ctx, pool); err != nil {
		problems = append(problems, "migrations: "+err.Error())
	} else if len(pending) > 0 {
		problems = append(problems, fmt.Sprintf("pending migrations: %v (run make backend-migrate)", pending))
	}
	if ropt, err := redis.ParseURL(cfg.RedisURL); err != nil {
		problems = append(problems, "REDIS_URL invalid")
	} else {
		r := redis.NewClient(ropt)
		if err := r.Ping(ctx).Err(); err != nil {
			problems = append(problems, "redis: "+err.Error())
		}
		r.Close()
	}
	if len(problems) > 0 {
		return errors.New(strings.Join(problems, "; "))
	}
	fmt.Println("coordinator readiness: ok (config, postgres, migrations, redis)")
	return nil
}

func serve(ctx context.Context, cfg *config.Config, pool *pgxpool.Pool) error {
	if _, err := db.Migrate(ctx, pool); err != nil {
		return fmt.Errorf("migrate: %w", err)
	}
	if pending, _ := db.Pending(ctx, pool); len(pending) > 0 {
		return fmt.Errorf("pending migrations: %v", pending)
	}
	// Idempotent: inserts missing catalogue entries and refreshes their
	// verified artefact metadata; never changes admin-set status or prices.
	if _, err := models.SeedModels(ctx, pool); err != nil {
		return fmt.Errorf("seed models: %w", err)
	}
	ropt, err := redis.ParseURL(cfg.RedisURL)
	if err != nil {
		return fmt.Errorf("REDIS_URL: %w", err)
	}
	rdb := redis.NewClient(ropt)
	defer rdb.Close()
	if err := rdb.Ping(ctx).Err(); err != nil {
		return fmt.Errorf("connect to redis: %w", err)
	}
	pub := cfg.SigningKey.Public().(ed25519.PublicKey)
	hub := notify.New(rdb)
	authSvc := &auth.Service{DB: pool, Secret: cfg.AccessTokenSecret, AccessTTL: cfg.AccessTokenTTL, RefreshTTL: cfg.RefreshTokenTTL,
		OnUserCreated: func(ctx context.Context, tx pgx.Tx, userID string) error {
			acct, err := credits.EnsureAccount(ctx, tx, userID)
			if err != nil {
				return err
			}
			_, err = credits.Post(ctx, tx, acct, cfg.SignupGrantCredits, "grant", "grant:signup:"+userID, "", "welcome grant", "")
			return err
		}}
	reg := &models.Registry{DB: pool, Key: cfg.SigningKey, HeartbeatTTL: cfg.HeartbeatTTL}
	inf := &inference.Service{DB: pool, Cfg: cfg, Models: reg, Hub: hub}
	wk := &workers.Service{DB: pool, Redis: rdb, PubKey: pub}
	srv := &api.Server{Cfg: cfg, DB: pool, Redis: rdb, Auth: authSvc, Workers: wk, Models: reg, Inference: inf, Hub: hub,
		Limiter: &ratelimit.Limiter{R: rdb}, Community: &community.Service{DB: pool, NetKey: cfg.SigningKey}}

	bg, cancelBG := context.WithCancel(ctx)
	defer cancelBG()
	if len(cfg.P2PListen) > 0 {
		dir, err := directory.Start(bg, cfg.SigningKey, cfg.PublicURL, cfg.Region, cfg.P2PKeyFile, cfg.P2PListen, cfg.P2PBootstrap)
		if err != nil {
			return fmt.Errorf("p2p: %w", err)
		}
		srv.Directory = dir
		mesh, err := community.StartMesh(bg, srv.Community, community.MeshConfig{
			Host: dir.Node.Host, Dir: dir, Peers: cfg.RelayPeers, SyncEvery: cfg.CommunitySyncInterval})
		if err != nil {
			return fmt.Errorf("community relay: %w", err)
		}
		srv.Community.Mesh, srv.CommunityMesh = mesh, mesh
	}
	go hub.Run(bg)
	go inf.RunDispatcher(bg)
	go func() {
		t := time.NewTicker(time.Hour)
		defer t.Stop()
		for {
			select {
			case <-bg.Done():
				return
			case <-t.C:
				if err := wk.PruneHeartbeats(bg); err != nil {
					slog.Error("prune heartbeats", "err", err)
				}
			}
		}
	}()

	httpSrv := &http.Server{Addr: cfg.HTTPAddr, Handler: srv.Routes(), ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 120 * time.Second}
	errCh := make(chan error, 1)
	go func() { errCh <- httpSrv.ListenAndServe() }()
	slog.Info("coordinator listening", "addr", cfg.HTTPAddr, "env", cfg.Env, "coordinator_key_id", fmt.Sprintf("%x", pub[:8]))
	select {
	case err := <-errCh:
		return err
	case <-ctx.Done():
	}
	slog.Info("shutting down")
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cancelBG()
	return httpSrv.Shutdown(shutdownCtx)
}
