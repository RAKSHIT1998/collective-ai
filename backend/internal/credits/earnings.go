package credits

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// EarningsRow is one bucket of a contributor's earnings.
type EarningsRow struct {
	Key     string `json:"key"`             // day (YYYY-MM-DD), worker id or model slug
	Label   string `json:"label,omitempty"` // worker name or model name
	Kind    string `json:"kind,omitempty"`  // worker kind, for the by-device view
	Status  string `json:"status,omitempty"`
	Credits int64  `json:"credits"`
	Jobs    int64  `json:"jobs"`
	Tokens  int64  `json:"tokens"`
}

// Earnings is what a user's workers earned over the last Days days. It
// counts settled jobs (usage records), so it matches the ledger's earn
// entries; jobs a user served for themselves count as jobs but earn 0.
type Earnings struct {
	Days     int           `json:"days"`
	Credits  int64         `json:"credits"`
	Jobs     int64         `json:"jobs"`
	Tokens   int64         `json:"tokens"`
	ByDay    []EarningsRow `json:"by_day"`
	ByWorker []EarningsRow `json:"by_worker"`
	ByModel  []EarningsRow `json:"by_model"`
}

// GetEarnings breaks down the earnings of userID's workers by day (UTC),
// by worker and by model. Days is clamped to 1..365.
func GetEarnings(ctx context.Context, pool *pgxpool.Pool, userID string, days int) (Earnings, error) {
	if days < 1 {
		days = 1
	}
	if days > 365 {
		days = 365
	}
	e := Earnings{Days: days, ByDay: []EarningsRow{}, ByWorker: []EarningsRow{}, ByModel: []EarningsRow{}}
	since := time.Now().UTC().Truncate(24*time.Hour).AddDate(0, 0, -(days - 1))
	const from = ` FROM usage_records u JOIN workers w ON w.id=u.worker_id JOIN models m ON m.id=u.model_id
		WHERE w.owner_user_id=$1::uuid AND u.created_at >= $2::timestamptz`
	const agg = `COALESCE(sum(u.worker_reward),0)::bigint, count(*)::bigint, COALESCE(sum(u.completion_tokens),0)::bigint`

	if err := pool.QueryRow(ctx, `SELECT `+agg+from, userID, since).Scan(&e.Credits, &e.Jobs, &e.Tokens); err != nil {
		return e, err
	}
	queries := []struct {
		sql string
		out *[]EarningsRow
	}{
		{`SELECT to_char(date_trunc('day', u.created_at AT TIME ZONE 'UTC'),'YYYY-MM-DD'), '', '', '', ` + agg + from + ` GROUP BY 1 ORDER BY 1`, &e.ByDay},
		{`SELECT w.id::text, w.name, w.kind, w.status, ` + agg + from + ` GROUP BY w.id ORDER BY 5 DESC, 2`, &e.ByWorker},
		{`SELECT m.slug, m.name, '', '', ` + agg + from + ` GROUP BY m.slug, m.name ORDER BY 5 DESC, 1`, &e.ByModel},
	}
	for _, q := range queries {
		rows, err := pool.Query(ctx, q.sql, userID, since)
		if err != nil {
			return e, err
		}
		for rows.Next() {
			var r EarningsRow
			if err := rows.Scan(&r.Key, &r.Label, &r.Kind, &r.Status, &r.Credits, &r.Jobs, &r.Tokens); err != nil {
				rows.Close()
				return e, err
			}
			*q.out = append(*q.out, r)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return e, err
		}
	}
	return e, nil
}
