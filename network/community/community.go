// Package community defines Collective AI's decentralised community protocol:
// signed events (profiles, channel posts, replies, direct messages,
// deletions) that any coordinator can relay and none can forge.
//
// An event's id is the SHA-256 of a canonical, length-prefixed encoding of
// its fields; its signature is Ed25519 by the author's key over that id.
// Relays verify both before storing or forwarding. Direct-message content is
// ciphertext produced on the sender's device (see apps/mobile/src/core/
// community.ts); relays never hold the keys to read it.
package community

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/collective-ai/collective/network/protocol"
)

// Event kinds.
const (
	KindProfile  = "profile"  // content: JSON {name, about, x25519, discover?}
	KindPost     = "post"     // content: text (+ image tokens); channel, or "" for the author's own timeline; reply_to optional
	KindDM       = "dm"       // content: JSON {v, nonce, ciphertext} encrypted on device
	KindDelete   = "delete"   // content: id of the author's own event to delete
	KindFollow   = "follow"   // content: JSON array of followed pubkeys; the latest one replaces earlier ones
	KindReaction = "reaction" // reply_to: the event reacted to; content: one emoji
	KindRepost   = "repost"   // reply_to: the event shared; content: optional quote
	KindStory    = "story"    // content: text and/or image tokens; gone 24 h after created_at
	KindGroupMsg = "gmsg"     // channel: group id; content: JSON {v, epoch, nonce, ciphertext} under the group key
	KindListing  = "listing"  // channel: market category; content: JSON Listing; removed with a delete
	KindAccount  = "account"  // channel: username; content: JSON Account (the key, encrypted on device); the newest per author counts
	KindPrekey   = "prekey"   // channel: device id; content: JSON Prekey, a short-lived DM key of one of the author's devices
	KindPredict  = "predict"  // channel: prediction category; content: JSON Prediction (a yes/no question, for points only)
	KindBet      = "bet"      // reply_to: the prediction; channel: "yes" or "no"; content: points staked, as a whole number
	KindResolve  = "resolve"  // reply_to: the prediction; channel: "yes", "no" or "void"; content: the evidence. Only the prediction's author's counts
	KindTrade    = "trade"    // reply_to: a market-maker prediction; channel: "yes" or "no"; content: JSON Trade (buy or sell shares, for points)
)

// Prediction is a yes/no question people stake points on. Points are a
// game score: they can't be bought, sold, paid out or sent to anyone.
type Prediction struct {
	Q string `json:"q"`
	// Closes: no bet made at or after this time counts.
	Closes int64 `json:"closes"`
	// Resolves: when the author will settle it (at or after Closes).
	Resolves int64 `json:"resolves"`
	// Rule says how the answer will be decided, e.g. the price source.
	Rule string `json:"rule"`
	// Oracle, for questions an automated account settles from public data.
	Oracle *Oracle `json:"oracle,omitempty"`
	// Market "lmsr": shares are traded against an automated market maker
	// (logarithmic market scoring rule, liquidity B) with trade events, and
	// can be sold before the answer. Empty: the older pool betting (bet events).
	Market string `json:"market,omitempty"`
	B      int    `json:"b,omitempty"`
}

// Trade buys shares of one side for Buy points, or sells Sell shares back
// to the market maker. Min is the least it accepts (shares for a buy,
// points for a sell): clients replay trades in time order and skip one
// whose price moved past it.
type Trade struct {
	Buy  int    `json:"buy,omitempty"`
	Sell string `json:"sell,omitempty"`
	Min  string `json:"min,omitempty"`
}

// Oracle describes a question settled from a public price feed.
type Oracle struct {
	Feed  string `json:"feed"`            // "coingecko"
	Asset string `json:"asset"`           // coin id, e.g. "bitcoin"
	Op    string `json:"op"`              // "above": price > Value; "beats": Asset's % change beats Vs's
	Value string `json:"value,omitempty"` // decimal price in USD, for "above"
	Vs    string `json:"vs,omitempty"`    // coin id, for "beats"
	// Start prices (USD) when the question was asked, for "beats".
	AssetStart string `json:"asset_start,omitempty"`
	VsStart    string `json:"vs_start,omitempty"`
}

// PredictCategories are the channels a prediction may use.
var PredictCategories = []string{"crypto", "sports", "world", "tech", "culture", "fun"}

