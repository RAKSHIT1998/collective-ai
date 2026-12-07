package community

import (
	"context"
	"crypto/ed25519"
	"errors"
	"io"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/collective-ai/collective/backend/internal/httpx"
	cp "github.com/collective-ai/collective/network/community"
	"github.com/collective-ai/collective/network/protocol"
	"github.com/jackc/pgx/v5"
)

// RelayAPI is the open, account-free HTTP interface every relay serves
// under /v1/relay: coordinators and independent relays alike. Anyone can
// read public events; anyone can publish a signed event that carries enough
// proof of work (or that comes from an account on this relay). Reading your
// encrypted DMs and uploading images need a request signed by your
// community key. No account, email or phone number is involved.
type RelayAPI struct {
	Svc *Service
	// Name is shown to clients (for example "Collective relay, Berlin").
	Name string
	// PowBits is the proof of work an event or an upload needs.
	PowBits int
	// Account, when set, returns the user id of a request authenticated
	// with an account on this relay (coordinators); such users' bound keys
	// may publish without proof of work.
	Account func(r *http.Request) string
	// ClientIP returns the caller's address for rate limiting.
	ClientIP func(r *http.Request) string
	// Location, when set, is where the operator says this relay runs
	// (shown on maps). Optional and self-declared.
	Location *Location
	// Peers lists the relays this one federates with.
	Peers func() []string

	once sync.Once
	lim  *memLimiter
}

const (
	relayAuthMaxAge   = 5 * time.Minute
	relayEventsPerMin = 30 // per key, and 120 per IP
	relayReadsPerMin  = 600
	relayBlobsPerMin  = 20
)

// Mount adds the routes to mux.
func (a *RelayAPI) Mount(mux *http.ServeMux) {
	a.once.Do(func() { a.lim = newMemLimiter() })
	read := func(h httpx.HandlerFunc) http.HandlerFunc { return a.limit("read", relayReadsPerMin, httpx.H(h)) }
	mux.HandleFunc("GET /v1/relay/info", read(a.info))
	mux.HandleFunc("POST /v1/relay/events", a.limit("publish", 4*relayEventsPerMin, httpx.H(a.publish)))
	mux.HandleFunc("GET /v1/relay/events", read(a.events))
	mux.HandleFunc("GET /v1/relay/events/{id}/replies", read(a.replies))
	mux.HandleFunc("GET /v1/relay/stats", read(a.stats))
	mux.HandleFunc("GET /v1/relay/feed", read(a.feed))
	mux.HandleFunc("GET /v1/relay/explore", read(a.explore))
	mux.HandleFunc("GET /v1/relay/market", read(a.market))
	mux.HandleFunc("GET /v1/relay/predictions", read(a.predictions))
	mux.HandleFunc("GET /v1/relay/predictions/{id}", read(a.prediction))
	mux.HandleFunc("GET /v1/relay/accounts", read(a.accounts))
	mux.HandleFunc("GET /v1/relay/accounts/{handle}", read(a.accounts))
	mux.HandleFunc("GET /v1/relay/prekeys/{pubkey}", read(a.prekeys))
	mux.HandleFunc("GET /v1/relay/tags", read(a.tags))
	mux.HandleFunc("GET /v1/relay/tags/{tag}", read(a.tagged))
	mux.HandleFunc("GET /v1/relay/follows/{pubkey}", read(a.follows))
	mux.HandleFunc("GET /v1/relay/follows/{pubkey}/list", read(a.followList))
	mux.HandleFunc("GET /v1/relay/stories", read(a.stories))
	mux.HandleFunc("GET /v1/relay/groups/{id}", read(a.group))
	mux.HandleFunc("GET /v1/relay/discover", read(a.discover))
	mux.HandleFunc("GET /v1/relay/profiles", read(a.profiles))
	mux.HandleFunc("GET /v1/relay/channels", read(a.channels))
	mux.HandleFunc("GET /v1/relay/channels/{name}/posts", read(a.channelPosts))
	mux.HandleFunc("GET /v1/relay/inbox", read(a.inbox))
	mux.HandleFunc("PUT /v1/relay/blobs/{hash}", a.limit("blob", relayBlobsPerMin, httpx.H(a.putBlob)))
	mux.HandleFunc("GET /v1/relay/blobs/{hash}", read(a.getBlob))
}

func (a *RelayAPI) ip(r *http.Request) string {
	if a.ClientIP != nil {
		return a.ClientIP(r)
	}
	host, _, _ := strings.Cut(r.RemoteAddr, ":")
	return host
}

