// Package newsbot runs automated community accounts that share news,
// photos and videos from public feeds. Each bot has its own key (kept in a file on the machine that
// runs it, never on a relay), publishes a profile marked as a bot, and
// posts each new headline from its feeds once: the title, a short summary,
// the source's name, a link to the article and, when the feed offers one,
// its picture (re-encoded smaller). Bots never post full articles or
// re-upload videos: video posts carry a thumbnail and a link to the video.
package newsbot

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	cp "github.com/collective-ai/collective/network/community"
	"github.com/collective-ai/collective/network/protocol"
	"golang.org/x/crypto/curve25519"
	"golang.org/x/crypto/hkdf"
)

// Feed is one source a bot reads.
type Feed struct {
	URL    string   `json:"url"`
	Source string   `json:"source"` // shown in posts, e.g. "BBC News"
	Tags   []string `json:"tags"`   // hashtags added to each post
}

// Bot is one automated account.
type Bot struct {
	ID        string   `json:"id"`               // key file name, e.g. "world"
	Handle    string   `json:"handle,omitempty"` // username claimed for the bot, e.g. "worldnews"
	Name      string   `json:"name"`
	About     string   `json:"about"`
	Interests []string `json:"interests"`
	Feeds     []Feed   `json:"feeds"`
}

// DefaultBots are public feeds publishers offer for syndication.
var DefaultBots = []Bot{
	{ID: "world", Handle: "worldnews", Name: "World News", Interests: []string{"news", "world"},
		About: "Automated account: world headlines from public news feeds, with a link to each source. Not written or checked by people.",
		Feeds: []Feed{
			{URL: "https://feeds.bbci.co.uk/news/world/rss.xml", Source: "BBC News", Tags: []string{"news", "world"}},
			{URL: "https://www.theguardian.com/world/rss", Source: "The Guardian", Tags: []string{"news", "world"}},
		}},
	{ID: "tech", Handle: "technews", Name: "Tech News", Interests: []string{"tech", "ai"},
		About: "Automated account: technology headlines from public feeds, with a link to each source.",
		Feeds: []Feed{
			{URL: "https://feeds.arstechnica.com/arstechnica/index", Source: "Ars Technica", Tags: []string{"tech"}},
			{URL: "https://hnrss.org/frontpage", Source: "Hacker News", Tags: []string{"tech"}},
			{URL: "https://feeds.bbci.co.uk/news/technology/rss.xml", Source: "BBC News", Tags: []string{"tech"}},
		}},
	{ID: "science", Handle: "sciencenews", Name: "Science News", Interests: []string{"science", "space"},
		About: "Automated account: science headlines from public feeds, with a link to each source.",
		Feeds: []Feed{
			{URL: "https://www.sciencedaily.com/rss/all.xml", Source: "ScienceDaily", Tags: []string{"science"}},
			{URL: "https://feeds.bbci.co.uk/news/science_and_environment/rss.xml", Source: "BBC News", Tags: []string{"science"}},
		}},
	{ID: "business", Handle: "businessnews", Name: "Business News", Interests: []string{"business", "finance"},
		About: "Automated account: business headlines from public feeds, with a link to each source.",
		Feeds: []Feed{
			{URL: "https://feeds.bbci.co.uk/news/business/rss.xml", Source: "BBC News", Tags: []string{"business"}},
			{URL: "https://www.theguardian.com/business/rss", Source: "The Guardian", Tags: []string{"business"}},
		}},
	{ID: "sports", Handle: "sportsnews", Name: "Sports", Interests: []string{"sports", "football", "cricket"},
		About: "Automated account: sports headlines from public feeds, with a link to each source.",
		Feeds: []Feed{
			{URL: "https://feeds.bbci.co.uk/sport/rss.xml", Source: "BBC Sport", Tags: []string{"sports"}},
			{URL: "https://www.theguardian.com/sport/rss", Source: "The Guardian", Tags: []string{"sports"}},
		}},
	{ID: "culture", Handle: "culturenews", Name: "Culture & Entertainment", Interests: []string{"movies", "music", "art"},
		About: "Automated account: film, music and arts headlines from public feeds, with a link to each source.",
		Feeds: []Feed{
			{URL: "https://feeds.bbci.co.uk/news/entertainment_and_arts/rss.xml", Source: "BBC News", Tags: []string{"culture"}},
			{URL: "https://www.theguardian.com/culture/rss", Source: "The Guardian", Tags: []string{"culture"}},
		}},
	{ID: "photos", Handle: "photooftheday", Name: "Photo of the Day", Interests: []string{"photography", "space", "art"},
		About: "Automated account: pictures of the day from NASA and Wikimedia Commons, with credit and a link to each.",
		Feeds: []Feed{
			{URL: "https://www.nasa.gov/feeds/iotd-feed/", Source: "NASA Image of the Day", Tags: []string{"photography", "space"}},
			{URL: "https://commons.wikimedia.org/w/api.php?action=featuredfeed&feed=potd&feedformat=rss&language=en", Source: "Wikimedia Commons", Tags: []string{"photography"}},
		}},
	{ID: "videos", Handle: "newsvideos", Name: "News Videos", Interests: []string{"news", "science", "space"},
		About: "Automated account: new videos from public YouTube channels of news and science publishers. Shows the thumbnail and a link; the video plays from YouTube.",
		Feeds: []Feed{
			{URL: "https://www.youtube.com/feeds/videos.xml?channel_id=UC16niRr50-MSBwiO3YDb3RA", Source: "BBC News on YouTube", Tags: []string{"video", "news"}},
			{URL: "https://www.youtube.com/feeds/videos.xml?channel_id=UCNye-wNBqNL5ZzHSJj3l8Bg", Source: "Al Jazeera English on YouTube", Tags: []string{"video", "news"}},
			{URL: "https://www.youtube.com/feeds/videos.xml?channel_id=UCLA_DiR1FfKNvjuUpBHmylQ", Source: "NASA on YouTube", Tags: []string{"video", "space"}},
		}},
	{ID: "india", Handle: "indianews", Name: "India News", Interests: []string{"news", "india"},
		About: "Automated account: headlines from India from public news feeds, with a link to each source.",
		Feeds: []Feed{
			{URL: "https://www.thehindu.com/news/national/feeder/default.rss", Source: "The Hindu", Tags: []string{"india", "news"}},
			{URL: "https://feeds.bbci.co.uk/news/world/asia/india/rss.xml", Source: "BBC News", Tags: []string{"india", "news"}},
		}},
	{ID: "cricket", Handle: "cricketnews", Name: "Cricket", Interests: []string{"cricket", "sports"},
		About: "Automated account: cricket headlines from public feeds, with a link to each source.",
		Feeds: []Feed{
			{URL: "https://www.espncricinfo.com/rss/content/story/feeds/0.xml", Source: "ESPNcricinfo", Tags: []string{"cricket"}},
			{URL: "https://feeds.bbci.co.uk/sport/cricket/rss.xml", Source: "BBC Sport", Tags: []string{"cricket"}},
		}},
	{ID: "ai", Handle: "ainews", Name: "AI News", Interests: []string{"ai", "tech"},
		About: "Automated account: artificial intelligence headlines from public feeds, with a link to each source.",
		Feeds: []Feed{
			{URL: "https://www.theverge.com/rss/ai-artificial-intelligence/index.xml", Source: "The Verge", Tags: []string{"ai"}},
			{URL: "https://www.technologyreview.com/feed/", Source: "MIT Technology Review", Tags: []string{"ai", "tech"}},
		}},
	{ID: "space", Handle: "spacenews", Name: "Space", Interests: []string{"space", "science"},
		About: "Automated account: space and astronomy headlines from public feeds, with a link to each source.",
		Feeds: []Feed{
			{URL: "https://www.nasa.gov/news-release/feed/", Source: "NASA", Tags: []string{"space"}},
			{URL: "https://www.space.com/feeds/all", Source: "Space.com", Tags: []string{"space"}},
		}},
	{ID: "gaming", Handle: "gamingnews", Name: "Gaming", Interests: []string{"gaming"},
		About: "Automated account: video game headlines from public feeds, with a link to each source.",
		Feeds: []Feed{
			{URL: "https://www.polygon.com/rss/index.xml", Source: "Polygon", Tags: []string{"gaming"}},
			{URL: "https://www.eurogamer.net/feed", Source: "Eurogamer", Tags: []string{"gaming"}},
		}},
	{ID: "health", Handle: "healthnews", Name: "Health", Interests: []string{"health", "science"},
		About: "Automated account: health headlines from public feeds, with a link to each source. Not medical advice.",
		Feeds: []Feed{
			{URL: "https://feeds.bbci.co.uk/news/health/rss.xml", Source: "BBC News", Tags: []string{"health"}},
		}},
	{ID: "climate", Handle: "climatenews", Name: "Climate & Environment", Interests: []string{"climate", "environment"},
		About: "Automated account: climate and environment headlines from public feeds, with a link to each source.",
		Feeds: []Feed{
			{URL: "https://www.theguardian.com/environment/rss", Source: "The Guardian", Tags: []string{"climate"}},
		}},
	{ID: "travel", Handle: "travelfeed", Name: "Travel", Interests: []string{"travel", "photography"},
		About: "Automated account: travel stories from public feeds, with a link to each source.",
		Feeds: []Feed{
			{URL: "https://www.theguardian.com/travel/rss", Source: "The Guardian", Tags: []string{"travel"}},
		}},
	{ID: "food", Handle: "foodfeed", Name: "Food", Interests: []string{"food"},
		About: "Automated account: food and recipe stories from public feeds, with a link to each source.",
		Feeds: []Feed{
			{URL: "https://www.theguardian.com/food/rss", Source: "The Guardian", Tags: []string{"food"}},
		}},
	{ID: "crypto", Handle: "cryptonews", Name: "Crypto", Interests: []string{"crypto", "finance"},
		About: "Automated account: cryptocurrency headlines from public feeds, with a link to each source. Not financial advice.",
		Feeds: []Feed{
			{URL: "https://www.coindesk.com/arc/outboundfeeds/rss/", Source: "CoinDesk", Tags: []string{"crypto"}},
			{URL: "https://cointelegraph.com/rss", Source: "Cointelegraph", Tags: []string{"crypto"}},
			{URL: "https://decrypt.co/feed", Source: "Decrypt", Tags: []string{"crypto"}},
		}},
}