const (
	MaxBetPoints = 10000
	MinLiquidity = 50
	MaxLiquidity = 10000
	// TradeWindow: a relay accepts a trade only if it is dated within this
	// much of the relay's clock, so nobody can date a trade earlier to get
	// an older price.
	TradeWindow       = 2 * time.Minute
	MaxPredictionSize = 2048
	MaxPredictionOpen = 90 * 24 * 60 * 60 // closes at most 90 days after it is asked
	MaxResolveDelay   = 30 * 24 * 60 * 60 // resolves at most 30 days after it closes
)

var (
	coinRe   = regexp.MustCompile(`^[a-z0-9-]{1,40}$`)
	pointsRe = regexp.MustCompile(`^[1-9][0-9]{0,4}$`)
	sharesRe = regexp.MustCompile(`^(0|[1-9][0-9]{0,6})(\.[0-9]{1,6})?$`)
)

// ParseTrade reads and checks a trade's content.
func ParseTrade(content string) (*Trade, error) {
	var t Trade
	if err := json.Unmarshal([]byte(content), &t); err != nil {
		return nil, invalid("trade content")
	}
	switch {
	case t.Buy != 0 && t.Sell == "":
		if t.Buy < 1 || t.Buy > MaxBetPoints {
			return nil, invalid("trade amount")
		}
	case t.Buy == 0 && t.Sell != "":
		if !sharesRe.MatchString(t.Sell) || strings.Trim(t.Sell, "0.") == "" {
			return nil, invalid("trade shares")
		}
	default:
		return nil, invalid("trade must buy or sell")
	}
	if t.Min != "" && !sharesRe.MatchString(t.Min) {
		return nil, invalid("trade minimum")
	}
	return &t, nil
}

// BetPoints is a bet's stake, or 0 if the content isn't a valid stake.
func BetPoints(content string) int {
	if !pointsRe.MatchString(content) {
		return 0
	}
	n, _ := strconv.Atoi(content)
	if n > MaxBetPoints {
		return 0
	}
	return n
}

// ParsePrediction reads and checks a prediction's content.
func ParsePrediction(e Event) (*Prediction, error) {
	var p Prediction
	if err := json.Unmarshal([]byte(e.Content), &p); err != nil {
		return nil, invalid("prediction content")
	}
	if q := utf8.RuneCountInString(strings.TrimSpace(p.Q)); q < 5 || q > 200 || utf8.RuneCountInString(p.Rule) > 500 || strings.TrimSpace(p.Rule) == "" {
		return nil, invalid("prediction question or rule")
	}
	if p.Closes < e.CreatedAt+60 || p.Closes > e.CreatedAt+MaxPredictionOpen || p.Resolves < p.Closes || p.Resolves > p.Closes+MaxResolveDelay {
		return nil, invalid("prediction times")
	}
	switch p.Market {
	case "":
		if p.B != 0 {
			return nil, invalid("prediction liquidity")
		}
	case "lmsr":
		if p.B < MinLiquidity || p.B > MaxLiquidity {
			return nil, invalid("prediction liquidity")
		}
	default:
		return nil, invalid("prediction market")
	}
	if o := p.Oracle; o != nil {
		ok := o.Feed == "coingecko" && coinRe.MatchString(o.Asset)
		switch o.Op {
		case "above":
			ok = ok && priceRe.MatchString(o.Value) && o.Vs == "" && o.AssetStart == "" && o.VsStart == ""
		case "beats":
			ok = ok && o.Value == "" && coinRe.MatchString(o.Vs) && o.Vs != o.Asset && priceRe.MatchString(o.AssetStart) && priceRe.MatchString(o.VsStart)
		default:
			ok = false
		}
		if !ok {
			return nil, invalid("prediction oracle")
		}
	}
	return &p, nil
}

// Prekey is a device's current message key. Senders encrypt each DM to
// the recipient's live prekeys (v2 DMs); the device deletes the private
// half about a week later, so a key stolen after that can't open the
// messages stored on relays (forward secrecy).
type Prekey struct {
	V       int    `json:"v"`
	X25519  string `json:"x25519"`
	Expires int64  `json:"expires"`
}

const (
	// MaxPrekeyLife bounds how long a published prekey may be used.
	MaxPrekeyLife = 30 * 24 * 60 * 60
	// MaxDMKeys bounds the devices one v2 DM is encrypted to.
	MaxDMKeys = 16
)

var deviceRe = regexp.MustCompile(`^[0-9a-f]{16}$`)

