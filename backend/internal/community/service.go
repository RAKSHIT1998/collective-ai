// Package community is the coordinator's community relay: it stores signed
// community events, serves them to the app, and exchanges them with other
// coordinators (see mesh.go). Every event is verified against its author's
// signature on arrival, whether it came from a user or another relay.
package community

import (
	"context"
	"crypto/ed25519"
	"errors"
	"strings"
	"time"

	"github.com/collective-ai/collective/backend/internal/httpx"
	cp "github.com/collective-ai/collective/network/community"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// DefaultChannels are always listed, even when empty.
var DefaultChannels = []string{"general", "help", "models", "contributors", "show-and-tell"}

// Publisher forwards accepted events and purges to other relays.
type Publisher interface {
	PublishEvent(ctx context.Context, e cp.Event)
	PublishPurge(ctx context.Context, sp cp.SignedPurge)
}

// Service is the relay.
type Service struct {
	DB     *pgxpool.Pool
	NetKey ed25519.PrivateKey // network signing key, signs purges (coordinators only)
	// NetPub, on an independent relay, is the network key whose purges it
	// follows; nil (with no NetKey) means it applies only its own removals.
	NetPub  ed25519.PublicKey
	Mesh    Publisher // nil when the p2p layer is off
	Now     func() time.Time
	OnEvent func(e cp.Event) // optional: live notifications
}

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

// netPub is the network moderation key purges must be signed with, or nil
// when this relay doesn't follow network moderation.
func (s *Service) netPub() ed25519.PublicKey {
	if s.NetPub != nil {
		return s.NetPub
	}
	if s.NetKey != nil {
		return s.NetKey.Public().(ed25519.PublicKey)
	}
	return nil
}

var (
	ErrNoModeration = httpx.E(409, "no_moderation_key", "this relay doesn't follow network moderation")
	ErrNotBound     = httpx.E(403, "community_key_not_bound", "this community key is not linked to your account on this coordinator")
	ErrBadBinding   = httpx.E(400, "invalid_binding", "the key binding proof is invalid")
	ErrKeyTaken     = httpx.E(409, "community_key_taken", "this community key is linked to another account")
	ErrRemoved      = httpx.E(410, "removed", "this content was removed from the network")
	ErrNotAuthor    = httpx.E(403, "not_author", "you can only delete your own posts")
)

// BindKey links a community key to an account after checking the proof.
func (s *Service) BindKey(ctx context.Context, userID, pubkey, proof string) error {
	if !cp.VerifyBinding(pubkey, userID, proof) {
		return ErrBadBinding
	}
	if purged, err := s.purged(ctx, s.DB, "", pubkey); err != nil {
		return err
	} else if purged {
		return ErrRemoved
	}
	tag, err := s.DB.Exec(ctx, `INSERT INTO community_keys (pubkey, user_id) VALUES ($1,$2)
		ON CONFLICT (pubkey) DO UPDATE SET pubkey=EXCLUDED.pubkey WHERE community_keys.user_id=$2::uuid`, pubkey, userID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrKeyTaken
	}
	return nil
}

// Keys returns the community keys bound to a user.
func (s *Service) Keys(ctx context.Context, userID string) ([]string, error) {
	rows, err := s.DB.Query(ctx, `SELECT pubkey FROM community_keys WHERE user_id=$1 ORDER BY created_at`, userID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

// Submit accepts an event from a signed-in user: the event's key must be
// bound to that user here. Accepted events are forwarded to other relays.
func (s *Service) Submit(ctx context.Context, userID string, e cp.Event) (bool, error) {
	var owner string
	err := s.DB.QueryRow(ctx, `SELECT user_id::text FROM community_keys WHERE pubkey=$1`, e.PubKey).Scan(&owner)
	if errors.Is(err, pgx.ErrNoRows) || owner != userID {
		return false, ErrNotBound
	} else if err != nil {
		return false, err
	}
	if err := cp.Validate(e, s.now()); err != nil {
		return false, httpx.Invalid("event", err.Error())
	}
	if e.Kind == cp.KindDelete {
		var author string
		err := s.DB.QueryRow(ctx, `SELECT pubkey FROM community_events WHERE id=$1`, e.Content).Scan(&author)
		if err == nil && author != e.PubKey {
			return false, ErrNotAuthor
		} else if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return false, err
		}
	}
	stored, err := s.store(ctx, e, "local")
	if err != nil {
		return false, err
	}
	if stored && s.Mesh != nil {
		s.Mesh.PublishEvent(ctx, e)
	}
	return stored, nil
}

// Ingest stores an event received from another relay after verifying it.
func (s *Service) Ingest(ctx context.Context, e cp.Event, origin string) (bool, error) {
	if err := cp.Validate(e, s.now()); err != nil {
		return false, err
	}
	return s.store(ctx, e, origin)
}

// store inserts an event idempotently and applies deletions. It returns
// false for duplicates and for events that were removed from the network.
func (s *Service) store(ctx context.Context, e cp.Event, origin string) (bool, error) {
	var stored bool
	err := pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		if p, err := s.purged(ctx, tx, e.ID, e.PubKey); err != nil || p {
			return err
		}
		if err := s.checkPrediction(ctx, tx, e); err != nil {
			return err
		}
		content, deleted := e.Content, false
		if e.Kind != cp.KindDelete && e.Kind != cp.KindPredict && e.Kind != cp.KindBet && e.Kind != cp.KindResolve && e.Kind != cp.KindTrade {
			// A deletion can arrive before the event it deletes (sync order).
			var n int
			if err := tx.QueryRow(ctx, `SELECT count(*) FROM community_events WHERE kind='delete' AND content=$1 AND pubkey=$2`, e.ID, e.PubKey).Scan(&n); err != nil {
				return err
			}
			if n > 0 {
				content, deleted = "", true
			}
		}
		if e.Kind == cp.KindAccount && !deleted {
			replaced, err := claimHandle(ctx, tx, e)
			if err != nil {
				return err
			}
			if replaced {
				content, deleted = "", true // the author already has a newer account event
			}
		}
		tag, err := tx.Exec(ctx, `INSERT INTO community_events (id, pubkey, kind, channel, recipient, reply_to, content, sig, created_at, origin, deleted)
			VALUES ($1,$2,$3,NULLIF($4,''),NULLIF($5,''),NULLIF($6,''),$7,$8,$9,$10,$11) ON CONFLICT (id) DO NOTHING`,
			e.ID, e.PubKey, e.Kind, e.Channel, e.Recipient, e.ReplyTo, content, e.Sig, e.CreatedAt, origin, deleted)
		if err != nil {
			return err
		}
		stored = tag.RowsAffected() == 1
		if stored && !deleted {
			if err := indexEvent(ctx, tx, e); err != nil {
				return err
			}
		}
		if stored && e.Kind == cp.KindDelete {
			// Only the author's own event is deleted; its text and images are wiped.
			if err := removePostImages(ctx, tx, `id=$1 AND pubkey=$2`, e.Content, e.PubKey); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `DELETE FROM community_hashtags WHERE event_id=$1`, e.Content); err != nil {
				return err
			}
			_, err = tx.Exec(ctx, `UPDATE community_events SET content='', deleted=true WHERE id=$1 AND pubkey=$2 AND kind<>'delete'`, e.Content, e.PubKey)
		}
		return err
	})
	if isUniqueViolation(err) && e.Kind == cp.KindAccount {
		err = ErrHandleTaken
	}
	if err == nil && stored && s.OnEvent != nil {
		s.OnEvent(e)
	}
	return stored, err
}

