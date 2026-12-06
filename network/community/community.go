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
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/collective-ai/collective/network/protocol"
)

// Event kinds.
const (
	KindProfile = "profile" // content: JSON {name, about, x25519}
	KindPost    = "post"    // content: plain text, in a channel; reply_to optional
	KindDM      = "dm"      // content: JSON {v, nonce, ciphertext} encrypted on device
	KindDelete  = "delete"  // content: id of the author's own event to delete
)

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
}

// Profile is the content of a profile event.
type Profile struct {
	Name   string `json:"name"`
	About  string `json:"about,omitempty"`
	X25519 string `json:"x25519"` // encryption key for direct messages, base64url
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
	case KindPost:
		if !channelRe.MatchString(e.Channel) || e.Recipient != "" {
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
		}
		if err := json.Unmarshal([]byte(e.Content), &env); err != nil || env.V != 1 || env.Nonce == "" || env.Ciphertext == "" {
			return invalid("dm envelope")
		}
	case KindDelete:
		if e.Channel != "" || e.Recipient != "" || e.ReplyTo != "" || !isID(e.Content) {
			return invalid("delete target")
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
