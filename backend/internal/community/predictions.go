package community

import (
	"context"
	"errors"
	"time"

	"github.com/collective-ai/collective/backend/internal/httpx"
	cp "github.com/collective-ai/collective/network/community"
	"github.com/jackc/pgx/v5"
)

var (
	errNoPrediction = httpx.E(409, "unknown_prediction", "this relay doesn't have the prediction being bet on or resolved")
	errBetClosed    = httpx.Invalid("bet", "the prediction closed to bets")
	errNotResolver  = httpx.E(403, "not_resolver", "only the prediction's author can resolve it")
	errResolveEarly = httpx.Invalid("resolve", "a prediction can only be resolved after it closes")
	errResolved     = httpx.E(409, "already_resolved", "the prediction already has an answer")
	errWrongMarket  = httpx.Invalid("event", "bets go to pool questions and trades to market-maker questions")
	errTradeTime    = httpx.Invalid("trade", "a trade must be dated within two minutes of the relay's clock")
	errKeepRecord   = httpx.E(403, "permanent", "predictions, bets and answers can't be deleted: the scores depend on them")
)

// checkPrediction enforces the rules that need other stored events, for
// every way an event arrives (published, submitted or gossiped):
//   - a bet (pool questions) or trade (market-maker questions) names a
//     stored prediction of the right type; a trade is dated within
//     TradeWindow of the relay's clock;
//   - a bet or trade names a stored prediction, is dated before it closes, and
//     arrives before it closes (with the clock-skew margin), so nobody can
//     bet once the answer is known by backdating;
//   - only the prediction's author resolves it, once, after it closes;
//   - predictions, bets and answers are never deleted, so a losing bet
//     can't be withdrawn.
func (s *Service) checkPrediction(ctx context.Context, tx pgx.Tx, e cp.Event) error {
	switch e.Kind {
	case cp.KindDelete:
		var kind string
		err := tx.QueryRow(ctx, `SELECT kind FROM community_events WHERE id=$1`, e.Content).Scan(&kind)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if kind == cp.KindPredict || kind == cp.KindBet || kind == cp.KindResolve || kind == cp.KindTrade {
			return errKeepRecord
		}
		return nil
	case cp.KindBet, cp.KindResolve, cp.KindTrade:
	default:
		return nil
	}
	var p cp.Event
	err := tx.QueryRow(ctx, `SELECT `+eventCols+` FROM community_events WHERE id=$1 AND kind='predict' AND NOT deleted`, e.ReplyTo).
		Scan(&p.ID, &p.PubKey, &p.CreatedAt, &p.Kind, &p.Channel, &p.Recipient, &p.ReplyTo, &p.Content, &p.Sig)
	if errors.Is(err, pgx.ErrNoRows) {
		return errNoPrediction
	} else if err != nil {
		return err
	}
	pred, err := cp.ParsePrediction(p)
	if err != nil {
		return err
	}
	if e.Kind == cp.KindTrade {
		// Trades are priced in time order, so a trade dated earlier than it
		// was made would get an older price.
		if d := s.now().Sub(time.Unix(e.CreatedAt, 0)); d > cp.TradeWindow || d < -cp.TradeWindow {
			return errTradeTime
		}
	}
	if (e.Kind == cp.KindTrade) != (pred.Market == "lmsr") && e.Kind != cp.KindResolve {
		return errWrongMarket
	}
	if e.Kind == cp.KindBet || e.Kind == cp.KindTrade {
		if e.CreatedAt < p.CreatedAt || e.CreatedAt >= pred.Closes || s.now().After(time.Unix(pred.Closes, 0).Add(cp.MaxClockSkew)) {
			return errBetClosed
		}
		return nil
	}
	if e.PubKey != p.PubKey {
		return errNotResolver
	}
	if e.CreatedAt < pred.Closes {
		return errResolveEarly
	}
	var other string
	err = tx.QueryRow(ctx, `SELECT id FROM community_events WHERE kind='resolve' AND reply_to=$1 AND pubkey=$2 AND id<>$3 LIMIT 1`, e.ReplyTo, e.PubKey, e.ID).Scan(&other)
	if err == nil {
		return errResolved
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	return nil
}

// Predictions returns predictions, bets and answers made since a time,
// oldest first, plus the predictions those bets and answers refer to.
// Clients work out the odds, balances and leaderboards from these signed
// events themselves; the relay only stores them.
func (s *Service) Predictions(ctx context.Context, since int64, limit int) ([]cp.Event, error) {
	return s.query(ctx, `WITH recent AS (
		SELECT id AS rid, reply_to AS target FROM community_events WHERE kind IN ('predict','bet','resolve','trade') AND NOT deleted AND created_at >= $1
		ORDER BY created_at, id LIMIT $2)
	SELECT `+eventCols+` FROM community_events WHERE NOT deleted AND
		(id IN (SELECT rid FROM recent) OR (kind='predict' AND id IN (SELECT target FROM recent WHERE target IS NOT NULL)))
	ORDER BY created_at, id`, since, limit)
}

// Prediction returns one prediction with its bets and answers.
func (s *Service) Prediction(ctx context.Context, id string) ([]cp.Event, error) {
	return s.query(ctx, `SELECT `+eventCols+` FROM community_events WHERE NOT deleted AND
		((id=$1 AND kind='predict') OR (reply_to=$1 AND kind IN ('bet','resolve','trade'))) ORDER BY created_at, id LIMIT 20001`, id)
}
