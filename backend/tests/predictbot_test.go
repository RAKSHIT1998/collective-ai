package tests

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/collective-ai/collective/backend/internal/community"
	"github.com/collective-ai/collective/backend/internal/httpx"
	"github.com/collective-ai/collective/backend/internal/newsbot"
	cp "github.com/collective-ai/collective/network/community"
)

// The Daily Calls bot asks a round of questions once a day, labelled as a
// bot, and answers each from the price history at the stated time. A local
// server stands in for CoinGecko (no internet here); prices are made up
// for the test.
func TestDailyCallsBotAsksAndAnswers(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx := context.Background()
	var clock atomic.Int64
	day := time.Now().UTC().Truncate(24 * time.Hour)
	clock.Store(day.Add(2 * time.Hour).Unix()) // 02:00 UTC
	now := func() time.Time { return time.Unix(clock.Load(), 0) }

	cg := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/simple/price":
			fmt.Fprint(w, `{"bitcoin":{"usd":91234.5},"ethereum":{"usd":3004.2},"solana":{"usd":140.5}}`)
		case strings.HasPrefix(r.URL.Path, "/coins/") && strings.HasSuffix(r.URL.Path, "/market_chart/range"):
			coin := strings.Split(r.URL.Path, "/")[2]
			from, _ := strconv.ParseInt(r.URL.Query().Get("from"), 10, 64)
			end := map[string]float64{"bitcoin": 91500, "ethereum": 2990, "solana": 150}[coin]
			// A point 3 minutes after the answer time, and one far outside the window.
			fmt.Fprintf(w, `{"prices":[[%d,1],[%d,%g]]}`, (from-3600)*1000, (from+15*60+180)*1000, end)
		default:
			http.NotFound(w, r)
		}
	}))
	defer cg.Close()

	svc := &community.Service{DB: openSchema(t, ctx, "predictbot"), Now: now}
	mux := http.NewServeMux()
	(&community.RelayAPI{Svc: svc, Name: "relay", PowBits: testPowBits}).Mount(mux)
	relay := httptest.NewServer(httpx.RelayCORS(mux))
	defer relay.Close()
	r := &newsbot.Runner{Relays: []string{relay.URL}, KeyDir: t.TempDir(), Now: now, PriceAPI: cg.URL, Predictions: true}

	n, err := r.RunPredictions(ctx)
	if err != nil || n != 3 {
		t.Fatalf("first run: %d %v", n, err)
	}
	if n, err := r.RunPredictions(ctx); err != nil || n != 0 {
		t.Fatalf("second run the same day asked again: %d %v", n, err)
	}
	c := relayClient{t, relay.URL}
	var evs []cp.Event
	raw, _ := json.Marshal(c.get("/v1/relay/predictions?since=0")["data"])
	_ = json.Unmarshal(raw, &evs)
	var qs []string
	var bot string
	var btc cp.Event
	for _, e := range evs {
		p, err := cp.ParsePrediction(e)
		if err != nil {
			t.Fatal(err)
		}
		qs = append(qs, p.Q)
		bot = e.PubKey
		if p.Oracle.Asset == "bitcoin" {
			btc = e
		}
	}
	when := day.Add(24 * time.Hour).Format("2 Jan")
	want := []string{
		"Will Bitcoin be above $91,200 at 00:00 UTC on " + when + "?",
		"Will Ethereum be above $3,000 at 00:00 UTC on " + when + "?",
		"Will Solana beat Ethereum today? (% change until 00:00 UTC on " + when + ")",
	}
	for _, w := range want {
		if !contains(qs, w) {
			t.Fatalf("questions %q, want %q", qs, w)
		}
	}
	prof := c.get("/v1/relay/profiles?pubkeys=" + bot)["data"].([]any)
	if len(prof) == 0 || !strings.Contains(prof[0].(map[string]any)["content"].(string), `"bot":true`) {
		t.Fatalf("bot profile %v", prof)
	}

	// A person buys shares; then the day ends and the bot answers from the prices.
	alice, _ := newKey()
	if st := c.publish(cp.Sign(alice, cp.Event{Kind: cp.KindTrade, Channel: "yes", ReplyTo: btc.ID, CreatedAt: now().Unix(), Content: `{"buy":250}`}), testPowBits); st != 201 {
		t.Fatalf("trade: %d", st)
	}
	if p, _ := cp.ParsePrediction(btc); p.Market != "lmsr" || p.B != 300 {
		t.Fatalf("bot questions should use the market maker: %+v", p)
	}
	clock.Store(day.Add(24*time.Hour + 30*time.Minute).Unix())
	if n, err := r.RunPredictions(ctx); err != nil || n != 6 { // 3 answers + the next day's 3 questions
		t.Fatalf("answer run: %d %v", n, err)
	}
	raw, _ = json.Marshal(c.get("/v1/relay/predictions/" + btc.ID)["data"])
	evs = nil
	_ = json.Unmarshal(raw, &evs)
	var answer *cp.Event
	for i, e := range evs {
		if e.Kind == cp.KindResolve {
			answer = &evs[i]
		}
	}
	if answer == nil || answer.Channel != "yes" || !strings.Contains(answer.Content, "$91,500, above $91,200") {
		t.Fatalf("answer %+v", answer)
	}
	all, _ := json.Marshal(c.get("/v1/relay/predictions?since=0")["data"])
	if !strings.Contains(string(all), `"channel":"no"`) || !strings.Contains(string(all), "solana +6.76%") {
		t.Fatalf("ETH should be no and the pair should show the changes: %s", all)
	}
}

