package auth

import (
	"context"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/collective-ai/collective/backend/internal/httpx"
	"github.com/jackc/pgx/v5"
)

// APIKeyPrefix marks Collective API keys so they are recognisable in leaks.
const APIKeyPrefix = "cai_sk_"

// APIKey is the stored (non-secret) view of a key.
type APIKey struct {
	ID              string     `json:"id"`
	Name            string     `json:"name"`
	Prefix          string     `json:"prefix"`
	RateLimitPerMin int        `json:"rate_limit_per_min"`
	CreatedAt       time.Time  `json:"created_at"`
	LastUsedAt      *time.Time `json:"last_used_at"`
	RevokedAt       *time.Time `json:"revoked_at"`
	Secret          string     `json:"secret,omitempty"` // only on creation
}

// CreateAPIKey generates a key; the plaintext is returned exactly once.
func (s *Service) CreateAPIKey(ctx context.Context, userID, name string, rate int) (*APIKey, error) {
	name = strings.TrimSpace(name)
	if name == "" || utf8.RuneCountInString(name) > 60 {
		return nil, httpx.Invalid("name", "name must be 1 to 60 characters")
	}
	if rate == 0 {
		rate = 60
	}
	if rate < 1 || rate > 600 {
		return nil, httpx.Invalid("rate_limit_per_min", "rate_limit_per_min must be 1 to 600")
	}
	var n int
	if err := s.DB.QueryRow(ctx, `SELECT count(*) FROM api_keys WHERE user_id=$1 AND revoked_at IS NULL`, userID).Scan(&n); err != nil {
		return nil, err
	}
	if n >= 25 {
		return nil, httpx.E(409, "too_many_keys", "revoke an existing key before creating more than 25")
	}
	secret := RandomToken(APIKeyPrefix, 32)
	k := &APIKey{Name: name, Prefix: secret[:14], RateLimitPerMin: rate, Secret: secret}
	err := s.DB.QueryRow(ctx, `INSERT INTO api_keys (user_id, name, prefix, key_hash, rate_limit_per_min)
		VALUES ($1,$2,$3,$4,$5) RETURNING id, created_at`, userID, name, k.Prefix, SHA256(secret), rate).Scan(&k.ID, &k.CreatedAt)
	return k, err
}

// ListAPIKeys lists a user's keys without secrets.
func (s *Service) ListAPIKeys(ctx context.Context, userID string) ([]APIKey, error) {
	rows, err := s.DB.Query(ctx, `SELECT id, name, prefix, rate_limit_per_min, created_at, last_used_at, revoked_at
		FROM api_keys WHERE user_id=$1 ORDER BY created_at DESC`, userID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (APIKey, error) {
		var k APIKey
		err := r.Scan(&k.ID, &k.Name, &k.Prefix, &k.RateLimitPerMin, &k.CreatedAt, &k.LastUsedAt, &k.RevokedAt)
		return k, err
	})
}

// RevokeAPIKey revokes one of the caller's keys.
func (s *Service) RevokeAPIKey(ctx context.Context, userID, id string) error {
	tag, err := s.DB.Exec(ctx, `UPDATE api_keys SET revoked_at=now() WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL`, id, userID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return httpx.ErrNotFound
	}
	return nil
}

func (s *Service) authenticateAPIKey(ctx context.Context, tok string) (*Principal, error) {
	var p Principal
	err := s.DB.QueryRow(ctx, `UPDATE api_keys SET last_used_at=now()
		WHERE key_hash=$1 AND revoked_at IS NULL RETURNING id, user_id, rate_limit_per_min`, SHA256(tok)).
		Scan(&p.APIKeyID, &p.UserID, &p.RateLimit)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, httpx.E(401, "invalid_api_key", "the API key is invalid or revoked")
	}
	if err != nil {
		return nil, err
	}
	return &p, nil
}