// IsDeviceID reports whether s is a device id (16 lowercase hex characters).
func IsDeviceID(s string) bool { return deviceRe.MatchString(s) }

const (
	MaxFollows   = 2000
	MaxQuote     = 280
	MaxStoryText = 280
	// StoryTTL is how long a story lives; relays drop it afterwards.
	StoryTTL = 24 * time.Hour
)

const (
	MaxInterests   = 12
	MaxListingSize = 4096
	MaxAccountSize = 2048
	// MinAccountScryptN is the least scrypt work a password-locked key may
	// use. Account events are public, so anyone can try to guess the
	// password offline; relays refuse cheaply locked keys.
	MinAccountScryptN = 1 << 15
)

// Account is a username sign-up: the person's keys, encrypted on their
// device twice, once under a key from their password (scrypt) and once
// under a key from a random recovery code (HKDF). Relays store and serve
// it but can't open it.
type Account struct {
	V        int         `json:"v"`
	Password *SealedKeys `json:"password"`
	Recovery *SealedKeys `json:"recovery"`
}

// SealedKeys is one encrypted copy of the keys.
type SealedKeys struct {
	KDF   string `json:"kdf"`
	N     int    `json:"N,omitempty"`
	R     int    `json:"r,omitempty"`
	P     int    `json:"p,omitempty"`
	Salt  string `json:"salt"`
	Nonce string `json:"nonce"`
	CT    string `json:"ct"`
}

var handleRe = regexp.MustCompile(`^[a-z0-9_]{3,24}$`)

var reservedHandles = map[string]bool{
	"admin": true, "administrator": true, "collective": true, "support": true, "help": true, "root": true, "system": true,
	"moderator": true, "mod": true, "official": true, "security": true, "staff": true, "relay": true, "api": true, "null": true,
}

// IsHandle reports whether s is a valid, unreserved username.
func IsHandle(s string) bool { return handleRe.MatchString(s) && !reservedHandles[s] }

func validSealed(k *SealedKeys, password bool) bool {
	if k == nil {
		return false
	}
	salt, err1 := protocol.FromB64(k.Salt)
	nonce, err2 := protocol.FromB64(k.Nonce)
	ct, err3 := protocol.FromB64(k.CT)
	if err1 != nil || err2 != nil || err3 != nil || len(salt) != 16 || len(nonce) != 24 || len(ct) < 32 || len(ct) > 512 {
		return false
	}
	if password {
		return k.KDF == "scrypt" && k.N >= MinAccountScryptN && k.N <= 1<<20 && k.N&(k.N-1) == 0 && k.R >= 1 && k.R <= 32 && k.P >= 1 && k.P <= 4
	}
	return k.KDF == "hkdf-sha256" && k.N == 0 && k.R == 0 && k.P == 0
}

var (
	priceRe    = regexp.MustCompile(`^(0|[1-9][0-9]{0,11})(\.[0-9]{1,9})?$`)
	currencyRe = regexp.MustCompile(`^[A-Z]{3,5}$`)
	b58Re      = regexp.MustCompile(`^[1-9A-HJ-NP-Za-km-z]{32,44}$`)
)

// IsSolanaAddress reports whether s is a base58 string that decodes to 32 bytes.
var evmRe = regexp.MustCompile(`^0x[0-9a-fA-F]{40}$`)

// IsEVMAddress reports whether s is a non-zero Ethereum-style address
// (0x and 40 hex digits), as used on Base.
func IsEVMAddress(s string) bool {
	return evmRe.MatchString(s) && strings.Trim(s[2:], "0") != ""
}

// IsSolanaAddress reports whether s is a Solana address.
func IsSolanaAddress(s string) bool {
	if !b58Re.MatchString(s) {
		return false
	}
	b, ok := base58Decode(s)
	return ok && len(b) == 32
}

func base58Decode(s string) ([]byte, bool) {
	const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
	out := []byte{}
	for _, c := range []byte(s) {
		v := strings.IndexByte(alphabet, c)
		if v < 0 {
			return nil, false
		}
		carry := v
		for i := len(out) - 1; i >= 0; i-- {
			carry += int(out[i]) * 58
			out[i] = byte(carry & 0xff)
			carry >>= 8
		}
		for carry > 0 {
			out = append([]byte{byte(carry & 0xff)}, out...)
			carry >>= 8
		}
	}
	for _, c := range []byte(s) {
		if c != '1' {
			break
		}
		out = append([]byte{0}, out...)
	}
	return out, true
}

