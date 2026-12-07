package community

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"testing"
	"time"
)

func TestPredictionValidation(t *testing.T) {
	_, k, _ := ed25519.GenerateKey(rand.Reader)
	now := time.Now()
	at := now.Unix()
	mk := func(ch string, p Prediction) error {
		b, _ := json.Marshal(p)
		return Validate(Sign(k, Event{Kind: KindPredict, Channel: ch, CreatedAt: at, Content: string(b)}), now)
	}
	ok := Prediction{Q: "Will it rain in Pune tomorrow?", Closes: at + 3600, Resolves: at + 7200, Rule: "IMD report"}
	if err := mk("world", ok); err != nil {
		t.Fatal(err)
	}
	above := ok
	above.Oracle = &Oracle{Feed: "coingecko", Asset: "bitcoin", Op: "above", Value: "91000.5"}
	beats := ok
	beats.Oracle = &Oracle{Feed: "coingecko", Asset: "ethereum", Op: "beats", Vs: "solana", AssetStart: "3000", VsStart: "140.25"}
	for _, p := range []Prediction{above, beats} {
		if err := mk("crypto", p); err != nil {
			t.Fatal(err)
		}
	}
	bad := map[string]func(p *Prediction){
		"short question":  func(p *Prediction) { p.Q = "?" },
		"no rule":         func(p *Prediction) { p.Rule = " " },
		"closes too soon": func(p *Prediction) { p.Closes = at + 10 },
		"closes too late": func(p *Prediction) { p.Closes, p.Resolves = at+MaxPredictionOpen+1, at+MaxPredictionOpen+1 },
		"resolves early":  func(p *Prediction) { p.Resolves = p.Closes - 1 },
		"resolves late":   func(p *Prediction) { p.Resolves = p.Closes + MaxResolveDelay + 1 },
		"unknown feed":    func(p *Prediction) { p.Oracle = &Oracle{Feed: "x", Asset: "bitcoin", Op: "above", Value: "1"} },
		"above without $": func(p *Prediction) { p.Oracle = &Oracle{Feed: "coingecko", Asset: "bitcoin", Op: "above"} },
		"beats itself": func(p *Prediction) {
			p.Oracle = &Oracle{Feed: "coingecko", Asset: "a", Op: "beats", Vs: "a", AssetStart: "1", VsStart: "1"}
		},
		"beats no starts":  func(p *Prediction) { p.Oracle = &Oracle{Feed: "coingecko", Asset: "a", Op: "beats", Vs: "b"} },
		"unknown operator": func(p *Prediction) { p.Oracle = &Oracle{Feed: "coingecko", Asset: "a", Op: "below", Value: "1"} },
	}
	for name, f := range bad {
		p := ok
		f(&p)
		if err := mk("crypto", p); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	if err := mk("casino", ok); err == nil {
		t.Error("unknown category accepted")
	}
	target := Sign(k, Event{Kind: KindPost, CreatedAt: at, Content: "x"}).ID
	for _, c := range []struct {
		e  Event
		ok bool
	}{
		{Event{Kind: KindBet, Channel: "yes", ReplyTo: target, Content: "1"}, true},
		{Event{Kind: KindBet, Channel: "no", ReplyTo: target, Content: "10000"}, true},
		{Event{Kind: KindBet, Channel: "maybe", ReplyTo: target, Content: "5"}, false},
		{Event{Kind: KindBet, Channel: "yes", ReplyTo: target, Content: "10001"}, false},
		{Event{Kind: KindBet, Channel: "yes", ReplyTo: target, Content: "05"}, false},
		{Event{Kind: KindBet, Channel: "yes", Content: "5"}, false},
		{Event{Kind: KindResolve, Channel: "void", ReplyTo: target, Content: "cancelled"}, true},
		{Event{Kind: KindResolve, Channel: "later", ReplyTo: target}, false},
	} {
		c.e.CreatedAt = at
		if err := Validate(Sign(k, c.e), now); (err == nil) != c.ok {
			t.Errorf("%s %s %q: %v", c.e.Kind, c.e.Channel, c.e.Content, err)
		}
	}
}

func TestMarketMakerValidation(t *testing.T) {
	_, k, _ := ed25519.GenerateKey(rand.Reader)
	now := time.Now()
	at := now.Unix()
	mk := func(p Prediction) error {
		b, _ := json.Marshal(p)
		return Validate(Sign(k, Event{Kind: KindPredict, Channel: "fun", CreatedAt: at, Content: string(b)}), now)
	}
	base := Prediction{Q: "Will the test market work?", Closes: at + 3600, Resolves: at + 3600, Rule: "test"}
	for _, c := range []struct {
		market string
		b      int
		ok     bool
	}{{"lmsr", 200, true}, {"lmsr", MinLiquidity, true}, {"lmsr", 49, false}, {"lmsr", 10001, false}, {"", 200, false}, {"cpmm", 200, false}} {
		p := base
		p.Market, p.B = c.market, c.b
		if err := mk(p); (err == nil) != c.ok {
			t.Errorf("market %q b=%d: %v", c.market, c.b, err)
		}
	}
	target := Sign(k, Event{Kind: KindPost, CreatedAt: at, Content: "x"}).ID
	for _, c := range []struct {
		side, content string
		ok            bool
	}{
		{"yes", `{"buy":100}`, true},
		{"no", `{"buy":100,"min":"150.5"}`, true},
		{"yes", `{"sell":"12.345678"}`, true},
		{"yes", `{"sell":"0.000001","min":"0"}`, true},
		{"yes", `{"sell":"0"}`, false},
		{"yes", `{"sell":"1.1234567"}`, false},
		{"yes", `{"buy":0}`, false},
		{"yes", `{"buy":10001}`, false},
		{"yes", `{"buy":5,"sell":"1"}`, false},
		{"yes", `{}`, false},
		{"yes", `{"buy":5,"min":"-1"}`, false},
		{"maybe", `{"buy":5}`, false},
	} {
		err := Validate(Sign(k, Event{Kind: KindTrade, Channel: c.side, ReplyTo: target, CreatedAt: at, Content: c.content}), now)
		if (err == nil) != c.ok {
			t.Errorf("trade %s %s: %v", c.side, c.content, err)
		}
	}
}