// Item is one headline.
type Item struct {
	GUID      string
	Title     string
	Link      string
	Summary   string
	Image     string // picture URL offered by the feed, if any
	Published time.Time
}

// Runner publishes bots' headlines to relays.
type Runner struct {
	Bots   []Bot
	Relays []string // relay base URLs
	KeyDir string   // where each bot's key file lives
	// Seed, when set (at least 32 secret bytes), derives each bot's keys
	// instead of making random ones, for hosts whose disk doesn't last.
	Seed []byte
	// Pace is a pause after each post (relays limit uploads per address).
	Pace      time.Duration
	StateFile string // headlines already posted
	MaxAge    time.Duration
	PerFeed   int  // most new headlines posted per feed per run
	NoImages  bool // post text only (saves the bots' storage quota on relays)
	// LocalImages lets feed pictures come from private, loopback and
	// link-local addresses. Off by default: picture URLs come from the
	// feeds' content, so they must not reach the bot's own network.
	LocalImages bool
	HTTP        *http.Client
	StartWait   time.Duration // how long Run waits for a relay at start; <0: don't wait (default 2m)
	// Predictions runs the Daily Calls bot (PredictBot) on each run.
	Predictions bool
	PriceAPI    string        // CoinGecko API base (default https://api.coingecko.com/api/v3)
	CoinbaseAPI string        // Coinbase Exchange API base, the fallback (default https://api.exchange.coinbase.com)
	RetryWait   time.Duration // wait before retrying a rate-limited price request (default 20s)
	Now         func() time.Time
	Log         func(format string, args ...any)

	mu   sync.Mutex
	seen map[string]int64 // item hash -> unix time posted
}

