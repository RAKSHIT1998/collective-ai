// Package protocol defines the signed wire formats shared by the Collective AI
// coordinator and its workers: request signatures, job leases and model
// manifests. Both sides import this package so there is exactly one
// implementation of every signature scheme.
package protocol

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"time"
)

// Header names used for worker request authentication.
const (
	HeaderWorkerID  = "X-Collective-Worker"
	HeaderTimestamp = "X-Collective-Timestamp"
	HeaderNonce     = "X-Collective-Nonce"
	HeaderSignature = "X-Collective-Signature"

	// MaxClockSkew is the largest accepted difference between a signed
	// request's timestamp and the verifier's clock.
	MaxClockSkew = 60 * time.Second
)

var (
	ErrBadSignature = errors.New("protocol: invalid signature")
	ErrExpired      = errors.New("protocol: expired")
	ErrClockSkew    = errors.New("protocol: timestamp outside accepted window")
	ErrMalformed    = errors.New("protocol: malformed message")
)

// B64 encodes bytes as unpadded URL-safe base64, the encoding used for every
// key and signature on the wire.
func B64(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

// FromB64 decodes unpadded URL-safe base64.
func FromB64(s string) ([]byte, error) { return base64.RawURLEncoding.DecodeString(s) }

// ParsePublicKey decodes and length-checks an Ed25519 public key.
func ParsePublicKey(s string) (ed25519.PublicKey, error) {
	b, err := FromB64(s)
	if err != nil || len(b) != ed25519.PublicKeySize {
		return nil, fmt.Errorf("%w: public key", ErrMalformed)
	}
	return ed25519.PublicKey(b), nil
}

// NewNonce returns 16 random bytes, base64 encoded.
func NewNonce() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		panic(err) // crypto/rand failure is unrecoverable
	}
	return B64(b)
}

// RequestSigningString is the canonical string a worker signs for each HTTP
// request. The body is bound by its SHA-256 digest.
func RequestSigningString(method, path string, ts int64, nonce string, body []byte) []byte {
	sum := sha256.Sum256(body)
	var buf bytes.Buffer
	buf.WriteString("collective-request-v1\n")
	buf.WriteString(method + "\n")
	buf.WriteString(path + "\n")
	buf.WriteString(strconv.FormatInt(ts, 10) + "\n")
	buf.WriteString(nonce + "\n")
	buf.WriteString(hex.EncodeToString(sum[:]))
	return buf.Bytes()
}

// SignRequest produces the signature header value for a request.
func SignRequest(priv ed25519.PrivateKey, method, path string, ts int64, nonce string, body []byte) string {
	return B64(ed25519.Sign(priv, RequestSigningString(method, path, ts, nonce, body)))
}

// VerifyRequest checks a request signature and timestamp window. Nonce
// uniqueness (replay prevention) is the caller's responsibility because it
// needs shared state.
func VerifyRequest(pub ed25519.PublicKey, method, path, tsHeader, nonce, sig string, body []byte, now time.Time) error {
	ts, err := strconv.ParseInt(tsHeader, 10, 64)
	if err != nil || nonce == "" || len(nonce) > 64 {
		return ErrMalformed
	}
	d := now.Sub(time.Unix(ts, 0))
	if d > MaxClockSkew || d < -MaxClockSkew {
		return ErrClockSkew
	}
	s, err := FromB64(sig)
	if err != nil || len(s) != ed25519.SignatureSize {
		return ErrBadSignature
	}
	if !ed25519.Verify(pub, RequestSigningString(method, path, ts, nonce, body), s) {
		return ErrBadSignature
	}
	return nil
}

// Lease grants one worker the exclusive right to execute one job attempt
// until ExpiresAt. FencingToken increases monotonically per job; the
// coordinator rejects any report carrying a stale token.
type Lease struct {
	JobID        string    `json:"job_id"`
	WorkerID     string    `json:"worker_id"`
	FencingToken int64     `json:"fencing_token"`
	ModelSlug    string    `json:"model_slug"`
	ModelSHA256  string    `json:"model_sha256"`
	IssuedAt     time.Time `json:"issued_at"`
	ExpiresAt    time.Time `json:"expires_at"`
}

// SignedLease is a lease plus the coordinator's signature over its canonical
// JSON encoding.
type SignedLease struct {
	Lease     Lease  `json:"lease"`
	Payload   string `json:"payload"`   // base64 of the exact signed bytes
	Signature string `json:"signature"` // base64 Ed25519 signature
}