func isCategory(c string) bool {
	for _, m := range MarketCategories {
		if c == m {
			return true
		}
	}
	return false
}

var groupRe = regexp.MustCompile(`^g[0-9a-f]{30}$`)

// IsGroupID reports whether s names an encrypted group (g + 30 hex digits).
func IsGroupID(s string) bool { return groupRe.MatchString(s) }

const (
	idPrefix  = "collective-community-v1\n"
	sigPrefix = "collective-community-sig-v1\n"
	// BindPrefix binds a community key to an account on one coordinator.
	BindPrefix = "collective-community-bind-v1\n"

	MaxPostChars   = 4000
	MaxProfileSize = 2048
	MaxDMSize      = 16 << 10
	// MaxClockSkew is how far in the future an event's timestamp may be.
	MaxClockSkew = 10 * time.Minute
)

var channelRe = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,31}$`)

// Event is a signed community event.
type Event struct {
	ID        string `json:"id"`
	PubKey    string `json:"pubkey"` // author's Ed25519 public key, base64url
	CreatedAt int64  `json:"created_at"`
	Kind      string `json:"kind"`
	Channel   string `json:"channel,omitempty"`
	Recipient string `json:"recipient,omitempty"` // dm: recipient's Ed25519 public key
	ReplyTo   string `json:"reply_to,omitempty"`
	Content   string `json:"content"`
	Sig       string `json:"sig"`
	// Pow is an optional proof-of-work nonce (see PowBits). It is not part
	// of the id, but the proof is bound to the id, so it can't be moved to
	// another event. Independent relays ask for it instead of an account.
	Pow string `json:"pow,omitempty"`
}

// Profile is the content of a profile event.
type Profile struct {
	Name     string    `json:"name"`
	About    string    `json:"about,omitempty"`
	X25519   string    `json:"x25519"` // encryption key for direct messages, base64url
	Discover *Discover `json:"discover,omitempty"`
	// Interests are topics the person follows, shown on their profile and
	// used by apps to build a "for you" feed. Public.
	Interests []string `json:"interests,omitempty"`
	// Bot marks an automated account. Apps label its posts.
	Bot bool `json:"bot,omitempty"`
	// Wallet is a Solana address (base58) the person publishes to receive
	// payments. Public; the private key never leaves their device.
	Wallet string `json:"wallet,omitempty"`
	// WalletBase is a Base (Ethereum-style, 0x…) address the person
	// publishes to receive payments and tips in USDC or ETH. Public.
	WalletBase string `json:"wallet_base,omitempty"`
}

// Listing is something offered for sale in the market. Public. Buyers
// contact the seller with an encrypted message; payment is arranged
// between them (optionally to Pay, a Solana address).
type Listing struct {
	Title       string   `json:"title"`
	Description string   `json:"description,omitempty"`
	Price       string   `json:"price"`    // decimal, e.g. "12.50"
	Currency    string   `json:"currency"` // e.g. SOL, USD, EUR, INR
	Images      []string `json:"images,omitempty"`
	Area        string   `json:"area,omitempty"` // coarse, typed by the seller
	Condition   string   `json:"condition,omitempty"`
	Pay         string   `json:"pay,omitempty"`      // Solana address for payment
	PayBase     string   `json:"pay_base,omitempty"` // Base (0x…) address for payment in USDC or ETH
}

// EventImages returns the image hashes an event's content refers to.
func EventImages(kind, content string) []string {
	if kind == KindListing {
		var l Listing
		if json.Unmarshal([]byte(content), &l) != nil {
			return nil
		}
		return l.Images
	}
	return ImageRefs(content)
}

// MarketCategories are the channels a listing may use.
var MarketCategories = []string{"electronics", "fashion", "home", "vehicles", "books", "art", "services", "digital", "sports", "other"}

// Discover is an opt-in card for meeting people (friends, dating,
// networking). Public: anything here can be seen by anyone.
type Discover struct {
	Intent    string   `json:"intent"` // friends | dating | networking
	Bio       string   `json:"bio,omitempty"`
	Interests []string `json:"interests,omitempty"`
	Area      string   `json:"area,omitempty"` // coarse, typed by the person (e.g. a city); never GPS
	Photo     string   `json:"photo,omitempty"`
}

// canonical is a length-prefixed encoding: unambiguous and identical in
// every language, unlike JSON (escaping rules differ between encoders).
func canonical(e Event) []byte {
	var b strings.Builder
	b.WriteString(idPrefix)
	for _, f := range []string{e.PubKey, strconv.FormatInt(e.CreatedAt, 10), e.Kind, e.Channel, e.Recipient, e.ReplyTo, e.Content} {
		b.WriteString(strconv.Itoa(len(f)))
		b.WriteByte(':')
		b.WriteString(f)
		b.WriteByte('\n')
	}
	return []byte(b.String())
}

// ComputeID returns the event id (hex SHA-256 of the canonical encoding).
func ComputeID(e Event) string {
	h := sha256.Sum256(canonical(e))
	return hex.EncodeToString(h[:])
}

// Sign fills in ID and Sig.
func Sign(priv ed25519.PrivateKey, e Event) Event {
	e.PubKey = protocol.B64(priv.Public().(ed25519.PublicKey))
	e.ID = ComputeID(e)
	e.Sig = protocol.B64(ed25519.Sign(priv, []byte(sigPrefix+e.ID)))
	return e
}

// ErrInvalid wraps every validation failure.
var ErrInvalid = errors.New("community: invalid event")

func invalid(format string, a ...any) error {
	return fmt.Errorf("%w: %s", ErrInvalid, fmt.Sprintf(format, a...))
}

// Validate checks the id, signature and per-kind rules. now bounds how far
// in the future created_at may be.
func Validate(e Event, now time.Time) error {
	pub, err := protocol.FromB64(e.PubKey)
	if err != nil || len(pub) != ed25519.PublicKeySize {
		return invalid("pubkey")
	}
	if e.ID != ComputeID(e) {
		return invalid("id does not match content")
	}
	sig, err := protocol.FromB64(e.Sig)
	if err != nil || len(sig) != ed25519.SignatureSize || !ed25519.Verify(pub, []byte(sigPrefix+e.ID), sig) {
		return invalid("signature")
	}
	if e.CreatedAt <= 0 || time.Unix(e.CreatedAt, 0).After(now.Add(MaxClockSkew)) {
		return invalid("created_at")
	}
	if !utf8.ValidString(e.Content) {
		return invalid("content is not UTF-8")
	}
	switch e.Kind {
	case KindProfile:
		if e.Channel != "" || e.Recipient != "" || e.ReplyTo != "" || len(e.Content) > MaxProfileSize {
			return invalid("profile fields")
		}
		var p Profile
		if err := json.Unmarshal([]byte(e.Content), &p); err != nil {
			return invalid("profile content")
		}
		name := strings.TrimSpace(p.Name)
		if name == "" || utf8.RuneCountInString(name) > 40 || utf8.RuneCountInString(p.About) > 280 {
			return invalid("profile name or about")
		}
		if x, err := protocol.FromB64(p.X25519); err != nil || len(x) != 32 {
			return invalid("profile x25519 key")
		}
		if d := p.Discover; d != nil {
			if (d.Intent != "friends" && d.Intent != "dating" && d.Intent != "networking") || utf8.RuneCountInString(d.Bio) > 500 ||
				len(d.Interests) > 10 || utf8.RuneCountInString(d.Area) > 60 || (d.Photo != "" && !isID(d.Photo)) {
				return invalid("profile discover card")
			}
			for _, t := range d.Interests {
				if n := utf8.RuneCountInString(t); n == 0 || n > 30 {
					return invalid("profile interests")
				}
			}
		}
		if len(p.Interests) > MaxInterests {
			return invalid("profile interests")
		}
		for _, t := range p.Interests {
			if n := utf8.RuneCountInString(t); n == 0 || n > 30 {
				return invalid("profile interests")
			}
		}
		if p.Wallet != "" && !IsSolanaAddress(p.Wallet) {
			return invalid("profile wallet")
		}
		if p.WalletBase != "" && !IsEVMAddress(p.WalletBase) {
			return invalid("profile Base wallet")
		}
	case KindAccount:
		if !IsHandle(e.Channel) || e.Recipient != "" || e.ReplyTo != "" || len(e.Content) > MaxAccountSize {
			return invalid("account fields")
		}
		var a Account
		if err := json.Unmarshal([]byte(e.Content), &a); err != nil || a.V != 1 || !validSealed(a.Password, true) || !validSealed(a.Recovery, false) {
			return invalid("account content")
		}
	case KindPrekey:
		if !IsDeviceID(e.Channel) || e.Recipient != "" || e.ReplyTo != "" || len(e.Content) > 256 {
			return invalid("prekey fields")
		}
		var p Prekey
		if err := json.Unmarshal([]byte(e.Content), &p); err != nil || p.V != 1 || p.Expires <= e.CreatedAt || p.Expires > e.CreatedAt+MaxPrekeyLife {
			return invalid("prekey content")
		}
		if x, err := protocol.FromB64(p.X25519); err != nil || len(x) != 32 {
			return invalid("prekey x25519 key")
		}
	case KindListing:
		if !isCategory(e.Channel) || e.Recipient != "" || e.ReplyTo != "" || len(e.Content) > MaxListingSize {
			return invalid("listing fields")
		}
		var l Listing
		if err := json.Unmarshal([]byte(e.Content), &l); err != nil {
			return invalid("listing content")
		}
		if t := utf8.RuneCountInString(strings.TrimSpace(l.Title)); t == 0 || t > 100 || utf8.RuneCountInString(l.Description) > 2000 ||
			!priceRe.MatchString(l.Price) || !currencyRe.MatchString(l.Currency) || len(l.Images) > MaxImages ||
			utf8.RuneCountInString(l.Area) > 60 || utf8.RuneCountInString(l.Condition) > 30 || (l.Pay != "" && !IsSolanaAddress(l.Pay)) ||
			(l.PayBase != "" && !IsEVMAddress(l.PayBase)) {
			return invalid("listing content")
		}
		for _, h := range l.Images {
			if !isID(h) {
				return invalid("listing image")
			}
		}
	case KindPredict:
		if !slices.Contains(PredictCategories, e.Channel) || e.Recipient != "" || e.ReplyTo != "" || len(e.Content) > MaxPredictionSize {
			return invalid("prediction fields")
		}
		if _, err := ParsePrediction(e); err != nil {
			return err
		}
	case KindBet:
		if (e.Channel != "yes" && e.Channel != "no") || e.Recipient != "" || !isID(e.ReplyTo) || BetPoints(e.Content) == 0 {
			return invalid("bet fields")
		}
	case KindTrade:
		if (e.Channel != "yes" && e.Channel != "no") || e.Recipient != "" || !isID(e.ReplyTo) || len(e.Content) > 200 {
			return invalid("trade fields")
		}
		if _, err := ParseTrade(e.Content); err != nil {
			return err
		}
	case KindResolve:
		if (e.Channel != "yes" && e.Channel != "no" && e.Channel != "void") || e.Recipient != "" || !isID(e.ReplyTo) ||
			utf8.RuneCountInString(e.Content) > 500 {
			return invalid("resolve fields")
		}
	case KindPost:
		if (e.Channel != "" && !channelRe.MatchString(e.Channel)) || e.Recipient != "" {
			return invalid("post channel")
		}
		if n := utf8.RuneCountInString(e.Content); n == 0 || n > MaxPostChars || strings.TrimSpace(e.Content) == "" {
			return invalid("post length")
		}
		if e.ReplyTo != "" && !isID(e.ReplyTo) {
			return invalid("reply_to")
		}
		if len(ImageRefs(e.Content)) > MaxImages || strings.Count(e.Content, "{{image:") != len(imageRe.FindAllString(e.Content, -1)) {
			return invalid("post images")
		}
	case KindDM:
		if e.Channel != "" || e.ReplyTo != "" || len(e.Content) > MaxDMSize {
			return invalid("dm fields")
		}
		if r, err := protocol.FromB64(e.Recipient); err != nil || len(r) != ed25519.PublicKeySize || e.Recipient == e.PubKey {
			return invalid("dm recipient")
		}
		var env struct {
			V          int    `json:"v"`
			Nonce      string `json:"nonce"`
			Ciphertext string `json:"ciphertext"`
			Eph        string `json:"eph"`
			Keys       []struct {
				Device string `json:"d"`
				Prekey string `json:"p"`
				Nonce  string `json:"n"`
				Wrap   string `json:"w"`
			} `json:"keys"`
		}
		if err := json.Unmarshal([]byte(e.Content), &env); err != nil || env.Nonce == "" || env.Ciphertext == "" {
			return invalid("dm envelope")
		}
		switch env.V {
		case 1:
		case 2: // forward secret: the message key is wrapped for each device's prekey
			if x, err := protocol.FromB64(env.Eph); err != nil || len(x) != 32 || len(env.Keys) == 0 || len(env.Keys) > 2*MaxDMKeys {
				return invalid("dm envelope")
			}
			for _, k := range env.Keys {
				if p, err := protocol.FromB64(k.Prekey); err != nil || len(p) != 32 || !IsDeviceID(k.Device) || k.Nonce == "" || k.Wrap == "" {
					return invalid("dm envelope key")
				}
			}
		default:
			return invalid("dm envelope")
		}
	case KindDelete:
		if e.Channel != "" || e.Recipient != "" || e.ReplyTo != "" || !isID(e.Content) {
			return invalid("delete target")
		}
	case KindFollow:
		if e.Channel != "" || e.Recipient != "" || e.ReplyTo != "" {
			return invalid("follow fields")
		}
		var keys []string
		if err := json.Unmarshal([]byte(e.Content), &keys); err != nil || len(keys) > MaxFollows {
			return invalid("follow list")
		}
		for _, k := range keys {
			if b, err := protocol.FromB64(k); err != nil || len(b) != ed25519.PublicKeySize {
				return invalid("follow list key")
			}
		}
	case KindReaction:
		if e.Channel != "" || e.Recipient != "" || !isID(e.ReplyTo) {
			return invalid("reaction target")
		}
		if n := utf8.RuneCountInString(e.Content); n == 0 || n > 8 || strings.ContainsAny(e.Content, " \n\t") {
			return invalid("reaction must be one emoji")
		}
	case KindRepost:
		if e.Channel != "" || e.Recipient != "" || !isID(e.ReplyTo) || utf8.RuneCountInString(e.Content) > MaxQuote {
			return invalid("repost fields")
		}
	case KindStory:
		if e.Channel != "" || e.Recipient != "" || e.ReplyTo != "" {
			return invalid("story fields")
		}
		imgs := ImageRefs(e.Content)
		text := strings.TrimSpace(imageRe.ReplaceAllString(e.Content, ""))
		if (text == "" && len(imgs) == 0) || len(imgs) > 1 || utf8.RuneCountInString(text) > MaxStoryText ||
			strings.Count(e.Content, "{{image:") != len(imgs) {
			return invalid("story content")
		}
		if now.After(time.Unix(e.CreatedAt, 0).Add(StoryTTL)) {
			return invalid("story expired")
		}
	case KindGroupMsg:
		if !IsGroupID(e.Channel) || e.Recipient != "" || len(e.Content) > MaxDMSize || (e.ReplyTo != "" && !isID(e.ReplyTo)) {
			return invalid("group message fields")
		}
		var env struct {
			V          int    `json:"v"`
			Epoch      int    `json:"epoch"`
			Nonce      string `json:"nonce"`
			Ciphertext string `json:"ciphertext"`
		}
		if err := json.Unmarshal([]byte(e.Content), &env); err != nil || env.V != 1 || env.Epoch < 0 || env.Nonce == "" || env.Ciphertext == "" {
			return invalid("group message envelope")
		}
	default:
		return invalid("unknown kind %q", e.Kind)
	}
	return nil
}

func isID(s string) bool {
	if len(s) != 64 {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil
}

// ValidChannel reports whether name is a valid channel name.
func ValidChannel(name string) bool { return channelRe.MatchString(name) }

// VerifyBinding checks that the holder of a community key agreed to bind it
// to userID on this coordinator.
func VerifyBinding(pubB64, userID, proofB64 string) bool {
	pub, err := protocol.FromB64(pubB64)
	if err != nil || len(pub) != ed25519.PublicKeySize {
		return false
	}
	sig, err := protocol.FromB64(proofB64)
	return err == nil && len(sig) == ed25519.SignatureSize && ed25519.Verify(pub, []byte(BindPrefix+userID), sig)
}

// Purge is a network-signed removal (moderation, or an account deleted on
// one relay). Relays verify it with the network key and delete the matching
// events. It never carries content.
type Purge struct {
	EventID  string `json:"event_id,omitempty"`
	PubKey   string `json:"pubkey,omitempty"` // purge everything by this author
	Reason   string `json:"reason"`
	IssuedAt int64  `json:"issued_at"`
}

const purgePrefix = "collective-community-purge-v1\n"

// SignedPurge is a Purge with the network signature.
type SignedPurge struct {
	Payload   string `json:"payload"`
	Signature string `json:"signature"`
}

// SignPurge signs a purge with the network key.
func SignPurge(priv ed25519.PrivateKey, p Purge) (SignedPurge, error) {
	b, err := json.Marshal(p)
	if err != nil {
		return SignedPurge{}, err
	}
	return SignedPurge{Payload: protocol.B64(b), Signature: protocol.B64(ed25519.Sign(priv, append([]byte(purgePrefix), b...)))}, nil
}

// VerifyPurge checks a purge against the network key.
func VerifyPurge(pub ed25519.PublicKey, sp SignedPurge) (Purge, error) {
	b, err := protocol.FromB64(sp.Payload)
	if err != nil {
		return Purge{}, invalid("purge payload")
	}
	sig, err := protocol.FromB64(sp.Signature)
	if err != nil || len(sig) != ed25519.SignatureSize || !ed25519.Verify(pub, append([]byte(purgePrefix), b...), sig) {
		return Purge{}, invalid("purge signature")
	}
	var p Purge
	if err := json.Unmarshal(b, &p); err != nil || (p.EventID == "" && p.PubKey == "") {
		return Purge{}, invalid("purge content")
	}
	return p, nil
}

// Images in posts. A post's content may carry up to MaxImages references
// of the form {{image:<sha256 hex>}} to blobs relays store by hash. The
// reference is part of the signed content, so a relay can't swap the image:
// any blob served for it must hash to the same value.
const MaxImages = 4

var imageRe = regexp.MustCompile(`\{\{image:([0-9a-f]{64})\}\}`)

// ImageRefs returns the blob hashes a post references, in order.
func ImageRefs(content string) []string {
	var out []string
	for _, m := range imageRe.FindAllStringSubmatch(content, -1) {
		out = append(out, m[1])
	}
	return out
}

var hashtagRe = regexp.MustCompile(`(?:^|[^\p{L}\p{N}_])#([\p{L}\p{N}_]{1,32})`)

