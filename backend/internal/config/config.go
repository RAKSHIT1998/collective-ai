// Package config loads coordinator configuration from environment variables.
// Secrets are never logged; String() redacts them.
package config

import (
	"crypto/ed25519"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/libp2p/go-libp2p/core/peer"
)

type Config struct {
	Env               string // development|test|production
	HTTPAddr          string
	DatabaseURL       string
	RedisURL          string
	AccessTokenSecret []byte
	AccessTokenTTL    time.Duration
	RefreshTokenTTL   time.Duration
	SigningKey        ed25519.PrivateKey
	CORSOrigins       []string

	SignupGrantCredits int64
	WorkerRewardBPS    int64 // share of a charge paid to the worker owner, in basis points
	PreferMobile       bool
	MobileOnly         bool
	// CommunitySyncInterval is how often relays pull missed events from each other.
	CommunitySyncInterval time.Duration
	QueueTimeout          time.Duration
	AssignTimeout         time.Duration
	LeaseTTL              time.Duration
	HeartbeatTTL          time.Duration
	MaxAttempts           int
	// VerifySamplePercent of paid, temperature-0 jobs are re-run on another
	// owner's worker and compared (VERIFY_SAMPLE_PERCENT, 0 turns it off).
	VerifySamplePercent int
	TrustProxyHeaders   bool
	RateLimitPerMinute  int
	PolicyVersion       string

	// Peer-to-peer layer (optional; off when P2PListen is empty).
	PublicURL    string   // this coordinator's public HTTPS URL, published in its signed record
	Region       string   // advertised region (optional)
	P2PListen    []string // libp2p multiaddrs, e.g. /ip4/0.0.0.0/tcp/4001
	P2PBootstrap []string // other coordinators' multiaddrs including /p2p/<peer id>
	P2PKeyFile   string   // this node's libp2p identity (not the network signing key)
	// RelayPeers are independent community relays to federate with
	// (multiaddrs including /p2p/<peer id>).
	RelayPeers []peer.AddrInfo
	// RelayLocation is "lat,lon[,label]": where the operator says this
	// relay runs, shown on the website's globe. Optional.
	RelayLocation string
	// RelayPowBits is the proof of work the open relay API asks of events.
	RelayPowBits int
}

