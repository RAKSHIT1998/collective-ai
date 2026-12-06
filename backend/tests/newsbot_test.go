package tests

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/collective-ai/collective/backend/internal/community"
	"github.com/collective-ai/collective/backend/internal/httpx"
	"github.com/collective-ai/collective/backend/internal/newsbot"
	cp "github.com/collective-ai/collective/network/community"
)

// A local feed stands in for a publisher (this test environment has no
// internet access); the relay is the real relay API on its own database.
func TestNewsbotPostsHeadlinesOnceAsABot(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx := context.Background()
	now := time.Now().UTC()
	rss := fmt.Sprintf(`<?xml version="1.0"?><rss version="2.0"><channel><title>Test wire</title>
<item><title>Rivers rise after record rain &amp; storms</title><link>https://news.example/rivers</link><guid>a1</guid>
<description><![CDATA[<p>Officials <b>urge</b> caution as water levels climb.</p>]]></description><pubDate>%s</pubDate></item>
<item><title>Old story</title><link>https://news.example/old</link><guid>a0</guid><pubDate>%s</pubDate></item>
<item><title>Bad link</title><link>javascript:alert(1)</link><guid>a2</guid><pubDate>%s</pubDate></item>
</channel></rss>`, now.Add(-time.Hour).Format(time.RFC1123Z), now.Add(-72*time.Hour).Format(time.RFC1123Z), now.Format(time.RFC1123Z))
	atom := fmt.Sprintf(`<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Tech</title>
<entry><title>New open model released</title><id>urn:x:1</id><link rel="alternate" href="https://tech.example/model"/>
<summary>Weights are available under an open licence.</summary><updated>%s</updated></entry></feed>`, now.Format(time.RFC3339))
	feeds := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/atom" {
			fmt.Fprint(w, atom)
			return
		}
		fmt.Fprint(w, rss)
	}))
	defer feeds.Close()

	svc := &community.Service{DB: openSchema(t, ctx, "newsbot")}
	mux := http.NewServeMux()
	(&community.RelayAPI{Svc: svc, Name: "news relay", PowBits: testPowBits}).Mount(mux)
	relay := httptest.NewServer(httpx.RelayCORS(mux))
	defer relay.Close()

	dir := t.TempDir()
	r := &newsbot.Runner{
		Bots: []newsbot.Bot{
			{ID: "world", Name: "World News 🤖", About: "Automated headlines", Interests: []string{"news"},
				Feeds: []newsbot.Feed{{URL: feeds.URL + "/rss", Source: "Test Wire", Tags: []string{"news", "world"}}}},
			{ID: "tech", Name: "Tech News 🤖", About: "Automated headlines", Interests: []string{"tech"},
				Feeds: []newsbot.Feed{{URL: feeds.URL + "/atom", Source: "Tech Example", Tags: []string{"tech"}}}},
		},
		Relays: []string{relay.URL}, KeyDir: dir, StateFile: dir + "/posted.json",
	}
	n, err := r.RunOnce(ctx)
	if err != nil || n != 3 { // the fresh RSS item, the bad-link item (posted without a link) and the Atom entry; the 3-day-old one is skipped
		t.Fatalf("first run: posted %d, err %v", n, err)
	}
	if n, err := r.RunOnce(ctx); err != nil || n != 0 {
		t.Fatalf("second run reposted: %d %v", n, err)
	}

	c := relayClient{t, relay.URL}
	var posts []cp.Event
	b, _ := json.Marshal(c.get("/v1/relay/explore")["data"])
	_ = json.Unmarshal(b, &posts)
	if len(posts) != 3 {
		t.Fatalf("relay has %d posts", len(posts))
	}
	var rivers *cp.Event
	for i := range posts {
		if err := cp.Validate(posts[i], time.Now()); err != nil {
			t.Fatalf("invalid post: %v", err)
		}
		if strings.HasPrefix(posts[i].Content, "Rivers rise") {
			rivers = &posts[i]
		}
		if strings.Contains(posts[i].Content, "javascript:") || strings.Contains(posts[i].Content, "Old story") {
			t.Fatalf("unsafe or stale item posted: %q", posts[i].Content)
		}
	}
	want := "Rivers rise after record rain & storms\n\nOfficials urge caution as water levels climb.\n\nhttps://news.example/rivers\n\nvia Test Wire #news #world"
	if rivers == nil || rivers.Content != want {
		t.Fatalf("post text:\n%v", rivers)
	}
	if !contains(ids(c.get("/v1/relay/tags/news")["data"]), rivers.ID) {
		t.Fatal("headline not found under #news")
	}
	// The author's profile says it is a bot.
	profs, _ := json.Marshal(c.get("/v1/relay/profiles?pubkeys=" + rivers.PubKey)["data"])
	if !strings.Contains(string(profs), `\"bot\":true`) {
		t.Fatalf("bot profile: %s", profs)
	}
	// Keys stay on the bot's machine, readable only by its owner.
	if st, err := os.Stat(dir + "/newsbot-world.key"); err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("key file: %v %v", st, err)
	}
}