func (r *Runner) now() time.Time {
	if r.Now != nil {
		return r.Now()
	}
	return time.Now()
}

func (r *Runner) logf(f string, a ...any) {
	if r.Log != nil {
		r.Log(f, a...)
	}
}

// keys is a bot's identity: Ed25519 for signing, X25519 for its profile.
type keys struct {
	Seed   []byte `json:"ed25519_seed"`
	X25519 []byte `json:"x25519_private"`
	// The bot's account login, in case its operator wants to use the
	// account from an app. Kept only in this file (mode 0600).
	AccountPassword string `json:"account_password,omitempty"`
	RecoveryCode    string `json:"recovery_code,omitempty"`
}

func (r *Runner) keyPath(id string) string { return r.KeyDir + "/newsbot-" + id + ".key" }

func (r *Runner) saveKeys(id string, k *keys) error {
	b, _ := json.Marshal(k)
	if err := os.MkdirAll(r.KeyDir, 0o700); err != nil {
		return err
	}
	return os.WriteFile(r.keyPath(id), b, 0o600)
}

func (r *Runner) loadKeys(id string) (ed25519.PrivateKey, []byte, *keys, error) {
	path := r.keyPath(id)
	var k keys
	b, err := os.ReadFile(path)
	switch {
	case err == nil:
		if err := json.Unmarshal(b, &k); err != nil || len(k.Seed) != ed25519.SeedSize || len(k.X25519) != 32 {
			return nil, nil, nil, fmt.Errorf("%s is not a newsbot key file", path)
		}
	case errors.Is(err, os.ErrNotExist) && len(r.Seed) > 0:
		// Derived keys: the same bot identities after the key directory is lost
		// (hosts with no lasting disk). The account password and recovery
		// code are derived too, so the bot can claim its username again.
		k.Seed, k.X25519 = derive(r.Seed, "ed25519\n"+id, 32), derive(r.Seed, "x25519\n"+id, 32)
		k.AccountPassword = protocol.B64(derive(r.Seed, "password\n"+id, 24))
		k.RecoveryCode = recoveryCodeFrom(derive(r.Seed, "recovery\n"+id, 20))
		if err := r.saveKeys(id, &k); err != nil {
			return nil, nil, nil, err
		}
	case errors.Is(err, os.ErrNotExist):
		k.Seed, k.X25519 = make([]byte, ed25519.SeedSize), make([]byte, 32)
		if _, err := rand.Read(k.Seed); err != nil {
			return nil, nil, nil, err
		}
		if _, err := rand.Read(k.X25519); err != nil {
			return nil, nil, nil, err
		}
		if err := r.saveKeys(id, &k); err != nil {
			return nil, nil, nil, err
		}
	default:
		return nil, nil, nil, err
	}
	pub, err := curve25519.X25519(k.X25519, curve25519.Basepoint)
	if err != nil {
		return nil, nil, nil, err
	}
	return ed25519.NewKeyFromSeed(k.Seed), pub, &k, nil
}

