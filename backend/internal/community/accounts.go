package community

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/collective-ai/collective/backend/internal/httpx"
	cp "github.com/collective-ai/collective/network/community"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// ErrHandleTaken is returned when another key already holds a username on
// this relay.
var ErrHandleTaken = httpx.E(409, "handle_taken", "that username is taken")

// claimHandle runs inside store before an account event is inserted. It
// reports replaced=true when the event is already stored or the author
// already has a newer account event (the incoming one is then kept only as
// a tombstone, or dropped as a duplicate). Otherwise it retires
// the author's older account events and checks the username is free.
func claimHandle(ctx context.Context, tx pgx.Tx, e cp.Event) (replaced bool, err error) {
	// The same event again (a retry, or sync bringing it back) changes
	// nothing; without this check it would retire its own stored copy.
	var seen bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM community_events WHERE id=$1)`, e.ID).Scan(&seen); err != nil || seen {
		return seen, err
	}
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM community_events WHERE kind='account' AND pubkey=$1 AND NOT deleted
		AND (created_at > $2 OR (created_at = $2 AND id > $3)))`, e.PubKey, e.CreatedAt, e.ID).Scan(&replaced); err != nil || replaced {
		return replaced, err
	}
	if _, err := tx.Exec(ctx, `UPDATE community_events SET content='', deleted=true WHERE kind='account' AND pubkey=$1 AND NOT deleted`, e.PubKey); err != nil {
		return false, err
	}
	var taken bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM community_events WHERE kind='account' AND channel=$1 AND pubkey<>$2 AND NOT deleted)`,
		e.Channel, e.PubKey).Scan(&taken); err != nil {
		return false, err
	}
	if taken {
		return false, ErrHandleTaken
	}
	return false, nil
}

// isUniqueViolation reports a lost race for a username.
func isUniqueViolation(err error) bool {
	var pg *pgconn.PgError
	return errors.As(err, &pg) && pg.Code == "23505"
}

// Accounts returns the live account event for a username, or the newest
// one of a key. Clients try to open each one with the password; only the
// right one decrypts.
func (s *Service) Accounts(ctx context.Context, handle, pubkey string) ([]cp.Event, error) {
	if handle != "" {
		return s.query(ctx, `SELECT `+eventCols+` FROM community_events WHERE kind='account' AND channel=$1 AND NOT deleted LIMIT 5`, handle)
	}
	return s.query(ctx, `SELECT `+eventCols+` FROM community_events WHERE kind='account' AND pubkey=$1 AND NOT deleted
		ORDER BY created_at DESC LIMIT 1`, pubkey)
}

// Prekeys returns the newest live prekey of each of a key's devices (at
// most cp.MaxDMKeys, most recently published first). Expired ones are left
// out; a device removed by its owner is gone through a delete event.
func (s *Service) Prekeys(ctx context.Context, pubkey string) ([]cp.Event, error) {
	evs, err := s.query(ctx, `SELECT `+eventCols+` FROM (
		SELECT DISTINCT ON (channel) * FROM community_events WHERE kind='prekey' AND pubkey=$1 AND NOT deleted
		ORDER BY channel, created_at DESC) p ORDER BY created_at DESC LIMIT 64`, pubkey)
	if err != nil {
		return nil, err
	}
	now := s.now().Unix()
	out := make([]cp.Event, 0, len(evs))
	for _, e := range evs {
		var p cp.Prekey
		if json.Unmarshal([]byte(e.Content), &p) == nil && p.Expires > now && len(out) < cp.MaxDMKeys {
			out = append(out, e)
		}
	}
	return out, nil
}
