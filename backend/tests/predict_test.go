package tests

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/collective-ai/collective/backend/internal/community"
	"github.com/collective-ai/collective/backend/internal/httpx"
	cp "github.com/collective-ai/collective/network/community"
)

// Points-only predictions on a relay: bets are refused once a question
// closes (however they are dated), only the author answers, once, after it
// closes, and none of it can be deleted.
func TestRelayPredictionRules(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx := context.Background()
	var clock atomic.Int64
	start := time.Now().Unix()
	clock.Store(start)
	svc := &community.Service{DB: openSchema(t, ctx, "relay_predict"), Now: func() time.Time { return time.Unix(clock.Load(), 0) }}
	mux := http.NewServeMux()
	(&community.RelayAPI{Svc: svc, Name: "test", PowBits: testPowBits}).Mount(mux)
	srv := httptest.NewServer(httpx.RelayCORS(mux))
	defer srv.Close()
	c := relayClient{t, srv.URL}

	if kinds := c.get("/v1/relay/info")["kinds"].([]any); !containsAny(kinds, "predict") || !containsAny(kinds, "bet") || !containsAny(kinds, "resolve") {
		t.Fatalf("info kinds %v", kinds)
	}

	oracle, _ := newKey()
	alice, _ := newKey()
	bob, _ := newKey()
	closes := start + 3600
	q, _ := json.Marshal(cp.Prediction{Q: "Will Bitcoin be above $1 at the close? (test)", Closes: closes, Resolves: closes + 60, Rule: "CoinGecko USD price",
		Oracle: &cp.Oracle{Feed: "coingecko", Asset: "bitcoin", Op: "above", Value: "1"}})
	pred := cp.Sign(oracle, cp.Event{Kind: cp.KindPredict, Channel: "crypto", CreatedAt: start, Content: string(q)})
	if st := c.publish(pred, testPowBits); st != 201 {
		t.Fatalf("prediction: %d", st)
	}
	bad := cp.Sign(oracle, cp.Event{Kind: cp.KindPredict, Channel: "casino", CreatedAt: start, Content: string(q)})
	if st := c.publish(bad, testPowBits); st != 400 {
		t.Fatalf("prediction in an unknown category: %d", st)
	}

	bet := func(k []byte, side, pts string, at int64) cp.Event {
		return cp.Sign(k, cp.Event{Kind: cp.KindBet, Channel: side, ReplyTo: pred.ID, CreatedAt: at, Content: pts})
	}
	yes := bet(alice, "yes", "300", start+10)
	no := bet(bob, "no", "100", start+20)
	for _, e := range []cp.Event{yes, no} {
		if st := c.publish(e, testPowBits); st != 201 {
			t.Fatalf("bet: %d", st)
		}
	}
	for _, pts := range []string{"0", "10001", "-5", "1.5", "lots"} {
		if st := c.publish(bet(bob, "yes", pts, start+30), testPowBits); st != 400 {
			t.Fatalf("bet of %q points: %d", pts, st)
		}
	}
	orphan := cp.Sign(bob, cp.Event{Kind: cp.KindBet, Channel: "yes", ReplyTo: yes.ID, CreatedAt: start + 30, Content: "5"})
	if st := c.publish(orphan, testPowBits); st != 409 {
		t.Fatalf("bet on something that isn't a prediction: %d", st)
	}
	// Nobody can withdraw a bet.
	del := cp.Sign(bob, cp.Event{Kind: cp.KindDelete, CreatedAt: start + 40, Content: no.ID})
	if st := c.publish(del, testPowBits); st != 403 {
		t.Fatalf("deleting a bet: %d", st)
	}
	// Answers: not before it closes, not by someone else.
	early := cp.Sign(oracle, cp.Event{Kind: cp.KindResolve, Channel: "yes", ReplyTo: pred.ID, CreatedAt: start + 50, Content: "early"})
	if st := c.publish(early, testPowBits); st != 400 {
		t.Fatalf("resolving before close: %d", st)
	}

	// After it closes: a bet dated before the close is still refused.
	clock.Store(closes + int64(cp.MaxClockSkew/time.Second) + 5)
	if st := c.publish(bet(bob, "yes", "50", closes-1), testPowBits); st != 400 {
		t.Fatalf("backdated bet after close: %d", st)
	}
	imposter := cp.Sign(alice, cp.Event{Kind: cp.KindResolve, Channel: "yes", ReplyTo: pred.ID, CreatedAt: closes + 70, Content: "trust me"})
	if st := c.publish(imposter, testPowBits); st != 403 {
		t.Fatalf("resolve by someone else: %d", st)
	}
	answer := cp.Sign(oracle, cp.Event{Kind: cp.KindResolve, Channel: "yes", ReplyTo: pred.ID, CreatedAt: closes + 70, Content: "CoinGecko: $90,000"})
	if st := c.publish(answer, testPowBits); st != 201 {
		t.Fatalf("resolve: %d", st)
	}
	again := cp.Sign(oracle, cp.Event{Kind: cp.KindResolve, Channel: "no", ReplyTo: pred.ID, CreatedAt: closes + 80, Content: "changed my mind"})
	if st := c.publish(again, testPowBits); st != 409 {
		t.Fatalf("second answer: %d", st)
	}

	all := ids(c.get("/v1/relay/predictions?since=0")["data"])
	one := ids(c.get("/v1/relay/predictions/" + pred.ID)["data"])
	for _, want := range []string{pred.ID, yes.ID, no.ID, answer.ID} {
		if !contains(all, want) || !contains(one, want) {
			t.Fatalf("%s missing: %v / %v", want, all, one)
		}
	}
	if len(all) != 4 || len(one) != 4 {
		t.Fatalf("unexpected events: %v / %v", all, one)
	}
	// Spaces: the channel list works alongside timeline posts (no channel).
	tl := cp.Sign(alice, cp.Event{Kind: cp.KindPost, CreatedAt: clock.Load(), Content: "timeline post (test)"})
	sp := cp.Sign(bob, cp.Event{Kind: cp.KindPost, Channel: "cricket", CreatedAt: clock.Load(), Content: "space post (test)"})
	for _, e := range []cp.Event{tl, sp} {
		if st := c.publish(e, testPowBits); st != 201 {
			t.Fatalf("post: %d", st)
		}
	}
	chans, _ := json.Marshal(c.get("/v1/relay/channels")["data"])
	if !strings.Contains(string(chans), `"name":"cricket","posts_30d":1`) {
		t.Fatalf("channels %s", chans)
	}
	// A later window still brings the prediction the newer events refer to.
	later := ids(c.get("/v1/relay/predictions?since=" + itoa(start+15))["data"])
	if !contains(later, pred.ID) || !contains(later, no.ID) || contains(later, yes.ID) {
		t.Fatalf("since window: %v", later)
	}
}

