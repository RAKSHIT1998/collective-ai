package newsbot

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"

	cp "github.com/collective-ai/collective/network/community"
	"github.com/collective-ai/collective/network/protocol"
)

// PredictBot is the automated account that asks the daily prediction
// questions and answers them from CoinGecko's public prices. Points only:
// nothing it does involves money.
var PredictBot = Bot{ID: "predict", Handle: "dailycalls", Name: "Daily Calls", Interests: []string{"crypto", "predictions"},
	About: "Automated account: asks a few crypto price questions every day and answers them from CoinGecko's public price at the stated time. For points only, no money. Not run or checked by people."}

// coin is an asset the bot asks about.
type coin struct {
	ID, Name string
	Step     float64 // the "above" line is the price rounded to this
}

var dailyCoins = []coin{{"bitcoin", "Bitcoin", 100}, {"ethereum", "Ethereum", 10}}

// The "beats" question of the day.
var dailyPair = [2]coin{{ID: "solana", Name: "Solana"}, {ID: "ethereum", Name: "Ethereum"}}

const (
	// A round is asked from 00:00 UTC until lastAskHour, closes to bets
	// closeBefore the answer time (00:00 UTC the next day).
	lastAskHour = 16
	closeBefore = 6 * time.Hour
	// Prices are looked up around the answer time; with none found within
	// voidAfter, the question is answered "void" (stakes refunded).
	priceWindow = 15 * time.Minute
	voidAfter   = 24 * time.Hour
)

func (r *Runner) priceAPI() string {
	if r.PriceAPI != "" {
		return strings.TrimRight(r.PriceAPI, "/")
	}
	return "https://api.coingecko.com/api/v3"
}

func (r *Runner) getJSON(ctx context.Context, u string, out any) error {
	req, err := http.NewRequestWithContext(ctx, "GET", u, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "collective-newsbot/1")
	res, err := r.client().Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return fmt.Errorf("GET %s: HTTP %d", u, res.StatusCode)
	}
	return json.NewDecoder(io.LimitReader(res.Body, 4<<20)).Decode(out)
}

// prices returns current USD prices for coin ids.
func (r *Runner) prices(ctx context.Context, ids []string) (map[string]float64, error) {
	var out map[string]struct {
		USD float64 `json:"usd"`
	}
	if err := r.getJSON(ctx, r.priceAPI()+"/simple/price?vs_currencies=usd&ids="+url.QueryEscape(strings.Join(ids, ",")), &out); err != nil {
		return nil, err
	}
	m := map[string]float64{}
	for _, id := range ids {
		if p := out[id].USD; p > 0 {
			m[id] = p
		} else {
			return nil, fmt.Errorf("no price for %s", id)
		}
	}
	return m, nil
}

// priceAt returns the USD price nearest to t (within priceWindow), from
// CoinGecko's price history. ok is false when there is none (yet).
func (r *Runner) priceAt(ctx context.Context, id string, t time.Time) (float64, bool, error) {
	var out struct {
		Prices [][2]float64 `json:"prices"` // [ms, price]
	}
	u := fmt.Sprintf("%s/coins/%s/market_chart/range?vs_currency=usd&from=%d&to=%d", r.priceAPI(), url.PathEscape(id),
		t.Add(-priceWindow).Unix(), t.Add(priceWindow).Unix())
	if err := r.getJSON(ctx, u, &out); err != nil {
		return 0, false, err
	}
	best, bestGap := 0.0, math.Inf(1)
	for _, p := range out.Prices {
		if gap := math.Abs(p[0]/1000 - float64(t.Unix())); gap <= priceWindow.Seconds() && gap < bestGap && p[1] > 0 {
			best, bestGap = p[1], gap
		}
	}
	return best, bestGap <= priceWindow.Seconds(), nil
}

// usd formats a price for a question: whole dollars when large.
func usd(p float64) string {
	if p >= 100 {
		return "$" + group(strconv.FormatFloat(math.Round(p), 'f', 0, 64))
	}
	return "$" + strconv.FormatFloat(p, 'f', 2, 64)
}

func group(s string) string {
	for i := len(s) - 3; i > 0; i -= 3 {
		s = s[:i] + "," + s[i:]
	}
	return s
}