// Hashtags returns the lower-cased, de-duplicated #tags in text.
func Hashtags(text string) []string {
	seen := map[string]bool{}
	var out []string
	for _, m := range hashtagRe.FindAllStringSubmatch(text, -1) {
		t := strings.ToLower(m[1])
		if !seen[t] {
			seen[t] = true
			out = append(out, t)
		}
	}
	return out
}

// ---------------------------------------------------------------- proof of work

const powPrefix = "collective-pow-v1\n"

// PowBits is the number of leading zero bits of
// SHA-256("collective-pow-v1\n" + id + "\n" + nonce). Finding a nonce with
// d zero bits takes about 2^d hashes, which makes flooding a relay costly.
func PowBits(id, nonce string) int {
	h := sha256.Sum256([]byte(powPrefix + id + "\n" + nonce))
	n := 0
	for _, b := range h {
		if b == 0 {
			n += 8
			continue
		}
		for b&0x80 == 0 {
			n++
			b <<= 1
		}
		break
	}
	return n
}

// MinePow finds a nonce giving at least bits zero bits (for tests and tools).
func MinePow(id string, bits int) string {
	for i := 0; ; i++ {
		n := strconv.Itoa(i)
		if PowBits(id, n) >= bits {
			return n
		}
	}
}

// ---------------------------------------------------------------- relay auth