func containsAny(list []any, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

func itoa(n int64) string { b, _ := json.Marshal(n); return string(b) }

// Market-maker questions take trades, not bets; a trade must be dated
// close to the relay's clock and can't be deleted.
func TestRelayTradeRules(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx := context.Background()
	var clock atomic.Int64
	start := time.Now().Unix()
	clock.Store(start)
	svc := &community.Service{DB: openSchema(t, ctx, "relay_trade"), Now: func() time.Time { return time.Unix(clock.Load(), 0) }}
	mux := http.NewServeMux()
	(&community.RelayAPI{Svc: svc, Name: "test", PowBits: testPowBits}).Mount(mux)
	srv := httptest.NewServer(httpx.RelayCORS(mux))
	defer srv.Close()
	c := relayClient{t, srv.URL}

	asker, _ := newKey()
	alice, _ := newKey()
	mk := func(market string, b int) cp.Event {
		q, _ := json.Marshal(cp.Prediction{Q: "Market maker test question " + market + "?", Closes: start + 3600, Resolves: start + 3600, Rule: "test", Market: market, B: b})
		e := cp.Sign(asker, cp.Event{Kind: cp.KindPredict, Channel: "fun", CreatedAt: start, Content: string(q)})
		if st := c.publish(e, testPowBits); st != 201 {
			t.Fatalf("prediction %q: %d", market, st)
		}
		return e
	}
	amm, pool := mk("lmsr", 200), mk("", 0)
	trade := func(p cp.Event, at int64, content string) cp.Event {
		return cp.Sign(alice, cp.Event{Kind: cp.KindTrade, Channel: "yes", ReplyTo: p.ID, CreatedAt: at, Content: content})
	}
	buy := trade(amm, start+5, `{"buy":100,"min":"1"}`)
	clock.Store(start + 10)
	if st := c.publish(buy, testPowBits); st != 201 {
		t.Fatalf("trade: %d", st)
	}
	if st := c.publish(trade(pool, start+10, `{"buy":100}`), testPowBits); st != 400 {
		t.Fatalf("trade on a pool question: %d", st)
	}
	bet := cp.Sign(alice, cp.Event{Kind: cp.KindBet, Channel: "yes", ReplyTo: amm.ID, CreatedAt: start + 10, Content: "100"})
	if st := c.publish(bet, testPowBits); st != 400 {
		t.Fatalf("bet on a market-maker question: %d", st)
	}
	clock.Store(start + 400)
	if st := c.publish(trade(amm, start+200, `{"sell":"10"}`), testPowBits); st != 400 {
		t.Fatalf("trade dated 200 s before the relay's clock: %d", st)
	}
	if st := c.publish(trade(amm, start+399, `{"sell":"10"}`), testPowBits); st != 201 {
		t.Fatalf("sell: %d", st)
	}
	del := cp.Sign(alice, cp.Event{Kind: cp.KindDelete, CreatedAt: start + 400, Content: buy.ID})
	if st := c.publish(del, testPowBits); st != 403 {
		t.Fatalf("deleting a trade: %d", st)
	}
	clock.Store(start + 3700)
	if st := c.publish(trade(amm, start+3700, `{"buy":5}`), testPowBits); st != 400 {
		t.Fatalf("trade after close: %d", st)
	}
	got := ids(c.get("/v1/relay/predictions/" + amm.ID)["data"])
	if len(got) != 3 || !contains(got, buy.ID) {
		t.Fatalf("market events %v", got)
	}
}