func splitList(v string) []string {
	var out []string
	for _, p := range strings.Split(v, ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

func env(k, def string) string {
	if v, ok := os.LookupEnv(k); ok && v != "" {
		return v
	}
	return def
}

func envInt(k string, def int64) (int64, error) {
	v := os.Getenv(k)
	if v == "" {
		return def, nil
	}
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil {
		return 0, fmt.Errorf("%s: %w", k, err)
	}
	return n, nil
}

func envDur(k string, def time.Duration) (time.Duration, error) {
	v := os.Getenv(k)
	if v == "" {
		return def, nil
	}
	return time.ParseDuration(v)
}

// Load reads configuration and validates it. In production, missing secrets
// are fatal; in development, they are an error too, but `make setup`
// generates them into .env.
func Load() (*Config, error) {
	c := &Config{
		Env:           env("COLLECTIVE_ENV", "development"),
		HTTPAddr:      env("HTTP_ADDR", ":8080"),
		DatabaseURL:   os.Getenv("DATABASE_URL"),
		RedisURL:      env("REDIS_URL", "redis://localhost:6379/0"),
		PolicyVersion: env("PRIVACY_POLICY_VERSION", "2026-12-01"),
	}
	var errs []error
	if c.DatabaseURL == "" {
		errs = append(errs, errors.New("DATABASE_URL is required"))
	}
	secret := os.Getenv("ACCESS_TOKEN_SECRET")
	if len(secret) < 32 {
		errs = append(errs, errors.New("ACCESS_TOKEN_SECRET must be at least 32 characters"))
	}
	c.AccessTokenSecret = []byte(secret)

	seed, err := base64.StdEncoding.DecodeString(os.Getenv("COORDINATOR_SIGNING_KEY"))
	if err != nil || len(seed) != ed25519.SeedSize {
		errs = append(errs, errors.New("COORDINATOR_SIGNING_KEY must be a base64-encoded 32-byte Ed25519 seed"))
	} else {
		c.SigningKey = ed25519.NewKeyFromSeed(seed)
	}
	if o := os.Getenv("CORS_ORIGINS"); o != "" {
		for _, s := range strings.Split(o, ",") {
			c.CORSOrigins = append(c.CORSOrigins, strings.TrimSpace(s))
		}
	}
	var n int64
	if n, err = envInt("SIGNUP_GRANT_CREDITS", 10000); err != nil {
		errs = append(errs, err)
	}
	c.SignupGrantCredits = n
	if n, err = envInt("WORKER_REWARD_BPS", 7000); err != nil || n < 0 || n > 10000 {
		errs = append(errs, errors.New("WORKER_REWARD_BPS must be 0..10000"))
	}
	c.WorkerRewardBPS = n
	if n, err = envInt("JOB_MAX_ATTEMPTS", 3); err != nil || n < 1 || n > 10 {
		errs = append(errs, errors.New("JOB_MAX_ATTEMPTS must be 1..10"))
	}
	c.MaxAttempts = int(n)
	if n, err = envInt("VERIFY_SAMPLE_PERCENT", 5); err != nil || n < 0 || n > 100 {
		errs = append(errs, errors.New("VERIFY_SAMPLE_PERCENT must be 0..100"))
	}
	c.VerifySamplePercent = int(n)
	if n, err = envInt("RATE_LIMIT_PER_MINUTE", 120); err != nil || n < 1 {
		errs = append(errs, errors.New("RATE_LIMIT_PER_MINUTE must be positive"))
	}
	c.RateLimitPerMinute = int(n)
	c.PreferMobile = env("SCHEDULER_PREFER_MOBILE", "true") == "true"
	c.MobileOnly = env("SCHEDULER_MOBILE_ONLY", "false") == "true"
	c.TrustProxyHeaders = env("TRUST_PROXY_HEADERS", "false") == "true"
	c.PublicURL = strings.TrimRight(os.Getenv("PUBLIC_URL"), "/")
	c.Region = os.Getenv("COORDINATOR_REGION")
	c.P2PListen = splitList(os.Getenv("P2P_LISTEN"))
	c.P2PBootstrap = splitList(os.Getenv("P2P_BOOTSTRAP"))
	c.P2PKeyFile = env("P2P_KEY_FILE", ".coordinator-p2p.key")
	c.RelayLocation = os.Getenv("RELAY_LOCATION")
	if err := checkLocation(c.RelayLocation); err != nil {
		errs = append(errs, err)
	}
	c.RelayPowBits = 12
	if v := os.Getenv("RELAY_POW_BITS"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 0 || n > 28 {
			errs = append(errs, errors.New("RELAY_POW_BITS must be 0 to 28"))
		}
		c.RelayPowBits = n
	}
	if rp, err := ParsePeers(os.Getenv("RELAY_PEERS")); err != nil {
		errs = append(errs, err)
	} else {
		c.RelayPeers = rp
	}
	if len(c.P2PListen) > 0 && c.PublicURL == "" {
		errs = append(errs, errors.New("PUBLIC_URL is required when P2P_LISTEN is set (it is what other nodes are told to use)"))
	}

	durs := []struct {
		dst *time.Duration
		key string
		def time.Duration
	}{
		{&c.AccessTokenTTL, "ACCESS_TOKEN_TTL", 15 * time.Minute},
		{&c.RefreshTokenTTL, "REFRESH_TOKEN_TTL", 30 * 24 * time.Hour},
		{&c.QueueTimeout, "JOB_QUEUE_TIMEOUT", 60 * time.Second},
		{&c.AssignTimeout, "JOB_ASSIGN_TIMEOUT", 15 * time.Second},
		{&c.LeaseTTL, "JOB_LEASE_TTL", 45 * time.Second},
		{&c.HeartbeatTTL, "WORKER_HEARTBEAT_TTL", 30 * time.Second},
		{&c.CommunitySyncInterval, "COMMUNITY_SYNC_INTERVAL", 30 * time.Second},
	}
	for _, d := range durs {
		v, err := envDur(d.key, d.def)
		if err != nil || v <= 0 {
			errs = append(errs, fmt.Errorf("%s must be a positive duration", d.key))
		}
		*d.dst = v
	}
	if c.Env == "production" && strings.Contains(c.DatabaseURL, "sslmode=disable") {
		errs = append(errs, errors.New("production DATABASE_URL must not use sslmode=disable"))
	}
	return c, errors.Join(errs...)
}

// ProductionIssues lists configuration that is unsafe for a production
// deployment. It does not contact any service; `coordinator check` covers
// connectivity. An empty result means the static configuration is acceptable.
func (c *Config) ProductionIssues() []string {
	var out []string
	if c.Env != "production" {
		out = append(out, "COLLECTIVE_ENV is not \"production\"")
	}
	if strings.Contains(c.DatabaseURL, "sslmode=disable") || !strings.Contains(c.DatabaseURL, "sslmode=") {
		out = append(out, "DATABASE_URL must set sslmode=require or verify-full")
	}
	if !strings.HasPrefix(c.RedisURL, "rediss://") && !isLoopbackURL(c.RedisURL) {
		out = append(out, "REDIS_URL should use TLS (rediss://) unless Redis is on a private loopback/network link")
	}
	if len(c.AccessTokenSecret) < 48 {
		out = append(out, "ACCESS_TOKEN_SECRET should be at least 48 characters (openssl rand -hex 32 gives 64)")
	}
	for _, bad := range []string{"change-me", "changeme", "secret", "example", "collective_dev"} {
		if strings.Contains(strings.ToLower(string(c.AccessTokenSecret)), bad) || strings.Contains(c.DatabaseURL, ":"+bad+"@") {
			out = append(out, "a placeholder value ("+bad+") is used for a secret")
			break
		}
	}
	if len(c.CORSOrigins) == 0 {
		out = append(out, "CORS_ORIGINS is empty")
	}
	for _, o := range c.CORSOrigins {
		if o == "*" {
			out = append(out, "CORS_ORIGINS must not be *")
		} else if strings.HasPrefix(o, "http://") {
			out = append(out, "CORS origin "+o+" is not https")
		}
	}
	if c.AccessTokenTTL > time.Hour {
		out = append(out, "ACCESS_TOKEN_TTL above 1h weakens revocation")
	}
	return out
}

func isLoopbackURL(u string) bool {
	return strings.Contains(u, "://localhost") || strings.Contains(u, "://127.0.0.1") || strings.Contains(u, "@localhost") || strings.Contains(u, "@127.0.0.1")
}

// ParsePeers parses a comma-separated list of multiaddrs ending in /p2p/<id>.
func ParsePeers(list string) ([]peer.AddrInfo, error) {
	var out []peer.AddrInfo
	for _, a := range splitList(list) {
		ai, err := peer.AddrInfoFromString(a)
		if err != nil {
			return nil, fmt.Errorf("RELAY_PEERS: %q: %w", a, err)
		}
		out = append(out, *ai)
	}
	return out, nil
}

// checkLocation validates RELAY_LOCATION ("lat,lon[,label]"); the relay
// API parses it with community.ParseLocation.
func checkLocation(s string) error {
	s = strings.TrimSpace(s)
	if s == "" {
		return nil
	}
	p := strings.SplitN(s, ",", 3)
	if len(p) < 2 {
		return errors.New("RELAY_LOCATION must be lat,lon[,label]")
	}
	lat, e1 := strconv.ParseFloat(strings.TrimSpace(p[0]), 64)
	lon, e2 := strconv.ParseFloat(strings.TrimSpace(p[1]), 64)
	if e1 != nil || e2 != nil || lat < -90 || lat > 90 || lon < -180 || lon > 180 || (len(p) == 3 && len(strings.TrimSpace(p[2])) > 60) {
		return errors.New("RELAY_LOCATION must be lat,lon[,label] with a valid latitude and longitude and a label of at most 60 characters")
	}
	return nil
}
