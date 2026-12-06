package tests

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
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
	// A restart on a free host loses the local record but not (with an
	// outside database) the relay's: the same keys must not post again.
	restarted := &newsbot.Runner{Bots: r.Bots, Relays: r.Relays, KeyDir: dir, StateFile: dir + "/lost-record.json"}
	if n, err := restarted.RunOnce(ctx); err != nil || n != 0 {
		t.Fatalf("after losing its record the bot reposted: %d %v", n, err)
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

// Photos and videos: feed pictures are downloaded, shrunk and uploaded to
// the relay as images; YouTube-style entries post their thumbnail and the
// video link; each bot claims its username with an account event.
func TestNewsbotPostsPhotosVideosAndClaimsUsernames(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx := context.Background()
	now := time.Now().UTC()
	var pic bytes.Buffer
	img := image.NewRGBA(image.Rect(0, 0, 2400, 1600)) // bigger than the bot keeps
	for y := 0; y < 1600; y++ {
		for x := 0; x < 2400; x++ {
			img.Set(x, y, color.RGBA{uint8(x / 10), uint8(y / 7), 180, 255})
		}
	}
	_ = png.Encode(&pic, img)
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/pic.png":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(pic.Bytes())
		case "/not-image":
			w.Header().Set("Content-Type", "text/html")
			fmt.Fprint(w, "<html>")
		case "/photos":
			fmt.Fprintf(w, `<?xml version="1.0"?><rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel><title>Pics</title>
<item><title>Aurora over the fjord</title><link>https://pics.example/aurora</link><guid>p1</guid><pubDate>%s</pubDate>
<media:content url="%s/pic.png" medium="image" width="2400"/></item>
<item><title>Broken picture</title><link>https://pics.example/broken</link><guid>p2</guid><pubDate>%s</pubDate>
<enclosure url="%s/not-image" type="image/jpeg"/></item></channel></rss>`, now.Format(time.RFC1123Z), srv.URL, now.Format(time.RFC1123Z), srv.URL)
		case "/videos":
			fmt.Fprintf(w, `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/">
<entry><id>yt:video:abc123DEF45</id><title>Launch replay</title><link rel="alternate" href="https://www.youtube.com/watch?v=abc123DEF45"/>
<published>%s</published><media:group><media:title>Launch replay</media:title><media:description>The full launch, start to finish.</media:description>
<media:thumbnail url="%s/pic.png" width="480" height="360"/></media:group></entry></feed>`, now.Format(time.RFC3339), srv.URL)
		}
	}))
	defer srv.Close()

	svc := &community.Service{DB: openSchema(t, ctx, "newsbot_media")}
	mux := http.NewServeMux()
	(&community.RelayAPI{Svc: svc, Name: "media relay", PowBits: testPowBits}).Mount(mux)
	relay := httptest.NewServer(httpx.RelayCORS(mux))
	defer relay.Close()
	// A second relay that doesn't sync with the first: the bots post to both.
	svc2 := &community.Service{DB: openSchema(t, ctx, "newsbot_media2")}
	mux2 := http.NewServeMux()
	(&community.RelayAPI{Svc: svc2, Name: "second relay", PowBits: testPowBits}).Mount(mux2)
	relay2 := httptest.NewServer(httpx.RelayCORS(mux2))
	defer relay2.Close()
	dir := t.TempDir()
	r := &newsbot.Runner{
		Bots: []newsbot.Bot{
			{ID: "photos", Handle: "photooftheday", Name: "Photo of the Day 🤖", Feeds: []newsbot.Feed{{URL: srv.URL + "/photos", Source: "Pics", Tags: []string{"photography"}}}},
			{ID: "videos", Handle: "newsvideos", Name: "News Videos 🤖", Feeds: []newsbot.Feed{{URL: srv.URL + "/videos", Source: "Test channel", Tags: []string{"video"}}}},
			{ID: "bad", Handle: "admin", Name: "Reserved", Feeds: nil},
		},
		Relays: []string{relay.URL, relay2.URL}, KeyDir: dir, StateFile: dir + "/posted.json",
		LocalImages: true, // the test feed serves its pictures from 127.0.0.1
	}
	n, err := r.RunOnce(ctx)
	if n != 3 || err == nil || !strings.Contains(err.Error(), "not a valid username") {
		t.Fatalf("posted %d, err %v (want 3 and the reserved-name error)", n, err)
	}
	c := relayClient{t, relay.URL}
	var posts []cp.Event
	b, _ := json.Marshal(c.get("/v1/relay/explore")["data"])
	_ = json.Unmarshal(b, &posts)
	byTitle := map[string]cp.Event{}
	for _, p := range posts {
		byTitle[strings.SplitN(p.Content, "\n", 2)[0]] = p
	}
	aurora, video, broken := byTitle["Aurora over the fjord"], byTitle["Launch replay"], byTitle["Broken picture"]
	if refs := cp.ImageRefs(aurora.Content); len(refs) != 1 {
		t.Fatalf("photo post has no image: %q", aurora.Content)
	} else {
		data, err := svc.GetBlob(ctx, refs[0])
		if err != nil || len(data) > 500<<10 {
			t.Fatalf("blob: %d bytes, %v", len(data), err)
		}
		cfg, format, err := image.DecodeConfig(bytes.NewReader(data))
		if err != nil || format != "jpeg" || cfg.Width != 1080 || cfg.Height != 720 {
			t.Fatalf("stored image %s %dx%d %v", format, cfg.Width, cfg.Height, err)
		}
	}
	if len(cp.ImageRefs(broken.Content)) != 0 || broken.ID == "" {
		t.Fatalf("broken picture should post text only: %q", broken.Content)
	}
	if !strings.Contains(video.Content, "https://www.youtube.com/watch?v=abc123DEF45") || !strings.Contains(video.Content, "The full launch") || len(cp.ImageRefs(video.Content)) != 1 {
		t.Fatalf("video post: %q", video.Content)
	}
	for _, h := range []string{"photooftheday", "newsvideos"} {
		acc := c.get("/v1/relay/accounts/" + h)["data"].([]any)
		if len(acc) != 1 {
			t.Fatalf("@%s not claimed: %v", h, acc)
		}
	}
	kb, _ := os.ReadFile(dir + "/newsbot-photos.key")
	if !strings.Contains(string(kb), "account_password") || !strings.Contains(string(kb), "recovery_code") {
		t.Fatal("bot login not kept in its key file")
	}
	// A second run doesn't publish the account again.
	before := c.get("/v1/relay/accounts/photooftheday")["data"].([]any)[0].(map[string]any)["id"]
	if _, err := r.RunOnce(ctx); err != nil && !strings.Contains(err.Error(), "not a valid username") {
		t.Fatal(err)
	}
	if got := c.get("/v1/relay/accounts/photooftheday")["data"].([]any); len(got) != 1 || got[0].(map[string]any)["id"] != before {
		t.Fatal("account republished")
	}
	// Everything reached the second relay too, image included.
	c2 := relayClient{t, relay2.URL}
	if got := ids(c2.get("/v1/relay/explore")["data"]); len(got) != 3 || !contains(got, aurora.ID) {
		t.Fatalf("second relay has %v", got)
	}
	if _, err := svc2.GetBlob(ctx, cp.ImageRefs(aurora.Content)[0]); err != nil {
		t.Fatalf("second relay image: %v", err)
	}
	if len(c2.get("/v1/relay/accounts/newsvideos")["data"].([]any)) != 1 {
		t.Fatal("second relay doesn't know @newsvideos")
	}
	// A new handle in the config moves the bot to it and frees the old one.
	r.Bots[1].Handle = "videonews"
	r.Bots = r.Bots[:2]
	if _, err := r.RunOnce(ctx); err != nil {
		t.Fatal(err)
	}
	if len(c.get("/v1/relay/accounts/videonews")["data"].([]any)) != 1 || len(c.get("/v1/relay/accounts/newsvideos")["data"].([]any)) != 0 {
		t.Fatal("handle change not applied")
	}
	// Without LocalImages, picture addresses on the bot's own network are refused.
	r = &newsbot.Runner{Relays: []string{relay.URL}, KeyDir: dir, StateFile: dir + "/posted2.json",
		Bots: []newsbot.Bot{{ID: "photos2", Handle: "localpics", Name: "Pics 🤖", Feeds: []newsbot.Feed{{URL: srv.URL + "/photos", Source: "Pics", Tags: []string{"photography"}}}}}}
	if n, err := r.RunOnce(ctx); err != nil || n != 2 {
		t.Fatalf("posted %d, %v", n, err)
	}
	var mine []cp.Event
	b, _ = json.Marshal(c.get("/v1/relay/explore?limit=50")["data"])
	_ = json.Unmarshal(b, &mine)
	for _, p := range mine {
		if p.ID != aurora.ID && strings.HasPrefix(p.Content, "Aurora over the fjord") && len(cp.ImageRefs(p.Content)) != 0 {
			t.Fatal("picture fetched from a loopback address")
		}
	}
}