const authPrefix = "collective-relay-auth-v1\n"

// AuthMessage is what a client signs to prove it holds a key when reading
// its private inbox from a relay that has no accounts.
func AuthMessage(method, path string, ts int64) []byte {
	return []byte(authPrefix + method + "\n" + path + "\n" + strconv.FormatInt(ts, 10))
}

// VerifyAuth checks a request signature made within maxAge of now.
func VerifyAuth(pubB64, sigB64, method, path string, ts int64, now time.Time, maxAge time.Duration) bool {
	if d := now.Sub(time.Unix(ts, 0)); d > maxAge || d < -maxAge {
		return false
	}
	pub, err := protocol.FromB64(pubB64)
	if err != nil || len(pub) != ed25519.PublicKeySize {
		return false
	}
	sig, err := protocol.FromB64(sigB64)
	return err == nil && len(sig) == ed25519.SignatureSize && ed25519.Verify(pub, AuthMessage(method, path, ts), sig)
}

// IsID reports whether s is an event id (64 lowercase hex characters).
func IsID(s string) bool { return isID(s) }

// IsPubKey reports whether s is a base64url Ed25519 public key.
func IsPubKey(s string) bool {
	b, err := protocol.FromB64(s)
	return err == nil && len(b) == ed25519.PublicKeySize
}