func (a *RelayAPI) limit(bucket string, perMin int, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !a.lim.allow(bucket+":"+a.ip(r), perMin) {
			httpx.WriteError(w, r, errRelayBusy)
			return
		}
		next(w, r)
	}
}

var (
	errRelayBusy  = httpx.E(429, "rate_limited", "too many requests to this relay; slow down")
	errNeedPow    = httpx.E(403, "proof_of_work_required", "this relay needs more proof of work on the event")
	errBadAuth    = httpx.E(401, "bad_signature", "the request signature is missing, stale or wrong")
	errHashBody   = httpx.Invalid("hash", "the body doesn't hash to the address in the path")
	errTooMany    = httpx.Invalid("limit", "too many items in one request")
	errRelayQuota = httpx.E(413, "storage_quota", "this key has reached its storage limit on this relay")
)

// Location is a relay's self-declared place.
type Location struct {
	Lat   float64 `json:"lat"`
	Lon   float64 `json:"lon"`
	Label string  `json:"label,omitempty"`
}

func (a *RelayAPI) info(w http.ResponseWriter, r *http.Request) error {
	peers := []string{}
	if a.Peers != nil {
		peers = a.Peers()
	}
	activity, err := a.Svc.Activity(r.Context())
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{
		"location": a.Location, "activity": activity,
		"name": a.Name, "software": "collective-relay", "protocol": 1,
		"pow_bits": a.PowBits, "upload_pow_bits": a.PowBits,
		"max_blob_bytes": MaxBlobBytes, "blob_quota_bytes": UserBlobQuota,
		"follows_network_moderation": a.Svc.netPub() != nil,
		"kinds":                      []string{cp.KindProfile, cp.KindPost, cp.KindDM, cp.KindDelete, cp.KindFollow, cp.KindReaction, cp.KindRepost, cp.KindStory, cp.KindGroupMsg, cp.KindListing, cp.KindAccount, cp.KindPrekey, cp.KindPredict, cp.KindBet, cp.KindResolve, cp.KindTrade},
		"market_categories":          cp.MarketCategories,
		"predict_categories":         cp.PredictCategories,
		"peers":                      peers,
	})
	return nil
}

func (a *RelayAPI) publish(w http.ResponseWriter, r *http.Request) error {
	var e cp.Event
	if err := httpx.Decode(r, &e, 64<<10); err != nil {
		return err
	}
	if !a.lim.allow("key:"+e.PubKey, relayEventsPerMin) {
		return errRelayBusy
	}
	var stored bool
	var err error
	if uid := a.account(r); uid != "" {
		stored, err = a.Svc.Submit(r.Context(), uid, e)
	} else {
		if cp.PowBits(e.ID, e.Pow) < a.PowBits {
			return errNeedPow
		}
		stored, err = a.Svc.Publish(r.Context(), e)
	}
	if err != nil {
		return err
	}
	status := 201
	if !stored {
		status = 200
	}
	httpx.JSON(w, status, map[string]any{"id": e.ID, "stored": stored})
	return nil
}

func (a *RelayAPI) account(r *http.Request) string {
	if a.Account == nil || r.Header.Get("Authorization") == "" {
		return ""
	}
	return a.Account(r)
}

// signedKey checks the X-Collective-* signature headers and returns the key.
func (a *RelayAPI) signedKey(r *http.Request) (string, error) {
	pub := r.Header.Get("X-Collective-Pubkey")
	ts, _ := strconv.ParseInt(r.Header.Get("X-Collective-Ts"), 10, 64)
	if !cp.VerifyAuth(pub, r.Header.Get("X-Collective-Sig"), r.Method, r.URL.Path, ts, a.Svc.now(), relayAuthMaxAge) {
		return "", errBadAuth
	}
	return pub, nil
}

func list(r *http.Request, key string, max int) ([]string, error) {
	var out []string
	for _, v := range strings.Split(r.URL.Query().Get(key), ",") {
		if v = strings.TrimSpace(v); v != "" {
			out = append(out, v)
		}
	}
	if len(out) > max {
		return nil, errTooMany
	}
	return out, nil
}

func int64Query(r *http.Request, key string) int64 {
	v, _ := strconv.ParseInt(r.URL.Query().Get(key), 10, 64)
	return v
}

func data(w http.ResponseWriter, v any, err error) error {
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"data": v})
	return nil
}

func (a *RelayAPI) events(w http.ResponseWriter, r *http.Request) error {
	ids, err := list(r, "ids", 200)
	if err != nil {
		return err
	}
	evs, err := a.Svc.EventsByID(r.Context(), ids)
	return data(w, evs, err)
}