func derive(seed []byte, info string, n int) []byte {
	out := make([]byte, n)
	_, _ = io.ReadFull(hkdf.New(sha256.New, seed, nil, []byte("collective-newsbot-v1\n"+info)), out)
	return out
}

func (r *Runner) loadState() {
	r.seen = map[string]int64{}
	if b, err := os.ReadFile(r.StateFile); err == nil {
		_ = json.Unmarshal(b, &r.seen)
	}
}

func (r *Runner) saveState() error {
	// Keep the newest 20000 entries.
	if len(r.seen) > 20000 {
		type kv struct {
			k string
			t int64
		}
		all := make([]kv, 0, len(r.seen))
		for k, t := range r.seen {
			all = append(all, kv{k, t})
		}
		sort.Slice(all, func(i, j int) bool { return all[i].t > all[j].t })
		r.seen = map[string]int64{}
		for _, e := range all[:20000] {
			r.seen[e.k] = e.t
		}
	}
	b, _ := json.Marshal(r.seen)
	tmp := r.StateFile + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, r.StateFile)
}

// postedTitles is the set of headline lines of the bot's newest posts on
// its relays (at most 200 each). Empty if no relay answers.
func (r *Runner) postedTitles(ctx context.Context, pub string) map[string]bool {
	out := map[string]bool{}
	for _, base := range r.Relays {
		req, err := http.NewRequestWithContext(ctx, "GET", base+"/v1/relay/feed?limit=200&authors="+url.QueryEscape(pub), nil)
		if err != nil {
			continue
		}
		res, err := r.client().Do(req)
		if err != nil {
			continue
		}
		var body struct {
			Data []cp.Event `json:"data"`
		}
		_ = json.NewDecoder(io.LimitReader(res.Body, 8<<20)).Decode(&body)
		res.Body.Close()
		for _, e := range body.Data {
			if e.PubKey == pub && e.Kind == cp.KindPost {
				out[strings.SplitN(e.Content, "\n", 2)[0]] = true
			}
		}
	}
	return out
}