func (s *Service) purged(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, id, pubkey string) (bool, error) {
	var n int
	err := q.QueryRow(ctx, `SELECT (SELECT count(*) FROM community_purges WHERE (event_id=$1::text AND $1::text<>'') OR (pubkey=$2::text AND $2::text<>''))
		+ (SELECT count(*) FROM community_local_blocks WHERE (event_id=$1::text AND $1::text<>'') OR (pubkey=$2::text AND $2::text<>''))`, id, pubkey).Scan(&n)
	return n > 0, err
}

// Purge removes an event or every event by an author across the network:
// it is signed with the network key, applied here and forwarded.
func (s *Service) Purge(ctx context.Context, p cp.Purge) error {
	p.IssuedAt = s.now().Unix()
	sp, err := cp.SignPurge(s.NetKey, p)
	if err != nil {
		return err
	}
	if _, err := s.ApplyPurge(ctx, sp); err != nil {
		return err
	}
	if s.Mesh != nil {
		s.Mesh.PublishPurge(ctx, sp)
	}
	return nil
}

// ApplyPurge verifies a network-signed purge and deletes what it names.
func (s *Service) ApplyPurge(ctx context.Context, sp cp.SignedPurge) (bool, error) {
	pub := s.netPub()
	if pub == nil {
		return false, ErrNoModeration
	}
	p, err := cp.VerifyPurge(pub, sp)
	if err != nil {
		return false, err
	}
	var applied bool
	err = pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `INSERT INTO community_purges (event_id, pubkey, reason, payload, signature, issued_at)
			VALUES (NULLIF($1::text,''),NULLIF($2::text,''),$3,$4,$5,to_timestamp($6::bigint)) ON CONFLICT (signature) DO NOTHING`,
			p.EventID, p.PubKey, p.Reason, sp.Payload, sp.Signature, p.IssuedAt)
		if err != nil || tag.RowsAffected() == 0 {
			return err
		}
		applied = true
		return removeContent(ctx, tx, p.EventID, p.PubKey)
	})
	return applied, err
}

