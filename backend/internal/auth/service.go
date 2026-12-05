// Package auth implements user accounts, sessions, access tokens and API keys.
package auth

import (
	"context"
	"errors"
	"net/http"
	"net/mail"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/collective-ai/collective/backend/internal/db"
	"github.com/collective-ai/collective/backend/internal/httpx"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Service manages identities.
type Service struct {
	DB         *pgxpool.Pool
	Secret     []byte
	AccessTTL  time.Duration
	RefreshTTL time.Duration
	// OnUserCreated runs inside the registration transaction (credit account
	// creation, signup grant).
	OnUserCreated func(ctx context.Context, tx pgx.Tx, userID string) error
	Now           func() time.Time
}

// User is the public user representation.
type User struct {
	ID          string    `json:"id"`
	Email       string    `json:"email"`
	DisplayName string    `json:"display_name"`
	Role        string    `json:"role"`
	Plan        string    `json:"plan"`
	Status      string    `json:"status"`
	CreatedAt   time.Time `json:"created_at"`
}

// Tokens returned on login/refresh.
type Tokens struct {
	AccessToken  string    `json:"access_token"`
	RefreshToken string    `json:"refresh_token"`
	ExpiresAt    time.Time `json:"access_token_expires_at"`
	TokenType    string    `json:"token_type"`
	User         User      `json:"user"`
}

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

var (
	errBadCredentials = httpx.E(401, "invalid_credentials", "email or password is incorrect")
	errEmailTaken     = httpx.E(409, "email_taken", "an account with this email already exists")
)

// ValidateRegistration enforces input rules.
func ValidateRegistration(email, password, name string) (string, error) {
	email = strings.TrimSpace(strings.ToLower(email))
	if a, err := mail.ParseAddress(email); err != nil || a.Address != email || len(email) > 254 {
		return "", httpx.Invalid("email", "a valid email address is required")
	}
	if utf8.RuneCountInString(password) < 10 || len(password) > 256 {
		return "", httpx.Invalid("password", "password must be 10 to 256 characters")
	}
	if utf8.RuneCountInString(name) > 80 {
		return "", httpx.Invalid("display_name", "display name must be at most 80 characters")
	}
	return email, nil
}

// Register creates a user and returns a session.
func (s *Service) Register(ctx context.Context, email, password, name, ua, ip string) (*Tokens, error) {
	email, err := ValidateRegistration(email, password, name)
	if err != nil {
		return nil, err
	}
	hash, err := HashPassword(password)
	if err != nil {
		return nil, err
	}
	var u User
	err = pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		err := tx.QueryRow(ctx, `INSERT INTO users (email, password_hash, display_name) VALUES ($1,$2,$3)
			RETURNING id, email, display_name, role, plan, status, created_at`, email, hash, strings.TrimSpace(name)).
			Scan(&u.ID, &u.Email, &u.DisplayName, &u.Role, &u.Plan, &u.Status, &u.CreatedAt)
		if err != nil {
			if db.IsUniqueViolation(err) {
				return errEmailTaken
			}
			return err
		}
		if s.OnUserCreated != nil {
			return s.OnUserCreated(ctx, tx, u.ID)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return s.newSession(ctx, s.DB, u, ua, ip)
}

// Login verifies credentials.
func (s *Service) Login(ctx context.Context, email, password, ua, ip string) (*Tokens, error) {
	email = strings.TrimSpace(strings.ToLower(email))
	var u User
	var hash string
	err := s.DB.QueryRow(ctx, `SELECT id, email, display_name, role, plan, status, created_at, password_hash
		FROM users WHERE email=$1`, email).Scan(&u.ID, &u.Email, &u.DisplayName, &u.Role, &u.Plan, &u.Status, &u.CreatedAt, &hash)
	if errors.Is(err, pgx.ErrNoRows) {
		VerifyPassword(dummyHash, password)
		return nil, errBadCredentials
	}
	if err != nil {
		return nil, err
	}
	if !VerifyPassword(hash, password) {
		return nil, errBadCredentials
	}
	if u.Status != "active" {
		return nil, httpx.E(403, "account_suspended", "this account is not active")
	}
	return s.newSession(ctx, s.DB, u, ua, ip)
}

func (s *Service) newSession(ctx context.Context, q db.Querier, u User, ua, ip string) (*Tokens, error) {
	refresh := RandomToken("crt_", 32)
	var sid string
	var ipArg any
	if ip != "" {
		ipArg = ip
	}
	if len(ua) > 256 {
		ua = ua[:256]
	}
	err := q.QueryRow(ctx, `INSERT INTO sessions (user_id, refresh_token_hash, user_agent, ip, expires_at)
		VALUES ($1,$2,$3,$4,$5) RETURNING id`, u.ID, SHA256(refresh), ua, ipArg, s.now().Add(s.RefreshTTL)).Scan(&sid)
	if err != nil {
		return nil, err
	}
	exp := s.now().Add(s.AccessTTL)
	at := IssueAccessToken(s.Secret, Claims{Sub: u.ID, Role: u.Role, Sid: sid, Iat: s.now().Unix(), Exp: exp.Unix()})
	return &Tokens{AccessToken: at, RefreshToken: refresh, ExpiresAt: exp, TokenType: "Bearer", User: u}, nil
}

// Refresh rotates a refresh token. Presenting an already-rotated token is
// treated as theft: every session of that user is revoked.
func (s *Service) Refresh(ctx context.Context, refresh, ua, ip string) (*Tokens, error) {
	invalid := httpx.E(401, "invalid_refresh_token", "refresh token is invalid or expired")
	var out *Tokens
	var reuse bool
	err := pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		var sid, uid string
		var revoked *time.Time
		var exp time.Time
		err := tx.QueryRow(ctx, `SELECT id, user_id, revoked_at, expires_at FROM sessions WHERE refresh_token_hash=$1 FOR UPDATE`,
			SHA256(refresh)).Scan(&sid, &uid, &revoked, &exp)
		if errors.Is(err, pgx.ErrNoRows) {
			return invalid
		}
		if err != nil {
			return err
		}
		if revoked != nil {
			reuse = true
			_, err := tx.Exec(ctx, `UPDATE sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL`, uid)
			if err != nil {
				return err
			}
			_, err = tx.Exec(ctx, `INSERT INTO audit_logs (actor_user_id, action, target_type, target_id) VALUES ($1,'auth.refresh_reuse_detected','session',$2)`, uid, sid)
			return err
		}
		if !s.now().Before(exp) {
			return invalid
		}
		if _, err := tx.Exec(ctx, `UPDATE sessions SET revoked_at=now() WHERE id=$1`, sid); err != nil {
			return err
		}
		var u User
		if err := tx.QueryRow(ctx, `SELECT id, email, display_name, role, plan, status, created_at FROM users WHERE id=$1`, uid).
			Scan(&u.ID, &u.Email, &u.DisplayName, &u.Role, &u.Plan, &u.Status, &u.CreatedAt); err != nil {
			return err
		}
		if u.Status != "active" {
			return invalid
		}
		out, err = s.newSession(ctx, tx, u, ua, ip)
		return err
	})
	if reuse {
		return nil, invalid
	}
	return out, err
}

