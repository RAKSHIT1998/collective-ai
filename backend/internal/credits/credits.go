// Package credits implements the internal Compute Credit ledger.
//
// Invariants:
//   - credit_ledger is append-only (enforced by a database trigger);
//   - every balance change happens in the same transaction as its ledger row;
//   - every ledger row has a unique idempotency key, so retries are no-ops;
//   - rewards are computed here from coordinator-validated usage, never taken
//     from a worker's report.
package credits

import (
	"context"
	"errors"
	"time"

	"github.com/collective-ai/collective/backend/internal/db"
	"github.com/collective-ai/collective/backend/internal/httpx"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Pricing for one model, in credits per million tokens.
type Pricing struct {
	InputPerMTok  int64
	OutputPerMTok int64
}

// Cost returns ceil(tokens * price / 1e6) summed for input and output.
func (p Pricing) Cost(promptTokens, completionTokens int) int64 {
	ceilDiv := func(a, b int64) int64 {
		if a <= 0 {
			return 0
		}
		return (a + b - 1) / b
	}
	return ceilDiv(int64(promptTokens)*p.InputPerMTok, 1_000_000) + ceilDiv(int64(completionTokens)*p.OutputPerMTok, 1_000_000)
}

// Split divides a charge between the worker owner and the platform.
// The worker receives floor(charge*bps/10000); the platform the remainder,
// so no credit is created or destroyed.
func Split(charge, rewardBPS int64) (reward, fee int64) {
	if charge <= 0 {
		return 0, 0
	}
	reward = charge * rewardBPS / 10000
	return reward, charge - reward
}

var ErrInsufficient = httpx.E(402, "insufficient_credits", "not enough Compute Credits for this request; local inference remains free")

// EnsureAccount creates a user's credit account if missing.
func EnsureAccount(ctx context.Context, q db.Querier, userID string) (string, error) {
	var id string
	err := q.QueryRow(ctx, `INSERT INTO credit_accounts (owner_user_id) VALUES ($1)
		ON CONFLICT (owner_user_id) DO UPDATE SET owner_user_id=EXCLUDED.owner_user_id RETURNING id`, userID).Scan(&id)
	return id, err
}

// PlatformAccount returns the platform account id.
func PlatformAccount(ctx context.Context, q db.Querier) (string, error) {
	var id string
	err := q.QueryRow(ctx, `SELECT id FROM credit_accounts WHERE kind='platform' LIMIT 1`).Scan(&id)
	return id, err
}

// Post appends a ledger entry and updates the balance atomically. If the
// idempotency key was already used, it returns (false, nil) and changes
// nothing. Must run inside tx.
func Post(ctx context.Context, tx pgx.Tx, accountID string, amount int64, kind, key, jobID, memo, actor string) (bool, error) {
	if amount == 0 {
		return false, nil
	}
	var exists bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM credit_ledger WHERE idempotency_key=$1)`, key).Scan(&exists); err != nil {
		return false, err
	}
	if exists {
		return false, nil
	}
	var bal int64
	var kindAcct string
	if err := tx.QueryRow(ctx, `SELECT balance, kind FROM credit_accounts WHERE id=$1 FOR UPDATE`, accountID).Scan(&bal, &kindAcct); err != nil {
		return false, err
	}
	bal += amount
	if bal < 0 && kindAcct != "platform" {
		return false, ErrInsufficient
	}
	if _, err := tx.Exec(ctx, `UPDATE credit_accounts SET balance=$2, updated_at=now() WHERE id=$1`, accountID, bal); err != nil {
		return false, err
	}
	var job, by any
	if jobID != "" {
		job = jobID
	}
	if actor != "" {
		by = actor
	}
	_, err := tx.Exec(ctx, `INSERT INTO credit_ledger (account_id, amount, kind, job_id, idempotency_key, balance_after, memo, created_by)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, accountID, amount, kind, job, key, bal, memo, by)
	if db.IsUniqueViolation(err) {
		return false, errors.New("credits: concurrent duplicate posting")
	}
	return err == nil, err
}

