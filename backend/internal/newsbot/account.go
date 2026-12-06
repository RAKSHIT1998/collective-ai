package newsbot

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"

	cp "github.com/collective-ai/collective/network/community"
	"github.com/collective-ai/collective/network/protocol"
	"golang.org/x/crypto/chacha20poly1305"
	"golang.org/x/crypto/hkdf"
	"golang.org/x/crypto/scrypt"
	"golang.org/x/text/unicode/norm"
)

// Accounts made here use the same format as the apps
// (apps/mobile/src/core/account.ts), so a bot's username shows on its
// profile and its operator could log in with the password kept in the key
// file. Byte compatibility is checked by a fixture the app tests open.

const recoveryAlphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

// NewRecoveryCode returns 160 random bits as 32 Crockford base32 characters.
func NewRecoveryCode() (string, error) {
	b := make([]byte, 20)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	var out strings.Builder
	bits, val := 0, 0
	for _, c := range b {
		val = val<<8 | int(c)
		bits += 8
		for bits >= 5 {
			out.WriteByte(recoveryAlphabet[(val>>(bits-5))&31])
			bits -= 5
		}
		val &= 1<<bits - 1
	}
	return out.String(), nil
}

func accountAAD(handle string) []byte { return []byte("collective-account-v1\n" + handle) }

func secretsJSON(seed, x25519 []byte) []byte {
	b, _ := json.Marshal(map[string]string{"seed": protocol.B64(seed), "x25519Priv": protocol.B64(x25519)})
	return b
}

func seal(key, plaintext, aad []byte) (nonce, ct []byte, err error) {
	aead, err := chacha20poly1305.NewX(key)
	if err != nil {
		return nil, nil, err
	}
	nonce = make([]byte, chacha20poly1305.NonceSizeX)
	if _, err := rand.Read(nonce); err != nil {
		return nil, nil, err
	}
	return nonce, aead.Seal(nil, nonce, plaintext, aad), nil
}

// SealAccount builds the content of an account event for these keys.
func SealAccount(seed, x25519 []byte, handle, password, recoveryCode string, scryptN int) (string, error) {
	pt := secretsJSON(seed, x25519)
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	pk, err := scrypt.Key([]byte(norm.NFKC.String(password)), salt, scryptN, 8, 1, 32)
	if err != nil {
		return "", err
	}
	n1, c1, err := seal(pk, pt, accountAAD(handle))
	if err != nil {
		return "", err
	}
	rsalt := make([]byte, 16)
	if _, err := rand.Read(rsalt); err != nil {
		return "", err
	}
	rk := make([]byte, 32)
	if _, err := io.ReadFull(hkdf.New(sha256.New, []byte(recoveryCode), rsalt, []byte("collective-account-recovery-v1")), rk); err != nil {
		return "", err
	}
	n2, c2, err := seal(rk, pt, accountAAD(handle))
	if err != nil {
		return "", err
	}
	a := cp.Account{V: 1,
		Password: &cp.SealedKeys{KDF: "scrypt", N: scryptN, R: 8, P: 1, Salt: protocol.B64(salt), Nonce: protocol.B64(n1), CT: protocol.B64(c1)},
		Recovery: &cp.SealedKeys{KDF: "hkdf-sha256", Salt: protocol.B64(rsalt), Nonce: protocol.B64(n2), CT: protocol.B64(c2)},
	}
	b, err := json.Marshal(a)
	return string(b), err
}

// ensureAccount gives the bot its username once: if no relay knows an
// account for its key, it publishes one. A taken name is logged, not fatal.
func (r *Runner) ensureAccount(ctx context.Context, b Bot, priv ed25519.PrivateKey, k *keys) error {
	if b.Handle == "" {
		return nil
	}
	if !cp.IsHandle(b.Handle) {
		return fmt.Errorf("%s: %q is not a valid username", b.ID, b.Handle)
	}
	pub := protocol.B64(priv.Public().(ed25519.PublicKey))
	for _, base := range r.Relays {
		if has, err := r.hasAccount(ctx, base, pub); err == nil && has {
			return nil
		}
	}
	if k.AccountPassword == "" || k.RecoveryCode == "" {
		pw := make([]byte, 24)
		if _, err := rand.Read(pw); err != nil {
			return err
		}
		code, err := NewRecoveryCode()
		if err != nil {
			return err
		}
		k.AccountPassword, k.RecoveryCode = protocol.B64(pw), code
		if err := r.saveKeys(b.ID, k); err != nil {
			return err
		}
	}
	content, err := SealAccount(k.Seed, k.X25519, b.Handle, k.AccountPassword, k.RecoveryCode, 1<<16)
	if err != nil {
		return err
	}
	if err := r.publish(ctx, cp.Sign(priv, cp.Event{Kind: cp.KindAccount, Channel: b.Handle, CreatedAt: r.now().Unix(), Content: content})); err != nil {
		return fmt.Errorf("%s username @%s: %w", b.ID, b.Handle, err)
	}
	r.logf("newsbot: %s is now @%s", b.ID, b.Handle)
	return nil
}

func (r *Runner) hasAccount(ctx context.Context, base, pub string) (bool, error) {
	req, err := http.NewRequestWithContext(ctx, "GET", base+"/v1/relay/accounts?pubkey="+url.QueryEscape(pub), nil)
	if err != nil {
		return false, err
	}
	res, err := r.client().Do(req)
	if err != nil {
		return false, err
	}
	defer res.Body.Close()
	var out struct {
		Data []json.RawMessage `json:"data"`
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 1<<16)).Decode(&out); err != nil {
		return false, err
	}
	return len(out.Data) > 0, nil
}
