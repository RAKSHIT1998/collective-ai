package main

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/collective-ai/collective/network/protocol"
)

// InstalledModel is a local model whose bytes match a signed manifest.
type InstalledModel struct {
	Manifest protocol.ModelManifest
	Path     string
}

type hashCache struct {
	Size    int64  `json:"size"`
	ModTime int64  `json:"mod_time"`
	SHA256  string `json:"sha256"`
}

// EnsureModel fetches the signed manifest, verifies its signature against
// the pinned coordinator key, then verifies (or downloads and verifies) the
// file. A model is never loaded unless its SHA-256 matches the manifest.
func EnsureModel(ctx context.Context, c *Client, pinned ed25519.PublicKey, dir, slug string) (*InstalledModel, error) {
	var sm protocol.SignedManifest
	if err := c.Get(ctx, "/v1/models/"+slug+"/manifest", &sm); err != nil {
		return nil, fmt.Errorf("manifest %s: %w", slug, err)
	}
	m, err := protocol.VerifyManifest(pinned, sm)
	if err != nil {
		return nil, fmt.Errorf("manifest %s failed signature verification: %w", slug, err)
	}
	if m.Slug != slug || len(m.SHA256) != 64 || m.Format != "gguf" {
		return nil, fmt.Errorf("manifest %s is inconsistent", slug)
	}
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return nil, err
	}
	path := filepath.Join(dir, slug+".gguf")
	if ok, err := verifyFile(path, m.SHA256); err != nil {
		return nil, err
	} else if ok {
		return &InstalledModel{Manifest: m, Path: path}, nil
	}
	slog.Info("downloading model", "slug", slug, "bytes", m.SizeBytes, "source", m.SourceRepo)
	if err := download(ctx, m, path); err != nil {
		return nil, err
	}
	ok, err := verifyFile(path, m.SHA256)
	if err != nil {
		return nil, err
	}
	if !ok {
		_ = os.Remove(path)
		return nil, fmt.Errorf("model %s: downloaded file does not match signed SHA-256; deleted", slug)
	}
	return &InstalledModel{Manifest: m, Path: path}, nil
}

// verifyFile hashes the file, caching the result keyed by size and mtime so
// restarts don't re-hash gigabytes. Any change to the file invalidates it.
func verifyFile(path, want string) (bool, error) {
	st, err := os.Stat(path)
	if os.IsNotExist(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	cachePath := path + ".sha256.json"
	var hc hashCache
	if b, err := os.ReadFile(cachePath); err == nil && json.Unmarshal(b, &hc) == nil &&
		hc.Size == st.Size() && hc.ModTime == st.ModTime().UnixNano() {
		return strings.EqualFold(hc.SHA256, want), nil
	}
	f, err := os.Open(path)
	if err != nil {
		return false, err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return false, err
	}
	got := hex.EncodeToString(h.Sum(nil))
	b, _ := json.Marshal(hashCache{Size: st.Size(), ModTime: st.ModTime().UnixNano(), SHA256: got})
	_ = os.WriteFile(cachePath, b, 0o640)
	return strings.EqualFold(got, want), nil
}

// download streams to a .part file with resume support, then renames.
func download(ctx context.Context, m protocol.ModelManifest, dst string) error {
	part := dst + ".part"
	var offset int64
	if st, err := os.Stat(part); err == nil {
		offset = st.Size()
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, m.DownloadURL, nil)
	if err != nil {
		return err
	}
	if offset > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-", offset))
	}
	client := &http.Client{Timeout: 0}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	flags := os.O_CREATE | os.O_WRONLY
	switch resp.StatusCode {
	case http.StatusPartialContent:
		flags |= os.O_APPEND
	case http.StatusOK:
		flags |= os.O_TRUNC
		offset = 0
	default:
		return fmt.Errorf("download %s: HTTP %d", m.Slug, resp.StatusCode)
	}
	f, err := os.OpenFile(part, flags, 0o640)
	if err != nil {
		return err
	}
	pr := &progress{r: io.LimitReader(resp.Body, m.SizeBytes-offset+1), total: m.SizeBytes, done: offset, slug: m.Slug}
	if _, err := io.Copy(f, pr); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Rename(part, dst)
}

type progress struct {
	r           io.Reader
	total, done int64
	slug        string
	last        time.Time
}

func (p *progress) Read(b []byte) (int, error) {
	n, err := p.r.Read(b)
	p.done += int64(n)
	if time.Since(p.last) > 5*time.Second {
		p.last = time.Now()
		slog.Info("download progress", "slug", p.slug, "pct", fmt.Sprintf("%.1f", 100*float64(p.done)/float64(p.total)))
	}
	return n, err
}