// removeContent deletes one event, or everything a key published.
func removeContent(ctx context.Context, tx pgx.Tx, eventID, pubkey string) error {
	if eventID != "" {
		if err := removePostImages(ctx, tx, `id=$1`, eventID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `DELETE FROM community_events WHERE id=$1`, eventID); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `UPDATE community_reports SET status='removed' WHERE event_id=$1 AND status='open'`, eventID)
		return err
	}
	if err := removePostImages(ctx, tx, `pubkey=$1`, pubkey); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM community_follows WHERE follower=$1 OR followee=$1`, pubkey); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM community_events WHERE pubkey=$1`, pubkey); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, `DELETE FROM community_keys WHERE pubkey=$1`, pubkey)
	return err
}

// RemoveLocal is a relay operator's own removal: it deletes an event (or
// everything a key published) from this relay and stops it coming back
// through sync. It is not signed or sent to other relays: each operator
// decides what their relay carries.
func (s *Service) RemoveLocal(ctx context.Context, eventID, pubkey, reason string) error {
	if (eventID == "") == (pubkey == "") {
		return httpx.Invalid("target", "give exactly one of an event id or a public key")
	}
	if eventID != "" && !cp.IsID(eventID) || pubkey != "" && !cp.IsPubKey(pubkey) {
		return httpx.Invalid("target", "not an event id or public key")
	}
	return pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `INSERT INTO community_local_blocks (event_id, pubkey, reason) VALUES (NULLIF($1,''), NULLIF($2,''), $3)`,
			eventID, pubkey, reason); err != nil {
			return err
		}
		return removeContent(ctx, tx, eventID, pubkey)
	})
}

// PurgeUser removes everything a user published, network-wide (account deletion).
func (s *Service) PurgeUser(ctx context.Context, userID string) error {
	keys, err := s.Keys(ctx, userID)
	if err != nil {
		return err
	}
	for _, k := range keys {
		if err := s.Purge(ctx, cp.Purge{PubKey: k, Reason: "account deleted"}); err != nil {
			return err
		}
	}
	// Everything they uploaded here, including DM image ciphertext, and
	// their key backup.
	if _, err := s.DB.Exec(ctx, `DELETE FROM community_blobs WHERE uploader=$1::uuid`, userID); err != nil {
		return err
	}
	return s.DeleteBackup(ctx, userID)
}

// Channel is a channel with recent activity.
type Channel struct {
	Name     string `json:"name"`
	Posts30d int64  `json:"posts_30d"`
	LastPost int64  `json:"last_post_at"`
}

// Channels lists default channels and those active in the last 30 days.
func (s *Service) Channels(ctx context.Context) ([]Channel, error) {
	rows, err := s.DB.Query(ctx, `SELECT channel, count(*), max(created_at) FROM community_events
		WHERE kind='post' AND NOT deleted AND channel IS NOT NULL AND created_at > $1 GROUP BY channel ORDER BY count(*) DESC LIMIT 100`,
		s.now().Add(-30*24*time.Hour).Unix())
	if err != nil {
		return nil, err
	}
	active, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (Channel, error) {
		var c Channel
		return c, r.Scan(&c.Name, &c.Posts30d, &c.LastPost)
	})
	if err != nil {
		return nil, err
	}
	seen := map[string]bool{}
	out := []Channel{}
	for _, c := range active {
		seen[c.Name] = true
	}
	for _, d := range DefaultChannels {
		if !seen[d] {
			out = append(out, Channel{Name: d})
		}
	}
	return append(active, out...), nil
}

const eventCols = `id, pubkey, created_at, kind, COALESCE(channel,''), COALESCE(recipient,''), COALESCE(reply_to,''), content, sig`