// Logout revokes the session owning the refresh token.
func (s *Service) Logout(ctx context.Context, userID, sessionID string) error {
	_, err := s.DB.Exec(ctx, `UPDATE sessions SET revoked_at=now() WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL`, sessionID, userID)
	return err
}

// GetUser loads a user.
func (s *Service) GetUser(ctx context.Context, id string) (*User, error) {
	var u User
	err := s.DB.QueryRow(ctx, `SELECT id, email, display_name, role, plan, status, created_at FROM users WHERE id=$1 AND status <> 'deleted'`, id).
		Scan(&u.ID, &u.Email, &u.DisplayName, &u.Role, &u.Plan, &u.Status, &u.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, httpx.ErrNotFound
	}
	return &u, err
}

// DeleteAccount erases personal data: conversations, devices, sessions and
// API keys are removed, workers revoked, and the email scrubbed. The ledger
// is retained (append-only financial record) but no longer linked to an
// identifiable email.
func (s *Service) DeleteAccount(ctx context.Context, userID string) error {
	return pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		stmts := []string{
			`DELETE FROM conversations WHERE user_id=$1`,
			`DELETE FROM sessions WHERE user_id=$1`,
			`UPDATE api_keys SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL`,
			`UPDATE workers SET status='revoked', revoked_at=now(), accepting=false WHERE owner_user_id=$1`,
			`DELETE FROM devices WHERE user_id=$1`,
			`UPDATE inference_jobs SET request='{"redacted":true}', output_text='' WHERE user_id=$1`,
			`DELETE FROM job_events WHERE job_id IN (SELECT id FROM inference_jobs WHERE user_id=$1)`,
			`UPDATE users SET status='deleted', deleted_at=now(), email='deleted+' || id || '@invalid', display_name='', password_hash='!' WHERE id=$1`,
			`INSERT INTO audit_logs (actor_user_id, action, target_type, target_id) VALUES ($1::uuid,'user.account_deleted','user',$1::uuid::text)`,
		}
		for _, q := range stmts {
			if _, err := tx.Exec(ctx, q, userID); err != nil {
				return err
			}
		}
		return nil
	})
}