// decimal is a price as the protocol writes it (up to 9 decimals, no exponent).
func decimal(p float64) string {
	s := strings.TrimRight(strings.TrimRight(strconv.FormatFloat(p, 'f', 6, 64), "0"), ".")
	if s == "" {
		return "0"
	}
	return s
}

// DailyQuestions are the questions of one round, asked at now (before
// lastAskHour UTC) and answered at 00:00 UTC the next day.
func DailyQuestions(now time.Time, price map[string]float64) []cp.Prediction {
	day := now.UTC().Truncate(24 * time.Hour)
	end := day.Add(24 * time.Hour)
	when := end.Format("2 Jan")
	closes, resolves := end.Add(-closeBefore).Unix(), end.Unix()
	var qs []cp.Prediction
	for _, c := range dailyCoins {
		line := math.Round(price[c.ID]/c.Step) * c.Step
		qs = append(qs, cp.Prediction{
			Q:      fmt.Sprintf("Will %s be above %s at 00:00 UTC on %s?", c.Name, usd(line), when),
			Closes: closes, Resolves: resolves,
			Rule: fmt.Sprintf("Yes if CoinGecko's %s/USD price nearest to 00:00 UTC on %s (within 15 minutes) is above %s. Bets close at 18:00 UTC. Answered automatically by @%s; void if no price is published.",
				c.Name, when, usd(line), PredictBot.Handle),
			Oracle: &cp.Oracle{Feed: "coingecko", Asset: c.ID, Op: "above", Value: decimal(line)},
		})
	}
	a, b := dailyPair[0], dailyPair[1]
	qs = append(qs, cp.Prediction{
		Q:      fmt.Sprintf("Will %s beat %s today? (%% change until 00:00 UTC on %s)", a.Name, b.Name, when),
		Closes: closes, Resolves: resolves,
		Rule: fmt.Sprintf("Yes if %s's CoinGecko USD price rises more (or falls less) than %s's, from the prices when this was asked (%s %s, %s %s) to the prices nearest 00:00 UTC on %s. Answered automatically by @%s.",
			a.Name, b.Name, a.Name, usd(price[a.ID]), b.Name, usd(price[b.ID]), when, PredictBot.Handle),
		Oracle: &cp.Oracle{Feed: "coingecko", Asset: a.ID, Op: "beats", Vs: b.ID, AssetStart: decimal(price[a.ID]), VsStart: decimal(price[b.ID])},
	})
	return qs
}

// Settle works out an oracle question's answer from the prices at its
// answer time.
func Settle(o *cp.Oracle, end map[string]float64) (string, string) {
	switch o.Op {
	case "above":
		line, _ := strconv.ParseFloat(o.Value, 64)
		p := end[o.Asset]
		if p > line {
			return "yes", fmt.Sprintf("CoinGecko price: %s, above %s.", usd(p), usd(line))
		}
		return "no", fmt.Sprintf("CoinGecko price: %s, not above %s.", usd(p), usd(line))
	case "beats":
		a0, _ := strconv.ParseFloat(o.AssetStart, 64)
		b0, _ := strconv.ParseFloat(o.VsStart, 64)
		ca, cb := (end[o.Asset]/a0-1)*100, (end[o.Vs]/b0-1)*100
		ev := fmt.Sprintf("CoinGecko: %s %+.2f%% (%s → %s), %s %+.2f%% (%s → %s).", o.Asset, ca, usd(a0), usd(end[o.Asset]), o.Vs, cb, usd(b0), usd(end[o.Vs]))
		if ca > cb {
			return "yes", ev
		}
		return "no", ev
	}
	return "void", "Unknown rule."
}