// Hold reserves amount for a job, failing if available credits are short.
func Hold(ctx context.Context, tx pgx.Tx, userID, jobID string, amount int64) error {
	acct, err := EnsureAccount(ctx, tx, userID)
	if err != nil {
		return err
	}
	var bal, reserved int64
	if err := tx.QueryRow(ctx, `SELECT balance, reserved FROM credit_accounts WHERE id=$1 FOR UPDATE`, acct).Scan(&bal, &reserved); err != nil {
		return err
	}
	if bal-reserved < amount {
		e := *ErrInsufficient
		e.Details = map[string]any{"required": amount, "available": bal - reserved}
		return &e
	}
	if _, err := tx.Exec(ctx, `UPDATE credit_accounts SET reserved=reserved+$2, updated_at=now() WHERE id=$1`, acct, amount); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO credit_holds (job_id, account_id, amount) VALUES ($1,$2,$3)`, jobID, acct, amount)
	return err
}

// releaseHold marks a hold resolved and returns its amount and account.
func releaseHold(ctx context.Context, tx pgx.Tx, jobID, status string) (acct string, amount int64, ok bool, err error) {
	err = tx.QueryRow(ctx, `UPDATE credit_holds SET status=$2, resolved_at=now()
		WHERE job_id=$1 AND status='held' RETURNING account_id, amount`, jobID, status).Scan(&acct, &amount)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", 0, false, nil
	}
	if err != nil {
		return "", 0, false, err
	}
	_, err = tx.Exec(ctx, `UPDATE credit_accounts SET reserved=reserved-$2, updated_at=now() WHERE id=$1`, acct, amount)
	return acct, amount, true, err
}

// Release frees a hold without charging (failed, expired, cancelled jobs).
func Release(ctx context.Context, tx pgx.Tx, jobID string) error {
	_, _, _, err := releaseHold(ctx, tx, jobID, "released")
	return err
}

// Settlement describes the outcome of settling a completed job.
type Settlement struct {
	Charged  int64
	Reward   int64
	Fee      int64
	SelfDeal bool
}

// Settle charges the requester for validated usage, capped at the hold, and
// pays the worker owner and platform. Jobs a user runs on their own worker
// are free and earn nothing, so credits cannot be farmed by self-dealing.
// Idempotent per job.
func Settle(ctx context.Context, tx pgx.Tx, jobID, requesterID, workerOwnerID string, cost, rewardBPS int64) (Settlement, error) {
	acct, held, ok, err := releaseHold(ctx, tx, jobID, "settled")
	if err != nil || !ok {
		return Settlement{}, err
	}
	s := Settlement{SelfDeal: requesterID == workerOwnerID}
	if s.SelfDeal {
		return s, nil
	}
	charge := min(cost, held)
	reward, fee := Split(charge, rewardBPS)
	s.Charged, s.Reward, s.Fee = charge, reward, fee
	if _, err := Post(ctx, tx, acct, -charge, "charge", "charge:"+jobID, jobID, "inference", ""); err != nil {
		return s, err
	}
	if reward > 0 {
		wacct, err := EnsureAccount(ctx, tx, workerOwnerID)
		if err != nil {
			return s, err
		}
		if _, err := Post(ctx, tx, wacct, reward, "earn", "earn:"+jobID, jobID, "compute contribution", ""); err != nil {
			return s, err
		}
	}
	if fee > 0 {
		pacct, err := PlatformAccount(ctx, tx)
		if err != nil {
			return s, err
		}
		if _, err := Post(ctx, tx, pacct, fee, "platform_fee", "fee:"+jobID, jobID, "platform fee", ""); err != nil {
			return s, err
		}
	}
	return s, nil
}

// Balance of a user.
type Balance struct {
	Balance   int64     `json:"balance"`
	Reserved  int64     `json:"reserved"`
	Available int64     `json:"available"`
	UpdatedAt time.Time `json:"updated_at"`
}

// GetBalance returns the caller's balance.
func GetBalance(ctx context.Context, pool *pgxpool.Pool, userID string) (Balance, error) {
	var b Balance
	if _, err := EnsureAccount(ctx, pool, userID); err != nil {
		return b, err
	}
	err := pool.QueryRow(ctx, `SELECT balance, reserved, updated_at FROM credit_accounts WHERE owner_user_id=$1`, userID).
		Scan(&b.Balance, &b.Reserved, &b.UpdatedAt)
	b.Available = b.Balance - b.Reserved
	return b, err
}

// Entry is one ledger row.
type Entry struct {
	ID           int64     `json:"id"`
	Amount       int64     `json:"amount"`
	Kind         string    `json:"kind"`
	JobID        *string   `json:"job_id"`
	BalanceAfter int64     `json:"balance_after"`
	Memo         string    `json:"memo"`
	CreatedAt    time.Time `json:"created_at"`
}

// Ledger returns entries older than cursor (0 = newest), newest first.
func Ledger(ctx context.Context, pool *pgxpool.Pool, userID string, cursor int64, limit int, kinds []string) ([]Entry, error) {
	if cursor <= 0 {
		cursor = 1<<62 - 1
	}
	rows, err := pool.Query(ctx, `SELECT l.id, l.amount, l.kind, l.job_id::text, l.balance_after, l.memo, l.created_at
		FROM credit_ledger l JOIN credit_accounts a ON a.id=l.account_id
		WHERE a.owner_user_id=$1 AND l.id < $2 AND (cardinality($4::text[])=0 OR l.kind = ANY($4))
		ORDER BY l.id DESC LIMIT $3`, userID, cursor, limit, kinds)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Entry, error) {
		var e Entry
		err := r.Scan(&e.ID, &e.Amount, &e.Kind, &e.JobID, &e.BalanceAfter, &e.Memo, &e.CreatedAt)
		return e, err
	})
}

// Summary totals earnings and spending.
type Summary struct {
	Earned        int64 `json:"earned"`
	Spent         int64 `json:"spent"`
	Granted       int64 `json:"granted"`
	EarnedLast30d int64 `json:"earned_last_30d"`
	SpentLast30d  int64 `json:"spent_last_30d"`
}

func GetSummary(ctx context.Context, pool *pgxpool.Pool, userID string) (Summary, error) {
	var s Summary
	err := pool.QueryRow(ctx, `SELECT
		COALESCE(sum(amount) FILTER (WHERE kind='earn'),0),
		COALESCE(-sum(amount) FILTER (WHERE kind='charge'),0),
		COALESCE(sum(amount) FILTER (WHERE kind='grant'),0),
		COALESCE(sum(amount) FILTER (WHERE kind='earn' AND l.created_at > now()-interval '30 days'),0),
		COALESCE(-sum(amount) FILTER (WHERE kind='charge' AND l.created_at > now()-interval '30 days'),0)
		FROM credit_ledger l JOIN credit_accounts a ON a.id=l.account_id WHERE a.owner_user_id=$1`, userID).
		Scan(&s.Earned, &s.Spent, &s.Granted, &s.EarnedLast30d, &s.SpentLast30d)
	return s, err
}
