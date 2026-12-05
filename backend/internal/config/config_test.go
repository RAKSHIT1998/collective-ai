package config

import (
	"crypto/ed25519"
	"encoding/base64"
	"strings"
	"testing"
)

func setValid(t *testing.T) {
	t.Setenv("DATABASE_URL", "postgres://u:p@db/collective?sslmode=disable")
	t.Setenv("ACCESS_TOKEN_SECRET", strings.Repeat("a", 32))
	t.Setenv("COORDINATOR_SIGNING_KEY", base64.StdEncoding.EncodeToString(make([]byte, ed25519.SeedSize)))
}

func TestLoadRejectsMissingSecrets(t *testing.T) {
	t.Setenv("DATABASE_URL", "")
	t.Setenv("ACCESS_TOKEN_SECRET", "short")
	t.Setenv("COORDINATOR_SIGNING_KEY", "not-base64")
	_, err := Load()
	if err == nil {
		t.Fatal("expected error")
	}
	for _, want := range []string{"DATABASE_URL", "ACCESS_TOKEN_SECRET", "COORDINATOR_SIGNING_KEY"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error does not mention %s: %v", want, err)
		}
	}
}

func TestLoadDefaultsAndBounds(t *testing.T) {
	setValid(t)
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if c.WorkerRewardBPS != 7000 || c.MaxAttempts != 3 || c.LeaseTTL.Seconds() != 45 {
		t.Fatalf("defaults: %+v", c)
	}
	t.Setenv("WORKER_REWARD_BPS", "10001")
	if _, err := Load(); err == nil {
		t.Fatal("reward > 100% accepted")
	}
}

func TestProductionRefusesInsecureDatabase(t *testing.T) {
	setValid(t)
	t.Setenv("COLLECTIVE_ENV", "production")
	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "sslmode") {
		t.Fatalf("expected sslmode error, got %v", err)
	}
}

func TestProductionIssues(t *testing.T) {
	setValid(t)
	c, _ := Load()
	c.CORSOrigins = []string{"*"}
	issues := strings.Join(c.ProductionIssues(), "\n")
	for _, want := range []string{"COLLECTIVE_ENV", "sslmode", "ACCESS_TOKEN_SECRET", "must not be *"} {
		if !strings.Contains(issues, want) {
			t.Errorf("missing issue %q in:\n%s", want, issues)
		}
	}
	good := &Config{Env: "production", DatabaseURL: "postgres://u:Zx9@db/c?sslmode=verify-full", RedisURL: "rediss://r:6380",
		AccessTokenSecret: []byte(strings.Repeat("f3", 32)), CORSOrigins: []string{"https://app.example.org"}, AccessTokenTTL: 15 * 60 * 1e9}
	if got := good.ProductionIssues(); len(got) != 0 {
		t.Fatalf("good config flagged: %v", got)
	}
}