func scanEvent(r pgx.CollectableRow) (cp.Event, error) {
	var e cp.Event
	return e, r.Scan(&e.ID, &e.PubKey, &e.CreatedAt, &e.Kind, &e.Channel, &e.Recipient, &e.ReplyTo, &e.Content, &e.Sig)
}

// ChannelPosts returns a channel's posts, newest first, before a timestamp.
func (s *Service) ChannelPosts(ctx context.Context, channel string, before int64, limit int) ([]cp.Event, error) {
	if before <= 0 {
		before = 1 << 62
	}
	rows, err := s.DB.Query(ctx, `SELECT `+eventCols+` FROM community_events
		WHERE kind='post' AND channel=$1 AND NOT deleted AND created_at < $2 ORDER BY created_at DESC, id LIMIT $3`, channel, before, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, scanEvent)
}

// DMs returns encrypted direct messages to or from the user's keys after a
// local sequence cursor, oldest first. The relay cannot read them.
func (s *Service) DMs(ctx context.Context, userID string, after int64, limit int) ([]cp.Event, int64, error) {
	rows, err := s.DB.Query(ctx, `SELECT `+eventCols+`, seq FROM community_events e
		WHERE e.kind='dm' AND NOT e.deleted AND e.seq > $2 AND (e.recipient IN (SELECT pubkey FROM community_keys WHERE user_id=$1)
		   OR e.pubkey IN (SELECT pubkey FROM community_keys WHERE user_id=$1))
		ORDER BY e.seq LIMIT $3`, userID, after, limit)
	if err != nil {
		return nil, after, err
	}
	cursor := after
	evs, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (cp.Event, error) {
		var e cp.Event
		var seq int64
		err := r.Scan(&e.ID, &e.PubKey, &e.CreatedAt, &e.Kind, &e.Channel, &e.Recipient, &e.ReplyTo, &e.Content, &e.Sig, &seq)
		cursor = max(cursor, seq)
		return e, err
	})
	return evs, cursor, err
}

// Profiles returns the latest signed profile for each requested key, or the
// profiles whose name matches q.
func (s *Service) Profiles(ctx context.Context, pubkeys []string, q string, limit int) ([]cp.Event, error) {
	var rows pgx.Rows
	var err error
	if q = strings.TrimSpace(q); q != "" {
		rows, err = s.DB.Query(ctx, `SELECT `+eventCols+` FROM (
			SELECT DISTINCT ON (pubkey) * FROM community_events WHERE kind='profile' AND NOT deleted ORDER BY pubkey, created_at DESC) p
			WHERE (content::jsonb->>'name') ILIKE '%' || $1 || '%' ORDER BY created_at DESC LIMIT $2`, escapeLike(q), limit)
	} else {
		rows, err = s.DB.Query(ctx, `SELECT DISTINCT ON (pubkey) `+eventCols+` FROM community_events
			WHERE kind='profile' AND NOT deleted AND pubkey = ANY($1) ORDER BY pubkey, created_at DESC`, pubkeys)
	}
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, scanEvent)
}

func escapeLike(s string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(s)
}

// Report records a user's report of an event for moderators.
func (s *Service) Report(ctx context.Context, userID, eventID, reason string) error {
	reason = strings.TrimSpace(reason)
	if reason == "" || len(reason) > 500 {
		return httpx.Invalid("reason", "give a reason of up to 500 characters")
	}
	var n int
	if err := s.DB.QueryRow(ctx, `SELECT count(*) FROM community_events WHERE id=$1`, eventID).Scan(&n); err != nil {
		return err
	}
	if n == 0 {
		return httpx.E(404, "not_found", "event not found")
	}
	_, err := s.DB.Exec(ctx, `INSERT INTO community_reports (event_id, reporter_id, reason) VALUES ($1,$2,$3)
		ON CONFLICT (event_id, reporter_id) DO NOTHING`, eventID, userID, reason)
	return err
}

// Report is an open report with the reported event, for moderators.
type ReportRow struct {
	ID        int64     `json:"id"`
	EventID   string    `json:"event_id"`
	Reason    string    `json:"reason"`
	Status    string    `json:"status"`
	CreatedAt time.Time `json:"created_at"`
	Reports   int64     `json:"reports_for_event"`
	Event     *cp.Event `json:"event"`
}