// Principal identifies the caller of a request.
type Principal struct {
	UserID    string
	Role      string
	SessionID string
	APIKeyID  string // set when authenticated by API key
	RateLimit int    // per-minute limit for API keys
}

type ctxKey struct{}

// FromContext returns the authenticated principal or nil.
func FromContext(ctx context.Context) *Principal {
	p, _ := ctx.Value(ctxKey{}).(*Principal)
	return p
}

// WithPrincipal stores a principal in a context.
func WithPrincipal(ctx context.Context, p *Principal) context.Context {
	return context.WithValue(ctx, ctxKey{}, p)
}

// Authenticate resolves a bearer credential: an access token or an API key.
func (s *Service) Authenticate(ctx context.Context, header string) (*Principal, error) {
	tok, ok := strings.CutPrefix(header, "Bearer ")
	if !ok || tok == "" {
		return nil, httpx.ErrUnauthorized
	}
	if strings.HasPrefix(tok, APIKeyPrefix) {
		return s.authenticateAPIKey(ctx, tok)
	}
	c, err := ParseAccessToken(s.Secret, tok, s.now())
	if errors.Is(err, ErrTokenExpired) {
		return nil, httpx.E(401, "token_expired", "access token expired; refresh it")
	}
	if err != nil {
		return nil, httpx.ErrUnauthorized
	}
	return &Principal{UserID: c.Sub, Role: c.Role, SessionID: c.Sid}, nil
}

// Require wraps a handler with authentication. If admin is true the caller
// must hold the admin role (re-checked against the database, not the token).
func (s *Service) Require(admin bool, allowAPIKey bool, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		p, err := s.Authenticate(r.Context(), r.Header.Get("Authorization"))
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		if p.APIKeyID != "" && !allowAPIKey {
			httpx.WriteError(w, r, httpx.E(403, "api_key_not_allowed", "this endpoint requires a user session, not an API key"))
			return
		}
		var status, role string
		if err := s.DB.QueryRow(r.Context(), `SELECT status, role FROM users WHERE id=$1`, p.UserID).Scan(&status, &role); err != nil || status != "active" {
			httpx.WriteError(w, r, httpx.ErrUnauthorized)
			return
		}
		if p.SessionID != "" {
			var revoked bool
			if err := s.DB.QueryRow(r.Context(), `SELECT revoked_at IS NOT NULL FROM sessions WHERE id=$1`, p.SessionID).Scan(&revoked); err != nil || revoked {
				httpx.WriteError(w, r, httpx.E(401, "session_revoked", "this session has been signed out"))
				return
			}
		}
		p.Role = role
		if admin && role != "admin" {
			httpx.WriteError(w, r, httpx.ErrForbidden)
			return
		}
		next(w, r.WithContext(WithPrincipal(r.Context(), p)))
	}
}