// SignLease signs a lease with the coordinator key.
func SignLease(priv ed25519.PrivateKey, l Lease) (SignedLease, error) {
	l.IssuedAt = l.IssuedAt.UTC().Truncate(time.Second)
	l.ExpiresAt = l.ExpiresAt.UTC().Truncate(time.Second)
	payload, err := json.Marshal(l)
	if err != nil {
		return SignedLease{}, err
	}
	msg := append([]byte("collective-lease-v1\n"), payload...)
	return SignedLease{Lease: l, Payload: B64(payload), Signature: B64(ed25519.Sign(priv, msg))}, nil
}

// VerifyLease checks the coordinator signature, that the signed payload
// matches the decoded lease, the intended worker, and expiry.
func VerifyLease(pub ed25519.PublicKey, sl SignedLease, workerID string, now time.Time) (Lease, error) {
	payload, err := FromB64(sl.Payload)
	if err != nil {
		return Lease{}, ErrMalformed
	}
	sig, err := FromB64(sl.Signature)
	if err != nil || len(sig) != ed25519.SignatureSize {
		return Lease{}, ErrBadSignature
	}
	if !ed25519.Verify(pub, append([]byte("collective-lease-v1\n"), payload...), sig) {
		return Lease{}, ErrBadSignature
	}
	var l Lease
	if err := json.Unmarshal(payload, &l); err != nil {
		return Lease{}, ErrMalformed
	}
	if l.WorkerID != workerID {
		return Lease{}, fmt.Errorf("%w: lease issued to another worker", ErrBadSignature)
	}
	if !now.Before(l.ExpiresAt) {
		return Lease{}, ErrExpired
	}
	return l, nil
}

// ModelManifest is the signed description of a model artifact. Clients and
// workers must verify both the signature and the downloaded file's SHA-256.
type ModelManifest struct {
	Slug          string   `json:"slug"`
	Name          string   `json:"name"`
	Publisher     string   `json:"publisher"`
	License       string   `json:"license"`
	Format        string   `json:"format"`
	Quantization  string   `json:"quantization"`
	SizeBytes     int64    `json:"size_bytes"`
	SHA256        string   `json:"sha256"`
	DownloadURL   string   `json:"download_url"`
	SourceRepo    string   `json:"source_repo"`
	SourceRev     string   `json:"source_revision"`
	ContextLength int      `json:"context_length"`
	RequiredRAMMB int      `json:"required_ram_mb"`
	Platforms     []string `json:"platforms"`
}

// SignedManifest wraps a manifest with the coordinator signature.
type SignedManifest struct {
	Manifest  ModelManifest `json:"manifest"`
	Payload   string        `json:"payload"`
	Signature string        `json:"signature"`
	KeyID     string        `json:"key_id"`
}

// SignManifest signs a model manifest.
func SignManifest(priv ed25519.PrivateKey, m ModelManifest) (SignedManifest, error) {
	payload, err := json.Marshal(m)
	if err != nil {
		return SignedManifest{}, err
	}
	msg := append([]byte("collective-manifest-v1\n"), payload...)
	return SignedManifest{
		Manifest:  m,
		Payload:   B64(payload),
		Signature: B64(ed25519.Sign(priv, msg)),
		KeyID:     KeyID(priv.Public().(ed25519.PublicKey)),
	}, nil
}

// VerifyManifest verifies a manifest signature and returns the signed
// manifest (never the unsigned copy alongside it).
func VerifyManifest(pub ed25519.PublicKey, sm SignedManifest) (ModelManifest, error) {
	payload, err := FromB64(sm.Payload)
	if err != nil {
		return ModelManifest{}, ErrMalformed
	}
	sig, err := FromB64(sm.Signature)
	if err != nil || len(sig) != ed25519.SignatureSize {
		return ModelManifest{}, ErrBadSignature
	}
	if !ed25519.Verify(pub, append([]byte("collective-manifest-v1\n"), payload...), sig) {
		return ModelManifest{}, ErrBadSignature
	}
	var m ModelManifest
	if err := json.Unmarshal(payload, &m); err != nil {
		return ModelManifest{}, ErrMalformed
	}
	return m, nil
}

// KeyID is a short stable identifier for a public key.
func KeyID(pub ed25519.PublicKey) string {
	sum := sha256.Sum256(pub)
	return hex.EncodeToString(sum[:8])
}

// RegistrationProof is the message a worker signs to prove possession of its
// private key when enrolling.
func RegistrationProof(enrollmentToken string, pub ed25519.PublicKey) []byte {
	return []byte("collective-register-v1\n" + enrollmentToken + "\n" + B64(pub))
}