// Reports lists reports by status (default open), newest first.
func (s *Service) Reports(ctx context.Context, status string, limit int) ([]ReportRow, error) {
	if status == "" {
		status = "open"
	}
	rows, err := s.DB.Query(ctx, `SELECT r.id, r.event_id, r.reason, r.status, r.created_at,
		(SELECT count(*) FROM community_reports x WHERE x.event_id=r.event_id),
		e.id, e.pubkey, e.created_at, e.kind, COALESCE(e.channel,''), COALESCE(e.recipient,''), COALESCE(e.reply_to,''), e.content, e.sig
		FROM community_reports r LEFT JOIN community_events e ON e.id=r.event_id
		WHERE r.status=$1 ORDER BY r.created_at DESC LIMIT $2`, status, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (ReportRow, error) {
		var x ReportRow
		var id, pub, kind, ch, rc, rt, content, sig *string
		var created *int64
		err := r.Scan(&x.ID, &x.EventID, &x.Reason, &x.Status, &x.CreatedAt, &x.Reports, &id, &pub, &created, &kind, &ch, &rc, &rt, &content, &sig)
		if id != nil {
			x.Event = &cp.Event{ID: *id, PubKey: *pub, CreatedAt: *created, Kind: *kind, Channel: *ch, Recipient: *rc, ReplyTo: *rt, Content: *content, Sig: *sig}
			if x.Event.Kind == cp.KindDM {
				x.Event.Content = "" // ciphertext is useless to a moderator
			}
		}
		return x, err
	})
}

// DismissReports closes the open reports for an event without removing it.
func (s *Service) DismissReports(ctx context.Context, eventID string) error {
	_, err := s.DB.Exec(ctx, `UPDATE community_reports SET status='dismissed' WHERE event_id=$1 AND status='open'`, eventID)
	return err
}

// --- relay sync ---

// SyncPage is what one relay sends another on request.
type SyncPage struct {
	Events      []cp.Event       `json:"events"`
	EventCursor int64            `json:"event_cursor"`
	Purges      []cp.SignedPurge `json:"purges"`
	PurgeCursor int64            `json:"purge_cursor"`
}

// Since returns this relay's events and purges after the given cursors.
// Deleted events are not sent (their delete events are).
func (s *Service) Since(ctx context.Context, afterEvent, afterPurge int64, limit int) (SyncPage, error) {
	page := SyncPage{EventCursor: afterEvent, PurgeCursor: afterPurge, Events: []cp.Event{}, Purges: []cp.SignedPurge{}}
	rows, err := s.DB.Query(ctx, `SELECT `+eventCols+`, seq, deleted FROM community_events WHERE seq > $1 ORDER BY seq LIMIT $2`, afterEvent, limit)
	if err != nil {
		return page, err
	}
	for rows.Next() {
		var e cp.Event
		var seq int64
		var deleted bool
		if err := rows.Scan(&e.ID, &e.PubKey, &e.CreatedAt, &e.Kind, &e.Channel, &e.Recipient, &e.ReplyTo, &e.Content, &e.Sig, &seq, &deleted); err != nil {
			rows.Close()
			return page, err
		}
		page.EventCursor = seq
		if !deleted {
			page.Events = append(page.Events, e)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return page, err
	}
	prow, err := s.DB.Query(ctx, `SELECT seq, payload, signature FROM community_purges WHERE seq > $1 ORDER BY seq LIMIT $2`, afterPurge, limit)
	if err != nil {
		return page, err
	}
	defer prow.Close()
	for prow.Next() {
		var sp cp.SignedPurge
		if err := prow.Scan(&page.PurgeCursor, &sp.Payload, &sp.Signature); err != nil {
			return page, err
		}
		page.Purges = append(page.Purges, sp)
	}
	return page, prow.Err()
}

// ApplyPage ingests a page received from another relay. Invalid events are
// skipped (and counted), never stored.
func (s *Service) ApplyPage(ctx context.Context, page SyncPage, origin string) (stored, rejected int, err error) {
	for _, sp := range page.Purges {
		if s.netPub() == nil {
			break // this relay doesn't follow network moderation
		}
		if _, err := s.ApplyPurge(ctx, sp); err != nil {
			rejected++
		}
	}
	for _, e := range page.Events {
		ok, err := s.Ingest(ctx, e, origin)
		switch {
		case errors.Is(err, cp.ErrInvalid), errors.Is(err, ErrHandleTaken):
			rejected++
		case err != nil:
			return stored, rejected, err
		case ok:
			stored++
		}
	}
	return stored, rejected, nil
}