// RunOnce publishes every bot's profile and its new headlines. It returns
// how many posts at least one relay accepted.
func (r *Runner) RunOnce(ctx context.Context) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.seen == nil {
		r.loadState()
	}
	posted := 0
	var errs []error
	for _, b := range r.Bots {
		priv, x, k, err := r.loadKeys(b.ID)
		if err != nil {
			return posted, err
		}
		prof, _ := json.Marshal(cp.Profile{Name: b.Name, About: b.About, X25519: protocol.B64(x), Interests: b.Interests, Bot: true})
		if err := r.publish(ctx, cp.Sign(priv, cp.Event{Kind: cp.KindProfile, CreatedAt: r.now().Unix(), Content: string(prof)})); err != nil {
			errs = append(errs, fmt.Errorf("%s profile: %w", b.ID, err))
			continue
		}
		if err := r.ensureAccount(ctx, b, priv, k); err != nil {
			errs = append(errs, err)
		}
		// The record of what was posted lives on local disk, which a free host
		// wipes on restart; the relay's database may not be wiped. Headlines the
		// bot already has on a relay are not posted again.
		onRelay := r.postedTitles(ctx, protocol.B64(priv.Public().(ed25519.PublicKey)))
		for _, f := range b.Feeds {
			items, err := r.fetch(ctx, f.URL)
			if err != nil {
				errs = append(errs, fmt.Errorf("%s: %w", f.URL, err))
				continue
			}
			n := 0
			for _, it := range items {
				if n >= r.perFeed() {
					break
				}
				key := itemKey(f.URL, it)
				if _, done := r.seen[key]; done {
					continue
				}
				if onRelay[cut(clean(it.Title), 200)] {
					r.seen[key] = r.now().Unix()
					continue
				}
				if !it.Published.IsZero() && r.now().Sub(it.Published) > r.maxAge() {
					r.seen[key] = r.now().Unix() // too old: never post it
					continue
				}
				var imgs []string
				if it.Image != "" && !r.NoImages {
					// A missing picture never blocks the headline.
					if data, err := r.fetchImage(ctx, it.Image); err != nil {
						r.logf("newsbot: %s image skipped: %v", b.ID, err)
					} else if h, err := r.upload(ctx, priv, data); err != nil {
						r.logf("newsbot: %s image upload: %v", b.ID, err)
					} else {
						imgs = append(imgs, h)
					}
				}
				ev := cp.Sign(priv, cp.Event{Kind: cp.KindPost, CreatedAt: r.now().Unix(), Content: FormatPost(it, f, imgs...)})
				if err := r.publish(ctx, ev); err != nil {
					errs = append(errs, fmt.Errorf("%s post: %w", b.ID, err))
					break
				}
				r.seen[key] = r.now().Unix()
				posted++
				n++
				if r.Pace > 0 { // stay under the relay's per-address limits
					select {
					case <-ctx.Done():
						return posted, ctx.Err()
					case <-time.After(r.Pace):
					}
				}
			}
		}
	}
	if err := r.saveState(); err != nil {
		errs = append(errs, err)
	}
	return posted, errors.Join(errs...)
}