func (a *RelayAPI) replies(w http.ResponseWriter, r *http.Request) error {
	limit, err := httpx.IntQuery(r, "limit", 100, 1, 500)
	if err != nil {
		return err
	}
	evs, err := a.Svc.Replies(r.Context(), r.PathValue("id"), limit)
	return data(w, evs, err)
}

func (a *RelayAPI) stats(w http.ResponseWriter, r *http.Request) error {
	ids, err := list(r, "ids", 200)
	if err != nil {
		return err
	}
	st, err := a.Svc.EventStats(r.Context(), ids, r.URL.Query().Get("viewer"))
	return data(w, st, err)
}

func (a *RelayAPI) feed(w http.ResponseWriter, r *http.Request) error {
	authors, err := list(r, "authors", cp.MaxFollows+1)
	if err != nil {
		return err
	}
	limit, err := httpx.IntQuery(r, "limit", 50, 1, 200)
	if err != nil {
		return err
	}
	evs, err := a.Svc.Feed(r.Context(), authors, int64Query(r, "before"), limit)
	return data(w, evs, err)
}

func (a *RelayAPI) explore(w http.ResponseWriter, r *http.Request) error {
	limit, err := httpx.IntQuery(r, "limit", 50, 1, 200)
	if err != nil {
		return err
	}
	evs, err := a.Svc.Explore(r.Context(), int64Query(r, "before"), limit)
	return data(w, evs, err)
}

func (a *RelayAPI) market(w http.ResponseWriter, r *http.Request) error {
	limit, err := httpx.IntQuery(r, "limit", 50, 1, 200)
	if err != nil {
		return err
	}
	cat := r.URL.Query().Get("category")
	if cat != "" && !slices.Contains(cp.MarketCategories, cat) {
		return httpx.E(400, "bad_category", "unknown market category")
	}
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	if len(q) > 100 {
		return httpx.E(400, "bad_query", "search text is too long")
	}
	evs, err := a.Svc.Market(r.Context(), cat, q, int64Query(r, "before"), limit)
	return data(w, evs, err)
}

func (a *RelayAPI) predictions(w http.ResponseWriter, r *http.Request) error {
	limit, err := httpx.IntQuery(r, "limit", 5000, 1, 20000)
	if err != nil {
		return err
	}
	evs, err := a.Svc.Predictions(r.Context(), int64Query(r, "since"), limit)
	return data(w, evs, err)
}

func (a *RelayAPI) prediction(w http.ResponseWriter, r *http.Request) error {
	id := r.PathValue("id")
	if len(id) != 64 || strings.Trim(id, "0123456789abcdef") != "" {
		return httpx.Invalid("id", "not an event id")
	}
	evs, err := a.Svc.Prediction(r.Context(), id)
	return data(w, evs, err)
}

// accounts serves sign-ups by username (/accounts/{handle}) or by key
// (?pubkey=). The keys inside are encrypted; only the password or the
// recovery code opens them.
func (a *RelayAPI) accounts(w http.ResponseWriter, r *http.Request) error {
	handle, pubkey := r.PathValue("handle"), r.URL.Query().Get("pubkey")
	switch {
	case handle != "" && !cp.IsHandle(handle):
		return httpx.Invalid("handle", "usernames are 3 to 24 lowercase letters, digits or _")
	case handle == "" && pubkey == "":
		return httpx.Invalid("pubkey", "give a username or a pubkey")
	}
	evs, err := a.Svc.Accounts(r.Context(), handle, pubkey)
	return data(w, evs, err)
}

// prekeys serves the live device keys a sender encrypts a DM to.
func (a *RelayAPI) prekeys(w http.ResponseWriter, r *http.Request) error {
	pk := r.PathValue("pubkey")
	if b, err := protocol.FromB64(pk); err != nil || len(b) != ed25519.PublicKeySize {
		return httpx.Invalid("pubkey", "not a public key")
	}
	evs, err := a.Svc.Prekeys(r.Context(), pk)
	return data(w, evs, err)
}

func (a *RelayAPI) tags(w http.ResponseWriter, r *http.Request) error {
	t, err := a.Svc.TrendingTags(r.Context(), 30)
	return data(w, t, err)
}

func (a *RelayAPI) tagged(w http.ResponseWriter, r *http.Request) error {
	limit, err := httpx.IntQuery(r, "limit", 50, 1, 200)
	if err != nil {
		return err
	}
	evs, err := a.Svc.Tagged(r.Context(), strings.ToLower(r.PathValue("tag")), int64Query(r, "before"), limit)
	return data(w, evs, err)
}

func (a *RelayAPI) follows(w http.ResponseWriter, r *http.Request) error {
	fi, err := a.Svc.Follows(r.Context(), r.PathValue("pubkey"))
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, fi)
	return nil
}

