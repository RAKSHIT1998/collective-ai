package api

import (
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/collective-ai/collective/backend/internal/auth"
	"github.com/collective-ai/collective/backend/internal/credits"
	"github.com/collective-ai/collective/backend/internal/httpx"
	"github.com/jackc/pgx/v5"
)

func (s *Server) balance(w http.ResponseWriter, r *http.Request) error {
	b, err := credits.GetBalance(r.Context(), s.DB, auth.FromContext(r.Context()).UserID)
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, b)
	return nil
}

var ledgerKinds = map[string]bool{"grant": true, "charge": true, "earn": true, "reversal": true, "adjustment": true, "refund": true}

func (s *Server) ledger(w http.ResponseWriter, r *http.Request) error {
	limit, err := httpx.IntQuery(r, "limit", 50, 1, 200)
	if err != nil {
		return err
	}
	var cursor int64
	if c := r.URL.Query().Get("cursor"); c != "" {
		if cursor, err = strconv.ParseInt(c, 10, 64); err != nil || cursor < 0 {
			return httpx.Invalid("cursor", "cursor must be a ledger id")
		}
	}
	kinds := []string{}
	if k := r.URL.Query().Get("kind"); k != "" {
		for _, x := range strings.Split(k, ",") {
			if !ledgerKinds[x] {
				return httpx.Invalid("kind", "unknown ledger kind "+x)
			}
			kinds = append(kinds, x)
		}
	}
	es, err := credits.Ledger(r.Context(), s.DB, auth.FromContext(r.Context()).UserID, cursor, limit, kinds)
	if err != nil {
		return err
	}
	var next *int64
	if len(es) == limit {
		next = &es[len(es)-1].ID
	}
	httpx.JSON(w, 200, map[string]any{"data": es, "next_cursor": next})
	return nil
}

func (s *Server) creditSummary(w http.ResponseWriter, r *http.Request) error {
	sum, err := credits.GetSummary(r.Context(), s.DB, auth.FromContext(r.Context()).UserID)
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, sum)
	return nil
}

// earnings breaks down what the caller's workers earned (?days=30 by default).
func (s *Server) earnings(w http.ResponseWriter, r *http.Request) error {
	days, err := httpx.IntQuery(r, "days", 30, 1, 365)
	if err != nil {
		return err
	}
	e, err := credits.GetEarnings(r.Context(), s.DB, auth.FromContext(r.Context()).UserID, days)
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, e)
	return nil
}

// ---------------------------------------------------------------- developer

func (s *Server) listKeys(w http.ResponseWriter, r *http.Request) error {
	ks, err := s.Auth.ListAPIKeys(r.Context(), auth.FromContext(r.Context()).UserID)
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"data": ks})
	return nil
}

func (s *Server) createKey(w http.ResponseWriter, r *http.Request) error {
	var in struct {
		Name            string `json:"name"`
		RateLimitPerMin int    `json:"rate_limit_per_min"`
	}
	if err := httpx.Decode(r, &in, smallBody); err != nil {
		return err
	}
	p := auth.FromContext(r.Context())
	k, err := s.Auth.CreateAPIKey(r.Context(), p.UserID, in.Name, in.RateLimitPerMin)
	if err != nil {
		return err
	}
	_, _ = s.DB.Exec(r.Context(), `INSERT INTO audit_logs (actor_user_id, action, target_type, target_id, ip, request_id) VALUES ($1,'api_key.created','api_key',$2,$3,$4)`,
		p.UserID, k.ID, s.ip(r), httpx.RequestID(r.Context()))
	httpx.JSON(w, 201, k)
	return nil
}

func (s *Server) revokeKey(w http.ResponseWriter, r *http.Request) error {
	p := auth.FromContext(r.Context())
	if err := s.Auth.RevokeAPIKey(r.Context(), p.UserID, r.PathValue("id")); err != nil {
		return err
	}
	_, _ = s.DB.Exec(r.Context(), `INSERT INTO audit_logs (actor_user_id, action, target_type, target_id, ip, request_id) VALUES ($1,'api_key.revoked','api_key',$2,$3,$4)`,
		p.UserID, r.PathValue("id"), s.ip(r), httpx.RequestID(r.Context()))
	w.WriteHeader(204)
	return nil
}

// developerUsage aggregates API usage per day and key, plus recent requests.
func (s *Server) developerUsage(w http.ResponseWriter, r *http.Request) error {
	days, err := httpx.IntQuery(r, "days", 30, 1, 90)
	if err != nil {
		return err
	}
	p := auth.FromContext(r.Context())
	type day struct {
		Day              time.Time `json:"day"`
		Requests         int64     `json:"requests"`
		PromptTokens     int64     `json:"prompt_tokens"`
		CompletionTokens int64     `json:"completion_tokens"`
		Credits          int64     `json:"credits"`
	}
	rows, err := s.DB.Query(r.Context(), `SELECT date_trunc('day', created_at), count(*), sum(prompt_tokens), sum(completion_tokens), sum(credits_charged)
		FROM usage_records WHERE user_id=$1 AND api_key_id IS NOT NULL AND created_at > now() - make_interval(days => $2)
		GROUP BY 1 ORDER BY 1`, p.UserID, days)
	if err != nil {
		return err
	}
	daily, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (day, error) {
		var d day
		return d, r.Scan(&d.Day, &d.Requests, &d.PromptTokens, &d.CompletionTokens, &d.Credits)
	})
	if err != nil {
		return err
	}
	type req struct {
		JobID     string     `json:"job_id"`
		Key       *string    `json:"api_key_prefix"`
		Model     string     `json:"model"`
		Status    string     `json:"status"`
		Prompt    int        `json:"prompt_tokens"`
		Comp      int        `json:"completion_tokens"`
		Credits   int64      `json:"credits_charged"`
		LatencyMS *int64     `json:"latency_ms"`
		TTFTMS    *int64     `json:"ttft_ms"`
		Error     *string    `json:"error"`
		CreatedAt time.Time  `json:"created_at"`
		Completed *time.Time `json:"completed_at"`
	}
	rows, err = s.DB.Query(r.Context(), `SELECT j.id, k.prefix, m.slug, j.status, j.prompt_tokens, j.completion_tokens, j.credits_charged,
		(EXTRACT(EPOCH FROM (j.completed_at - j.created_at))*1000)::bigint,
		(EXTRACT(EPOCH FROM (j.first_token_at - j.created_at))*1000)::bigint, j.error, j.created_at, j.completed_at
		FROM inference_jobs j JOIN models m ON m.id=j.model_id LEFT JOIN api_keys k ON k.id=j.api_key_id
		WHERE j.user_id=$1 AND j.api_key_id IS NOT NULL ORDER BY j.created_at DESC LIMIT 50`, p.UserID)
	if err != nil {
		return err
	}
	recent, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (req, error) {
		var x req
		return x, r.Scan(&x.JobID, &x.Key, &x.Model, &x.Status, &x.Prompt, &x.Comp, &x.Credits, &x.LatencyMS, &x.TTFTMS, &x.Error, &x.CreatedAt, &x.Completed)
	})
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"daily": daily, "recent_requests": recent})
	return nil
}