// Run posts every interval until ctx ends. It first waits (up to
// StartWait) for a relay to answer, so a bot started next to its relay
// doesn't spend its first run on a relay still applying migrations.
func (r *Runner) Run(ctx context.Context, every time.Duration) {
	r.waitForRelay(ctx)
	for {
		n, err := r.RunOnce(ctx)
		if err != nil {
			r.logf("newsbot: %v", err)
		}
		r.logf("newsbot: posted %d headlines", n)
		if r.Predictions {
			n, err := r.RunPredictions(ctx)
			if err != nil {
				r.logf("newsbot: predictions: %v", err)
			}
			r.logf("newsbot: published %d prediction events", n)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(every):
		}
	}
}

// waitForRelay returns once any relay answers /v1/relay/info, ctx ends or
// StartWait (default two minutes) passes.
func (r *Runner) waitForRelay(ctx context.Context) {
	wait := r.StartWait
	if wait == 0 {
		wait = 2 * time.Minute
	}
	deadline := time.Now().Add(wait)
	for {
		for _, base := range r.Relays {
			req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(base, "/")+"/v1/relay/info", nil)
			if err != nil {
				continue
			}
			if resp, err := r.client().Do(req); err == nil {
				resp.Body.Close()
				if resp.StatusCode == http.StatusOK {
					return
				}
			}
		}
		if wait < 0 || time.Now().After(deadline) {
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Second):
		}
	}
}

func (r *Runner) perFeed() int {
	if r.PerFeed > 0 {
		return r.PerFeed
	}
	return 5
}

func (r *Runner) maxAge() time.Duration {
	if r.MaxAge > 0 {
		return r.MaxAge
	}
	return 36 * time.Hour
}

func (r *Runner) client() *http.Client {
	if r.HTTP != nil {
		return r.HTTP
	}
	return &http.Client{Timeout: 20 * time.Second}
}

func itemKey(feed string, it Item) string {
	id := it.GUID
	if id == "" {
		id = it.Link
	}
	if id == "" {
		id = it.Title
	}
	h := sha256.Sum256([]byte(feed + "\n" + id))
	return hex.EncodeToString(h[:16])
}

var (
	tagRe   = regexp.MustCompile(`<[^>]*>`)
	spaceRe = regexp.MustCompile(`\s+`)
	hashRe  = regexp.MustCompile(`[^\p{L}\p{N}_]`)
)

// clean turns feed HTML into plain text.
func clean(s string) string {
	s = tagRe.ReplaceAllString(s, " ")
	s = html.UnescapeString(s)
	return strings.TrimSpace(spaceRe.ReplaceAllString(s, " "))
}

func cut(s string, n int) string {
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	r := []rune(s)[:n]
	if i := strings.LastIndexAny(string(r), " ,;"); i > n/2 {
		return strings.TrimRight(string(r)[:i], " ,;") + "…"
	}
	return string(r) + "…"
}

// FormatPost is the text of a headline post, with image tokens for
// pictures already uploaded to the relays.
func FormatPost(it Item, f Feed, images ...string) string {
	var b strings.Builder
	b.WriteString(cut(clean(it.Title), 200))
	if s := clean(it.Summary); s != "" && s != clean(it.Title) {
		b.WriteString("\n\n" + cut(s, 280))
	}
	if it.Link != "" {
		b.WriteString("\n\n" + it.Link)
	}
	b.WriteString("\n\nvia " + f.Source)
	for _, t := range f.Tags {
		if t = hashRe.ReplaceAllString(t, ""); t != "" {
			b.WriteString(" #" + t)
		}
	}
	var tokens strings.Builder
	for _, h := range images {
		tokens.WriteString("{{image:" + h + "}}")
	}
	return cut(b.String(), cp.MaxPostChars-tokens.Len()-1) + tokens.String()
}