func TestSettle(t *testing.T) {
	yes, _ := newsbot.Settle(&cp.Oracle{Op: "above", Asset: "bitcoin", Value: "100"}, map[string]float64{"bitcoin": 100.01})
	no, _ := newsbot.Settle(&cp.Oracle{Op: "above", Asset: "bitcoin", Value: "100"}, map[string]float64{"bitcoin": 100})
	beat, ev := newsbot.Settle(&cp.Oracle{Op: "beats", Asset: "a", Vs: "b", AssetStart: "10", VsStart: "100"}, map[string]float64{"a": 9.5, "b": 90})
	if yes != "yes" || no != "no" || beat != "yes" || !strings.Contains(ev, "-5.00%") {
		t.Fatal(yes, no, beat, ev)
	}
}

// CoinGecko rate-limits shared addresses (it did on Render): the bot then
// asks and answers from Coinbase Exchange's public prices instead.
func TestDailyCallsBotFallsBackToCoinbase(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx := context.Background()
	var clock atomic.Int64
	day := time.Now().UTC().Truncate(24 * time.Hour)
	clock.Store(day.Add(3 * time.Hour).Unix())
	now := func() time.Time { return time.Unix(clock.Load(), 0) }
	var geckoCalls atomic.Int64
	gecko := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		geckoCalls.Add(1)
		w.WriteHeader(429)
	}))
	defer gecko.Close()
	cb := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		prod := strings.Split(r.URL.Path, "/")[2]
		price := map[string]float64{"BTC-USD": 91234.5, "ETH-USD": 3004.2, "SOL-USD": 140.5}[prod]
		if strings.HasSuffix(r.URL.Path, "/ticker") {
			fmt.Fprintf(w, `{"price":"%g"}`, price)
			return
		}
		start, _ := time.Parse(time.RFC3339, r.URL.Query().Get("start"))
		at := start.Add(15 * time.Minute).Unix() // the answer time
		fmt.Fprintf(w, `[[%d,1,1,%g,1,1],[%d,1,1,%g,1,1]]`, at+300, price*2, at, price*0.9)
	}))
	defer cb.Close()

	svc := &community.Service{DB: openSchema(t, ctx, "predictbot_cb"), Now: now}
	mux := http.NewServeMux()
	(&community.RelayAPI{Svc: svc, Name: "relay", PowBits: testPowBits}).Mount(mux)
	relay := httptest.NewServer(httpx.RelayCORS(mux))
	defer relay.Close()
	r := &newsbot.Runner{Relays: []string{relay.URL}, KeyDir: t.TempDir(), Now: now, PriceAPI: gecko.URL, CoinbaseAPI: cb.URL, RetryWait: time.Millisecond, Predictions: true}
	if n, err := r.RunPredictions(ctx); err != nil || n != 3 {
		t.Fatalf("ask: %d %v", n, err)
	}
	if geckoCalls.Load() != 2 {
		t.Fatalf("CoinGecko should be tried once and retried once, got %d calls", geckoCalls.Load())
	}
	clock.Store(day.Add(24*time.Hour + 20*time.Minute).Unix())
	if n, err := r.RunPredictions(ctx); err != nil || n != 6 {
		t.Fatalf("answer: %d %v", n, err)
	}
	all, _ := json.Marshal(relayClient{t, relay.URL}.get("/v1/relay/predictions?since=0")["data"])
	// Bitcoin at the answer time: 91234.5*0.9 = 82111 < 91200, so "no".
	if !strings.Contains(string(all), "Coinbase price: $82,111, not above $91,200") {
		t.Fatalf("answers: %s", all)
	}
}
