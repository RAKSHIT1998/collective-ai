package community

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	cp "github.com/collective-ai/collective/network/community"
	"github.com/jackc/pgx/v5"
)

// indexEvent maintains the lookup tables for a newly stored event: hashtags
// for posts, and the follow graph from an author's latest follow list.
func indexEvent(ctx context.Context, tx pgx.Tx, e cp.Event) error {
	switch e.Kind {
	case cp.KindPost:
		for _, t := range cp.Hashtags(e.Content) {
			if _, err := tx.Exec(ctx, `INSERT INTO community_hashtags (tag, event_id, created_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
				t, e.ID, e.CreatedAt); err != nil {
				return err
			}
		}
	case cp.KindFollow:
		// Only the newest follow list counts (ties broken by id).
		var newer bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM community_events WHERE kind='follow' AND pubkey=$1 AND id<>$2
			AND (created_at > $3 OR (created_at = $3 AND id > $2)))`, e.PubKey, e.ID, e.CreatedAt).Scan(&newer); err != nil || newer {
			return err
		}
		var keys []string
		_ = json.Unmarshal([]byte(e.Content), &keys)
		if _, err := tx.Exec(ctx, `DELETE FROM community_follows WHERE follower=$1`, e.PubKey); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO community_follows (follower, followee) SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING`,
			e.PubKey, keys); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) query(ctx context.Context, sql string, args ...any) ([]cp.Event, error) {
	rows, err := s.DB.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, scanEvent)
}

func beforeOr(before int64) int64 {
	if before <= 0 {
		return 1 << 62
	}
	return before
}

// Feed is the timeline of the given authors: their posts (any channel or
// their own timeline) and reposts, newest first.
func (s *Service) Feed(ctx context.Context, authors []string, before int64, limit int) ([]cp.Event, error) {
	return s.query(ctx, `SELECT `+eventCols+` FROM community_events
		WHERE kind IN ('post','repost') AND pubkey = ANY($1) AND NOT deleted AND created_at < $2
		ORDER BY created_at DESC, id LIMIT $3`, authors, beforeOr(before), limit)
}

// Explore is the newest public posts and reposts from everyone.
func (s *Service) Explore(ctx context.Context, before int64, limit int) ([]cp.Event, error) {
	return s.query(ctx, `SELECT `+eventCols+` FROM community_events
		WHERE kind IN ('post','repost') AND NOT deleted AND created_at < $1 ORDER BY created_at DESC, id LIMIT $2`, beforeOr(before), limit)
}

// Tagged is the newest posts carrying #tag.
func (s *Service) Tagged(ctx context.Context, tag string, before int64, limit int) ([]cp.Event, error) {
	return s.query(ctx, `SELECT `+eventCols+` FROM community_events WHERE id IN (SELECT event_id FROM community_hashtags WHERE tag=$1)
		AND NOT deleted AND created_at < $2 ORDER BY created_at DESC, id LIMIT $3`, tag, beforeOr(before), limit)
}

// TrendingTags lists the most used hashtags of the last day.
func (s *Service) TrendingTags(ctx context.Context, limit int) ([]map[string]any, error) {
	rows, err := s.DB.Query(ctx, `SELECT tag, count(*) FROM community_hashtags WHERE created_at > $1 GROUP BY tag ORDER BY 2 DESC, 1 LIMIT $2`,
		s.now().Add(-24*time.Hour).Unix(), limit)
	if err != nil {
		return nil, err
	}
	out := []map[string]any{}
	for rows.Next() {
		var t string
		var n int64
		if err := rows.Scan(&t, &n); err != nil {
			rows.Close()
			return nil, err
		}
		out = append(out, map[string]any{"tag": t, "posts": n})
	}
	rows.Close()
	return out, rows.Err()
}

// EventsByID returns stored, undeleted events (for repost and reply targets).
func (s *Service) EventsByID(ctx context.Context, ids []string) ([]cp.Event, error) {
	return s.query(ctx, `SELECT `+eventCols+` FROM community_events WHERE id = ANY($1) AND NOT deleted AND kind IN ('post','repost','story')`, ids)
}

// Replies to an event, oldest first.
func (s *Service) Replies(ctx context.Context, id string, limit int) ([]cp.Event, error) {
	return s.query(ctx, `SELECT `+eventCols+` FROM community_events WHERE kind='post' AND reply_to=$1 AND NOT deleted
		ORDER BY created_at, id LIMIT $2`, id, limit)
}

// Stats are the public counts for an event, plus what viewer did.
type Stats struct {
	Reactions map[string]int `json:"reactions"`
	Reposts   int            `json:"reposts"`
	Replies   int            `json:"replies"`
	// Mine: the viewer's reaction and repost event ids, so they can undo them.
	MyReaction string `json:"my_reaction,omitempty"`
	MyRepost   string `json:"my_repost,omitempty"`
}

// EventStats counts reactions (by emoji), reposts and replies for ids.
func (s *Service) EventStats(ctx context.Context, ids []string, viewer string) (map[string]*Stats, error) {
	out := map[string]*Stats{}
	for _, id := range ids {
		out[id] = &Stats{Reactions: map[string]int{}}
	}
	rows, err := s.DB.Query(ctx, `SELECT reply_to, kind, CASE WHEN kind='reaction' THEN content ELSE '' END, count(*), max(CASE WHEN pubkey=$2 THEN id END)
		FROM community_events WHERE reply_to = ANY($1) AND NOT deleted AND kind IN ('reaction','repost','post')
		GROUP BY reply_to, kind, CASE WHEN kind='reaction' THEN content ELSE '' END`, ids, viewer)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var to, kind, content string
		var n int
		var mine *string
		if err := rows.Scan(&to, &kind, &content, &n, &mine); err != nil {
			return nil, err
		}
		st := out[to]
		if st == nil {
			continue
		}
		switch kind {
		case cp.KindReaction:
			st.Reactions[content] += n
			if mine != nil {
				st.MyReaction = *mine
			}
		case cp.KindRepost:
			st.Reposts += n
			if mine != nil {
				st.MyRepost = *mine
			}
		case cp.KindPost:
			st.Replies += n
		}
	}
	return out, rows.Err()
}

// FollowInfo is someone's follow graph as this relay knows it.
type FollowInfo struct {
	Following []string `json:"following"`
	Followers int      `json:"followers"`
}

func (s *Service) Follows(ctx context.Context, pubkey string) (FollowInfo, error) {
	fi := FollowInfo{Following: []string{}}
	rows, err := s.DB.Query(ctx, `SELECT followee FROM community_follows WHERE follower=$1`, pubkey)
	if err != nil {
		return fi, err
	}
	for rows.Next() {
		var k string
		if err := rows.Scan(&k); err != nil {
			rows.Close()
			return fi, err
		}
		fi.Following = append(fi.Following, k)
	}
	rows.Close()
	err = s.DB.QueryRow(ctx, `SELECT count(*) FROM community_follows WHERE followee=$1`, pubkey).Scan(&fi.Followers)
	return fi, err
}

// LatestFollowList returns the author's newest signed follow event, if any,
// so a client can extend it without losing entries.
func (s *Service) LatestFollowList(ctx context.Context, pubkey string) ([]cp.Event, error) {
	return s.query(ctx, `SELECT `+eventCols+` FROM community_events WHERE kind='follow' AND pubkey=$1 AND NOT deleted
		ORDER BY created_at DESC, id DESC LIMIT 1`, pubkey)
}

// Stories returns the live stories of the given authors (or everyone when
// authors is empty), oldest first.
func (s *Service) Stories(ctx context.Context, authors []string, limit int) ([]cp.Event, error) {
	since := s.now().Add(-cp.StoryTTL).Unix()
	if len(authors) == 0 {
		return s.query(ctx, `SELECT `+eventCols+` FROM community_events WHERE kind='story' AND NOT deleted AND created_at > $1
			ORDER BY created_at LIMIT $2`, since, limit)
	}
	return s.query(ctx, `SELECT `+eventCols+` FROM community_events WHERE kind='story' AND NOT deleted AND created_at > $1
		AND pubkey = ANY($2) ORDER BY created_at LIMIT $3`, since, authors, limit)
}

// GroupMessages returns a group's encrypted messages after a local cursor.
// Anyone can fetch them: only members hold the key.
func (s *Service) GroupMessages(ctx context.Context, group string, after int64, limit int) ([]cp.Event, int64, error) {
	rows, err := s.DB.Query(ctx, `SELECT `+eventCols+`, seq FROM community_events WHERE kind='gmsg' AND channel=$1 AND NOT deleted AND seq > $2
		ORDER BY seq LIMIT $3`, group, after, limit)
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

// Discover lists opt-in discovery cards (latest profile of each person who
// has one), newest first, optionally for one intent.
func (s *Service) Discover(ctx context.Context, intent string, limit int) ([]cp.Event, error) {
	return s.query(ctx, `SELECT `+eventCols+` FROM (
		SELECT DISTINCT ON (pubkey) * FROM community_events WHERE kind='profile' AND NOT deleted ORDER BY pubkey, created_at DESC) p
		WHERE content::jsonb ? 'discover' AND ($1 = '' OR content::jsonb->'discover'->>'intent' = $1)
		ORDER BY created_at DESC LIMIT $2`, intent, limit)
}

// PruneStories deletes expired stories (and their photos).
func (s *Service) PruneStories(ctx context.Context) error {
	return pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		since := s.now().Add(-cp.StoryTTL).Unix()
		rows, err := tx.Query(ctx, `SELECT content FROM community_events WHERE kind='story' AND created_at <= $1`, since)
		if err != nil {
			return err
		}
		var hashes []string
		for rows.Next() {
			var c string
			if err := rows.Scan(&c); err != nil {
				rows.Close()
				return err
			}
			hashes = append(hashes, cp.ImageRefs(c)...)
		}
		rows.Close()
		if err := removeBlobs(ctx, tx, hashes); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `DELETE FROM community_events WHERE kind='story' AND created_at <= $1`, since)
		return err
	})
}

// Market is the newest listings, optionally in one category and matching
// q in the title or description.
func (s *Service) Market(ctx context.Context, category, q string, before int64, limit int) ([]cp.Event, error) {
	sql := `SELECT ` + eventCols + ` FROM community_events WHERE kind='listing' AND NOT deleted AND created_at < $1`
	args := []any{beforeOr(before)}
	if category != "" {
		args = append(args, category)
		sql += fmt.Sprintf(` AND channel=$%d`, len(args))
	}
	if q != "" {
		args = append(args, "%"+likeEscape(q)+"%")
		sql += fmt.Sprintf(` AND ((content::jsonb->>'title') ILIKE $%d OR (content::jsonb->>'description') ILIKE $%d)`, len(args), len(args))
	}
	args = append(args, limit)
	sql += fmt.Sprintf(` ORDER BY created_at DESC, id LIMIT $%d`, len(args))
	return s.query(ctx, sql, args...)
}

func likeEscape(s string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(s)
}

// Activity counts public activity on this relay: people who posted,
// reacted, shared or listed something in the last day, those events, all
// known profiles and the open listings. DMs and group messages are left
// out so that the numbers don't describe private traffic.
func (s *Service) Activity(ctx context.Context) (map[string]int64, error) {
	since := s.now().Add(-24 * time.Hour).Unix()
	var authors, events, people, listings int64
	err := s.DB.QueryRow(ctx, `SELECT
		(SELECT count(DISTINCT pubkey) FROM community_events WHERE created_at > $1 AND kind IN ('post','repost','reaction','story','listing') AND NOT deleted),
		(SELECT count(*) FROM community_events WHERE created_at > $1 AND kind IN ('post','repost','reaction','story','listing') AND NOT deleted),
		(SELECT count(DISTINCT pubkey) FROM community_events WHERE kind='profile' AND NOT deleted),
		(SELECT count(*) FROM community_events WHERE kind='listing' AND NOT deleted)`, since).Scan(&authors, &events, &people, &listings)
	if err != nil {
		return nil, err
	}
	return map[string]int64{"active_people_24h": authors, "public_events_24h": events, "people": people, "listings": listings}, nil
}