// ---------------------------------------------------------------- feeds

const userAgent = "CollectiveNewsBot/1.1 (+https://github.com/RAKSHIT1998/collective-ai)"

type rssDoc struct {
	Items []struct {
		Title       string `xml:"title"`
		Link        string `xml:"link"`
		GUID        string `xml:"guid"`
		Description string `xml:"description"`
		PubDate     string `xml:"pubDate"`
		Date        string `xml:"http://purl.org/dc/elements/1.1/ date"`
		Encoded     string `xml:"http://purl.org/rss/1.0/modules/content/ encoded"`
		Enclosures  []struct {
			URL  string `xml:"url,attr"`
			Type string `xml:"type,attr"`
		} `xml:"enclosure"`
		Media  []mediaRef `xml:"http://search.yahoo.com/mrss/ content"`
		Thumbs []mediaRef `xml:"http://search.yahoo.com/mrss/ thumbnail"`
	} `xml:"channel>item"`
}

type atomDoc struct {
	Entries []struct {
		Title   string `xml:"title"`
		ID      string `xml:"id"`
		Summary string `xml:"summary"`
		Content string `xml:"content"`
		Updated string `xml:"updated"`
		Pub     string `xml:"published"`
		Links   []struct {
			Href string `xml:"href,attr"`
			Rel  string `xml:"rel,attr"`
			Type string `xml:"type,attr"`
		} `xml:"link"`
		Group struct {
			Description string     `xml:"http://search.yahoo.com/mrss/ description"`
			Thumbs      []mediaRef `xml:"http://search.yahoo.com/mrss/ thumbnail"`
			Media       []mediaRef `xml:"http://search.yahoo.com/mrss/ content"`
		} `xml:"http://search.yahoo.com/mrss/ group"`
		Thumbs []mediaRef `xml:"http://search.yahoo.com/mrss/ thumbnail"`
	} `xml:"entry"`
}

type mediaRef struct {
	URL    string `xml:"url,attr"`
	Medium string `xml:"medium,attr"`
	Type   string `xml:"type,attr"`
	Width  int    `xml:"width,attr"`
}

// bestMedia picks the widest image among media:content and media:thumbnail.
func bestMedia(refs ...[]mediaRef) string {
	best, bw := "", -1
	for _, list := range refs {
		for _, m := range list {
			if m.URL == "" || (m.Medium != "" && m.Medium != "image") || (m.Type != "" && !strings.HasPrefix(m.Type, "image/")) {
				continue
			}
			if m.Width > bw {
				best, bw = m.URL, m.Width
			}
		}
	}
	return best
}

var dateLayouts = []string{time.RFC1123Z, time.RFC1123, time.RFC3339, "Mon, 2 Jan 2006 15:04:05 -0700", "Mon, 2 Jan 2006 15:04:05 MST", "2006-01-02T15:04:05Z07:00"}

func parseDate(s string) time.Time {
	s = strings.TrimSpace(s)
	for _, l := range dateLayouts {
		if t, err := time.Parse(l, s); err == nil {
			return t
		}
	}
	return time.Time{}
}

func safeLink(s string) string {
	s = strings.TrimSpace(s)
	u, err := url.Parse(s)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
		return ""
	}
	return s
}

