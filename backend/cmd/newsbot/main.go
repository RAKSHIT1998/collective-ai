// Command newsbot runs the automated news accounts: it posts new headlines
// from public feeds to community relays as clearly marked bot accounts.
//
//	NEWSBOT_RELAYS=http://localhost:8080 newsbot run
//
// Environment:
//
//	NEWSBOT_RELAYS    comma-separated relay URLs (required)
//	NEWSBOT_DIR       where bot keys and state live (default .newsbot)
//	NEWSBOT_BOTS      optional JSON file with bots and feeds (default: built-in list)
//	NEWSBOT_INTERVAL  how often to check feeds (default 15m)
//	NEWSBOT_PER_FEED  most new headlines per feed per check (default 5)
//	NEWSBOT_IMAGES    "off" posts text only (default: attach the feed's picture)
//	NEWSBOT_PACE      pause after each post, e.g. 4s (relays limit uploads per address)
//	NEWSBOT_PREDICTIONS "off" turns off the Daily Calls bot (points-only crypto questions answered from CoinGecko)
//	NEWSBOT_PRICE_API  CoinGecko-compatible API base for the Daily Calls bot (default https://api.coingecko.com/api/v3)
//	NEWSBOT_SEED      base64 secret (32+ bytes): derive the bots' keys from it, for hosts with no lasting disk
package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/collective-ai/collective/backend/internal/newsbot"
)

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func run() error {
	cmd := "run"
	if len(os.Args) > 1 {
		cmd = os.Args[1]
	}
	var relays []string
	for _, r := range strings.Split(os.Getenv("NEWSBOT_RELAYS"), ",") {
		if r = strings.TrimRight(strings.TrimSpace(r), "/"); r != "" {
			relays = append(relays, r)
		}
	}
	if len(relays) == 0 {
		return fmt.Errorf("NEWSBOT_RELAYS is required")
	}
	dir := os.Getenv("NEWSBOT_DIR")
	if dir == "" {
		dir = ".newsbot"
	}
	bots := newsbot.DefaultBots
	if f := os.Getenv("NEWSBOT_BOTS"); f != "" {
		b, err := os.ReadFile(f)
		if err != nil {
			return err
		}
		if err := json.Unmarshal(b, &bots); err != nil {
			return fmt.Errorf("NEWSBOT_BOTS: %w", err)
		}
	}
	every := 15 * time.Minute
	if v := os.Getenv("NEWSBOT_INTERVAL"); v != "" {
		d, err := time.ParseDuration(v)
		if err != nil || d < time.Minute {
			return fmt.Errorf("NEWSBOT_INTERVAL must be a duration of at least 1m")
		}
		every = d
	}
	per := 5
	if v := os.Getenv("NEWSBOT_PER_FEED"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > 50 {
			return fmt.Errorf("NEWSBOT_PER_FEED must be 1 to 50")
		}
		per = n
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	var seed []byte
	if v := os.Getenv("NEWSBOT_SEED"); v != "" {
		var err error
		if seed, err = base64.StdEncoding.DecodeString(v); err != nil || len(seed) < 32 {
			return errors.New("NEWSBOT_SEED must be at least 32 bytes, base64")
		}
	}
	var pace time.Duration
	if v := os.Getenv("NEWSBOT_PACE"); v != "" {
		var err error
		if pace, err = time.ParseDuration(v); err != nil || pace < 0 {
			return errors.New("NEWSBOT_PACE must be a duration such as 4s")
		}
	}
	r := &newsbot.Runner{Seed: seed, Pace: pace, Bots: bots, Relays: relays, KeyDir: dir, StateFile: dir + "/posted.json", PerFeed: per, Log: log.Printf, NoImages: os.Getenv("NEWSBOT_IMAGES") == "off", LocalImages: os.Getenv("NEWSBOT_IMAGES") == "local",
		Predictions: os.Getenv("NEWSBOT_PREDICTIONS") != "off", PriceAPI: os.Getenv("NEWSBOT_PRICE_API")}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	switch cmd {
	case "once":
		n, err := r.RunOnce(ctx)
		log.Printf("posted %d headlines", n)
		if r.Predictions {
			p, perr := r.RunPredictions(ctx)
			log.Printf("published %d prediction events", p)
			err = errors.Join(err, perr)
		}
		return err
	case "run":
		r.Run(ctx, every)
		return nil
	default:
		return fmt.Errorf("usage: newsbot [run|once]")
	}
}