// RunPredictions answers the bot's questions that are due, then asks
// today's round if it hasn't yet. It returns how many events it published.
func (r *Runner) RunPredictions(ctx context.Context) (int, error) {
	b := PredictBot
	priv, x, k, err := r.loadKeys(b.ID)
	if err != nil {
		return 0, err
	}
	prof, _ := json.Marshal(cp.Profile{Name: b.Name, About: b.About, X25519: protocol.B64(x), Interests: b.Interests, Bot: true})
	if err := r.publish(ctx, cp.Sign(priv, cp.Event{Kind: cp.KindProfile, CreatedAt: r.now().Unix(), Content: string(prof)})); err != nil {
		return 0, fmt.Errorf("predict profile: %w", err)
	}
	var errs []error
	if err := r.ensureAccount(ctx, b, priv, k); err != nil {
		errs = append(errs, err)
	}
	pub := protocol.B64(priv.Public().(ed25519.PublicKey))
	now := r.now()
	mine, answered, err := r.ownPredictions(ctx, pub, now.Add(-40*24*time.Hour).Unix())
	if err != nil {
		return 0, errors.Join(append(errs, err)...)
	}
	n := 0
	for _, e := range mine {
		p, _ := cp.ParsePrediction(e)
		if p == nil || p.Oracle == nil || answered[e.ID] || now.Unix() < p.Resolves {
			continue
		}
		at := time.Unix(p.Resolves, 0)
		end := map[string]float64{}
		missing := false
		for _, id := range []string{p.Oracle.Asset, p.Oracle.Vs} {
			if id == "" {
				continue
			}
			price, ok, err := r.priceAt(ctx, id, at)
			if err != nil {
				errs = append(errs, err)
				missing = true
				break
			}
			if !ok {
				missing = true
				break
			}
			end[id] = price
		}
		outcome, evidence := "", ""
		switch {
		case !missing:
			outcome, evidence = Settle(p.Oracle, end)
			evidence += " Price at " + at.UTC().Format("15:04 UTC, 2 Jan 2006") + "."
		case now.After(at.Add(voidAfter)):
			outcome, evidence = "void", "No CoinGecko price was found near the answer time, so every stake is refunded."
		default:
			continue // try again on the next run
		}
		ev := cp.Sign(priv, cp.Event{Kind: cp.KindResolve, Channel: outcome, ReplyTo: e.ID, CreatedAt: now.Unix(), Content: evidence})
		if err := r.publish(ctx, ev); err != nil {
			errs = append(errs, fmt.Errorf("predict answer: %w", err))
			continue
		}
		r.logf("newsbot: answered %q: %s", p.Q, outcome)
		n++
	}

	day := now.UTC().Truncate(24 * time.Hour)
	asked := false
	for _, e := range mine {
		if e.CreatedAt >= day.Unix() {
			asked = true
		}
	}
	if !asked && now.UTC().Hour() < lastAskHour {
		ids := []string{dailyPair[0].ID, dailyPair[1].ID}
		for _, c := range dailyCoins {
			ids = append(ids, c.ID)
		}
		price, err := r.prices(ctx, ids)
		if err != nil {
			return n, errors.Join(append(errs, err)...)
		}
		for _, q := range DailyQuestions(now, price) {
			body, _ := json.Marshal(q)
			ev := cp.Sign(priv, cp.Event{Kind: cp.KindPredict, Channel: "crypto", CreatedAt: now.Unix(), Content: string(body)})
			if err := r.publish(ctx, ev); err != nil {
				errs = append(errs, fmt.Errorf("predict ask: %w", err))
				continue
			}
			r.logf("newsbot: asked %q", q.Q)
			n++
		}
	}
	return n, errors.Join(errs...)
}

// ownPredictions reads the bot's questions since a time from the relays,
// and which of them it already answered.
func (r *Runner) ownPredictions(ctx context.Context, pub string, since int64) ([]cp.Event, map[string]bool, error) {
	seen := map[string]cp.Event{}
	answered := map[string]bool{}
	var errs []error
	ok := false
	for _, base := range r.Relays {
		var out struct {
			Data []cp.Event `json:"data"`
		}
		if err := r.getJSON(ctx, fmt.Sprintf("%s/v1/relay/predictions?since=%d&limit=20000", base, since), &out); err != nil {
			errs = append(errs, err)
			continue
		}
		ok = true
		for _, e := range out.Data {
			if e.PubKey != pub || cp.Validate(e, r.now()) != nil {
				continue
			}
			switch e.Kind {
			case cp.KindPredict:
				seen[e.ID] = e
			case cp.KindResolve:
				answered[e.ReplyTo] = true
			}
		}
	}
	if !ok {
		return nil, nil, errors.Join(errs...)
	}
	list := make([]cp.Event, 0, len(seen))
	for _, e := range seen {
		list = append(list, e)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].CreatedAt < list[j].CreatedAt })
	return list, answered, nil
}