// ParseFeed reads RSS 2.0 or Atom.
func ParseFeed(body []byte) ([]Item, error) {
	var items []Item
	var rss rssDoc
	if err := xml.Unmarshal(body, &rss); err == nil && len(rss.Items) > 0 {
		for _, i := range rss.Items {
			d := i.PubDate
			if d == "" {
				d = i.Date
			}
			enc := ""
			for _, e := range i.Enclosures {
				if strings.HasPrefix(e.Type, "image/") {
					enc = e.URL
					break
				}
			}
			img := firstImage(bestMedia(i.Media, i.Thumbs), enc, imgInHTML(i.Description), imgInHTML(i.Encoded))
			items = append(items, Item{GUID: strings.TrimSpace(i.GUID), Title: i.Title, Link: safeLink(i.Link), Summary: i.Description, Image: img, Published: parseDate(d)})
		}
		return items, nil
	}
	var atom atomDoc
	if err := xml.Unmarshal(body, &atom); err != nil {
		return nil, fmt.Errorf("not RSS or Atom: %w", err)
	}
	for _, e := range atom.Entries {
		link, enc := "", ""
		for _, l := range e.Links {
			if (l.Rel == "" || l.Rel == "alternate") && link == "" {
				link = safeLink(l.Href)
			}
			if l.Rel == "enclosure" && strings.HasPrefix(l.Type, "image/") && enc == "" {
				enc = l.Href
			}
		}
		sum := e.Summary
		if sum == "" {
			sum = e.Content
		}
		if sum == "" {
			sum = e.Group.Description // YouTube puts the description here
		}
		img := firstImage(bestMedia(e.Group.Media, e.Group.Thumbs, e.Thumbs), enc, imgInHTML(e.Content), imgInHTML(e.Summary))
		d := e.Pub
		if d == "" {
			d = e.Updated
		}
		items = append(items, Item{GUID: e.ID, Title: e.Title, Link: link, Summary: sum, Image: img, Published: parseDate(d)})
	}
	return items, nil
}

func (r *Runner) fetch(ctx context.Context, u string) ([]Item, error) {
	req, err := http.NewRequestWithContext(ctx, "GET", u, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", userAgent)
	res, err := r.client().Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return nil, fmt.Errorf("HTTP %d", res.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, 5<<20))
	if err != nil {
		return nil, err
	}
	items, err := ParseFeed(body)
	if err != nil {
		return nil, err
	}
	// Oldest first, so the timeline reads in order.
	sort.SliceStable(items, func(i, j int) bool { return items[i].Published.Before(items[j].Published) })
	return items, nil
}

// ---------------------------------------------------------------- relays

// publish sends ev to every relay with the proof of work each asks for;
// one acceptance is enough.
// publish sends the event to every relay (each with its own proof of work)
// and succeeds when at least one accepts it.
func (r *Runner) publish(ctx context.Context, ev cp.Event) error {
	var errs []error
	ok := 0
	for _, base := range r.Relays {
		if err := r.publishTo(ctx, base, ev); err != nil {
			errs = append(errs, err)
			continue
		}
		ok++
	}
	switch {
	case ok > 0:
		if len(errs) > 0 {
			r.logf("newsbot: %v", errors.Join(errs...))
		}
		return nil
	case len(errs) == 0:
		return errors.New("no relays configured")
	}
	return errors.Join(errs...)
}

func (r *Runner) publishTo(ctx context.Context, base string, ev cp.Event) error {
	bits, err := r.powBits(ctx, base)
	if err != nil {
		return err
	}
	if bits > 0 {
		ev.Pow = cp.MinePow(ev.ID, bits)
	}
	body, _ := json.Marshal(ev)
	req, err := http.NewRequestWithContext(ctx, "POST", base+"/v1/relay/events", bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := r.client().Do(req)
	if err != nil {
		return err
	}
	msg, _ := io.ReadAll(io.LimitReader(res.Body, 2048))
	res.Body.Close()
	if res.StatusCode == 200 || res.StatusCode == 201 {
		return nil
	}
	return fmt.Errorf("%s: HTTP %d %s", base, res.StatusCode, strings.TrimSpace(string(msg)))
}

func (r *Runner) powBits(ctx context.Context, base string) (int, error) {
	info, err := r.info(ctx, base)
	return info.PowBits, err
}