func (a *RelayAPI) followList(w http.ResponseWriter, r *http.Request) error {
	evs, err := a.Svc.LatestFollowList(r.Context(), r.PathValue("pubkey"))
	return data(w, evs, err)
}

func (a *RelayAPI) stories(w http.ResponseWriter, r *http.Request) error {
	authors, err := list(r, "authors", cp.MaxFollows+1)
	if err != nil {
		return err
	}
	evs, err := a.Svc.Stories(r.Context(), authors, 500)
	return data(w, evs, err)
}

func (a *RelayAPI) group(w http.ResponseWriter, r *http.Request) error {
	id := r.PathValue("id")
	if !cp.IsGroupID(id) {
		return httpx.Invalid("id", "not a group id")
	}
	limit, err := httpx.IntQuery(r, "limit", 200, 1, 500)
	if err != nil {
		return err
	}
	evs, cursor, err := a.Svc.GroupMessages(r.Context(), id, int64Query(r, "after"), limit)
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"data": evs, "cursor": cursor})
	return nil
}

func (a *RelayAPI) discover(w http.ResponseWriter, r *http.Request) error {
	limit, err := httpx.IntQuery(r, "limit", 50, 1, 200)
	if err != nil {
		return err
	}
	evs, err := a.Svc.Discover(r.Context(), r.URL.Query().Get("intent"), limit)
	return data(w, evs, err)
}

func (a *RelayAPI) profiles(w http.ResponseWriter, r *http.Request) error {
	keys, err := list(r, "pubkeys", 200)
	if err != nil {
		return err
	}
	evs, err := a.Svc.Profiles(r.Context(), keys, r.URL.Query().Get("q"), 50)
	return data(w, evs, err)
}

func (a *RelayAPI) channels(w http.ResponseWriter, r *http.Request) error {
	chs, err := a.Svc.Channels(r.Context())
	return data(w, chs, err)
}

func (a *RelayAPI) channelPosts(w http.ResponseWriter, r *http.Request) error {
	ch := r.PathValue("name")
	if !cp.ValidChannel(ch) {
		return httpx.Invalid("name", "channel names are 1-32 lowercase letters, digits or hyphens")
	}
	limit, err := httpx.IntQuery(r, "limit", 50, 1, 200)
	if err != nil {
		return err
	}
	evs, err := a.Svc.ChannelPosts(r.Context(), ch, int64Query(r, "before"), limit)
	return data(w, evs, err)
}

// inbox returns the DMs sent to or by the signing key. The messages are
// end-to-end encrypted anyway; the signature keeps who-talks-to-whom from
// being listed by anyone who knows a public key.
func (a *RelayAPI) inbox(w http.ResponseWriter, r *http.Request) error {
	pub, err := a.signedKey(r)
	if err != nil {
		return err
	}
	limit, err := httpx.IntQuery(r, "limit", 200, 1, 500)
	if err != nil {
		return err
	}
	evs, cursor, err := a.Svc.DMsForKey(r.Context(), pub, int64Query(r, "after"), limit)
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"data": evs, "cursor": cursor})
	return nil
}

// putBlob stores an image under its hash. The request is signed by a
// community key (the quota is per key) and carries proof of work over the
// hash in X-Collective-Pow (unless it comes from an account on this relay),
// so filling a relay costs real compute.
func (a *RelayAPI) putBlob(w http.ResponseWriter, r *http.Request) error {
	pub, err := a.signedKey(r)
	if err != nil {
		return err
	}
	if !a.lim.allow("blobkey:"+pub, relayBlobsPerMin) {
		return errRelayBusy
	}
	hash := r.PathValue("hash")
	if a.account(r) == "" && cp.PowBits(hash, r.Header.Get("X-Collective-Pow")) < a.PowBits {
		return errNeedPow
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, MaxBlobBytes+1))
	if err != nil || len(body) > MaxBlobBytes {
		return ErrBlobTooLarge
	}
	if BlobHash(body) != hash {
		return errHashBody
	}
	if err := a.Svc.PutBlobForKey(r.Context(), pub, body); err != nil {
		return err
	}
	httpx.JSON(w, 201, map[string]any{"hash": hash, "size": len(body)})
	return nil
}

func (a *RelayAPI) getBlob(w http.ResponseWriter, r *http.Request) error {
	b, err := a.Svc.GetBlob(r.Context(), r.PathValue("hash"))
	if err != nil {
		return err
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	_, _ = w.Write(b)
	return nil
}

// Publish stores an event sent by anyone (the caller has checked its proof
// of work) and passes it on to peer relays. A deletion may only name the
// author's own event, as on Submit.
func (s *Service) Publish(ctx context.Context, e cp.Event) (bool, error) {
	if err := cp.Validate(e, s.now()); err != nil {
		return false, httpx.Invalid("event", err.Error())
	}
	if e.Kind == cp.KindDelete {
		var author string
		err := s.DB.QueryRow(ctx, `SELECT pubkey FROM community_events WHERE id=$1`, e.Content).Scan(&author)
		if err == nil && author != e.PubKey {
			return false, ErrNotAuthor
		} else if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return false, err
		}
	}
	stored, err := s.store(ctx, e, "relay")
	if err != nil {
		return false, err
	}
	if stored && s.Mesh != nil {
		s.Mesh.PublishEvent(ctx, e)
	}
	return stored, nil
}

// DMsForKey returns the DMs to or from one key after a local cursor.
func (s *Service) DMsForKey(ctx context.Context, pubkey string, after int64, limit int) ([]cp.Event, int64, error) {
	rows, err := s.DB.Query(ctx, `SELECT `+eventCols+`, seq FROM community_events
		WHERE kind='dm' AND NOT deleted AND seq > $2 AND (recipient=$1 OR pubkey=$1) ORDER BY seq LIMIT $3`, pubkey, after, limit)
	if err != nil {
		return nil, after, err
	}
	cursor := after
	evs, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (cp.Event, error) {
		var e cp.Event
		var seq int64
		err := r.Scan(&e.ID, &e.PubKey, &e.CreatedAt, &e.Kind, &e.Channel, &e.Recipient, &e.ReplyTo, &e.Content, &e.Sig, &seq)
		cursor = max(cursor, seq)
		return e, err
	})
	return evs, cursor, err
}

// PutBlobForKey stores a blob uploaded with a community-key signature
// (relays without accounts). The quota is per key.
func (s *Service) PutBlobForKey(ctx context.Context, pubkey string, data []byte) error {
	if len(data) == 0 || len(data) > MaxBlobBytes {
		return ErrBlobTooLarge
	}
	hash := BlobHash(data)
	return pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		if p, err := s.purged(ctx, tx, "", pubkey); err != nil || p {
			if p {
				return ErrRemoved
			}
			return err
		}
		var removed bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM community_removed_blobs WHERE hash=$1)`, hash).Scan(&removed); err != nil {
			return err
		}
		if removed {
			return ErrRemoved
		}
		var used int64
		if err := tx.QueryRow(ctx, `SELECT COALESCE(sum(size),0) FROM community_blobs WHERE uploader_key=$1`, pubkey).Scan(&used); err != nil {
			return err
		}
		if used+int64(len(data)) > UserBlobQuota {
			return errRelayQuota
		}
		_, err := tx.Exec(ctx, `INSERT INTO community_blobs (hash, data, size, uploader_key) VALUES ($1,$2,$3,$4) ON CONFLICT (hash) DO NOTHING`,
			hash, data, len(data), pubkey)
		return err
	})
}

// memLimiter is a fixed-window in-memory rate limiter, so a relay needs no
// Redis. Windows are per minute; old windows are dropped as they roll over.
type memLimiter struct {
	mu     sync.Mutex
	window int64
	counts map[string]int
}

func newMemLimiter() *memLimiter { return &memLimiter{counts: map[string]int{}} }

func (l *memLimiter) allow(key string, perMin int) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if w := time.Now().Unix() / 60; w != l.window {
		l.window, l.counts = w, map[string]int{}
	}
	l.counts[key]++
	return l.counts[key] <= perMin
}

// ParseLocation reads "lat,lon[,label]" (RELAY_LOCATION). Empty means none.
func ParseLocation(s string) (*Location, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return nil, nil
	}
	parts := strings.SplitN(s, ",", 3)
	if len(parts) < 2 {
		return nil, errors.New("RELAY_LOCATION must be lat,lon[,label]")
	}
	lat, err1 := strconv.ParseFloat(strings.TrimSpace(parts[0]), 64)
	lon, err2 := strconv.ParseFloat(strings.TrimSpace(parts[1]), 64)
	if err1 != nil || err2 != nil || lat < -90 || lat > 90 || lon < -180 || lon > 180 {
		return nil, errors.New("RELAY_LOCATION latitude must be -90..90 and longitude -180..180")
	}
	l := &Location{Lat: lat, Lon: lon}
	if len(parts) == 3 {
		l.Label = strings.TrimSpace(parts[2])
		if len(l.Label) > 60 {
			return nil, errors.New("RELAY_LOCATION label is longer than 60 characters")
		}
	}
	return l, nil
}
