package newsbot

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	_ "image/gif" // decoders for feed images
	"image/jpeg"
	_ "image/png"
	"io"
	"net"
	"net/http"
	"net/netip"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	cp "github.com/collective-ai/collective/network/community"
	"github.com/collective-ai/collective/network/protocol"
)

const (
	maxImageDownload = 8 << 20
	maxImagePixels   = 40_000_000 // refuse decompression bombs before decoding
	maxBlobBytes     = 500 << 10  // relays accept up to 512 KiB
	maxSide          = 1080
)

var imgSrcRe = regexp.MustCompile(`(?i)<img[^>]+src=["']([^"']+)["']`)

// firstImage picks the article's picture from what the feed offers.
func firstImage(cands ...string) string {
	for _, c := range cands {
		if u := safeLink(html2url(c)); u != "" {
			return u
		}
	}
	return ""
}

func html2url(s string) string { return strings.ReplaceAll(strings.TrimSpace(s), "&amp;", "&") }

func imgInHTML(s string) string {
	if m := imgSrcRe.FindStringSubmatch(s); m != nil {
		return m[1]
	}
	return ""
}

// fetchImage downloads a feed image and re-encodes it as a JPEG small
// enough for the relays (at most 1080 px on the long side). Re-encoding
// also drops metadata. Only JPEG, PNG and GIF are read.
func (r *Runner) fetchImage(ctx context.Context, u string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, "GET", u, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", userAgent)
	c, err := r.imageClient(ctx, req)
	if err != nil {
		return nil, err
	}
	res, err := c.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return nil, fmt.Errorf("image HTTP %d", res.StatusCode)
	}
	if ct := res.Header.Get("Content-Type"); ct != "" && !strings.HasPrefix(ct, "image/") {
		return nil, fmt.Errorf("not an image: %s", ct)
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, maxImageDownload+1))
	if err != nil {
		return nil, err
	}
	if len(raw) > maxImageDownload {
		return nil, errors.New("image too large to download")
	}
	return ShrinkImage(raw)
}

var errLocalAddress = errors.New("picture address is on a private network")

// imageClient fetches feed pictures. Unless LocalImages is set, the
// picture's host must resolve only to public addresses, and the connection
// itself is refused if it goes anywhere private (so a redirect or a
// changed DNS answer can't get around the check). An HTTPS proxy from the
// environment is still used: the operator chose it.
func (r *Runner) imageClient(ctx context.Context, req *http.Request) (*http.Client, error) {
	if r.HTTP != nil || r.LocalImages {
		return r.client(), nil
	}
	ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", req.URL.Hostname())
	if err != nil {
		return nil, err
	}
	for _, ip := range ips {
		if !publicAddr(ip) {
			return nil, errLocalAddress
		}
	}
	proxy, _ := http.ProxyFromEnvironment(req)
	d := &net.Dialer{Timeout: 10 * time.Second, Control: func(_, address string, _ syscall.RawConn) error {
		if proxy != nil {
			return nil // the proxy makes the onward connection
		}
		host, _, err := net.SplitHostPort(address)
		if err != nil {
			return err
		}
		ip, err := netip.ParseAddr(host)
		if err != nil {
			return err
		}
		if !publicAddr(ip) {
			return errLocalAddress
		}
		return nil
	}}
	return &http.Client{Timeout: 20 * time.Second, Transport: &http.Transport{Proxy: http.ProxyFromEnvironment, DialContext: d.DialContext, TLSHandshakeTimeout: 10 * time.Second},
		CheckRedirect: func(next *http.Request, via []*http.Request) error {
			if len(via) >= 5 {
				return errors.New("too many redirects")
			}
			ips, err := net.DefaultResolver.LookupNetIP(next.Context(), "ip", next.URL.Hostname())
			if err != nil {
				return err
			}
			for _, ip := range ips {
				if !publicAddr(ip) {
					return errLocalAddress
				}
			}
			return nil
		}}, nil
}

func publicAddr(ip netip.Addr) bool {
	ip = ip.Unmap()
	return ip.IsGlobalUnicast() && !ip.IsPrivate() && !ip.IsLoopback() && !ip.IsLinkLocalUnicast() &&
		!netip.MustParsePrefix("100.64.0.0/10").Contains(ip) && !netip.MustParsePrefix("fc00::/7").Contains(ip)
}

// ShrinkImage decodes an image and returns it as a JPEG under the relay limit.
func ShrinkImage(raw []byte) ([]byte, error) {
	cfg, _, err := image.DecodeConfig(bytes.NewReader(raw))
	if err != nil {
		return nil, fmt.Errorf("unreadable image: %w", err)
	}
	if cfg.Width < 200 || cfg.Height < 120 || cfg.Width*cfg.Height > maxImagePixels {
		return nil, fmt.Errorf("image size %dx%d not used", cfg.Width, cfg.Height)
	}
	src, _, err := image.Decode(bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	for _, side := range []int{maxSide, 800, 600} {
		img := resize(src, side)
		for _, q := range []int{82, 70, 58} {
			var buf bytes.Buffer
			if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: q}); err != nil {
				return nil, err
			}
			if buf.Len() <= maxBlobBytes {
				return buf.Bytes(), nil
			}
		}
	}
	return nil, errors.New("image would not fit the relay limit")
}

// resize scales the long side down to at most side pixels (area average),
// on a white background for transparent images.
func resize(src image.Image, side int) image.Image {
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	if w <= side && h <= side {
		dst := image.NewRGBA(image.Rect(0, 0, w, h))
		draw.Draw(dst, dst.Bounds(), image.NewUniform(color.White), image.Point{}, draw.Src)
		draw.Draw(dst, dst.Bounds(), src, b.Min, draw.Over)
		return dst
	}
	nw, nh := side, h*side/w
	if h > w {
		nw, nh = w*side/h, side
	}
	dst := image.NewRGBA(image.Rect(0, 0, nw, nh))
	for y := 0; y < nh; y++ {
		y0, y1 := b.Min.Y+y*h/nh, b.Min.Y+(y+1)*h/nh
		for x := 0; x < nw; x++ {
			x0, x1 := b.Min.X+x*w/nw, b.Min.X+(x+1)*w/nw
			var rs, gs, bs, n uint64
			for sy := y0; sy < max(y1, y0+1); sy++ {
				for sx := x0; sx < max(x1, x0+1); sx++ {
					cr, cg, cb, ca := src.At(sx, sy).RGBA()
					// composite over white
					cr += 0xffff - ca
					cg += 0xffff - ca
					cb += 0xffff - ca
					rs, gs, bs, n = rs+uint64(cr), gs+uint64(cg), bs+uint64(cb), n+1
				}
			}
			dst.SetRGBA(x, y, color.RGBA{uint8(rs / n >> 8), uint8(gs / n >> 8), uint8(bs / n >> 8), 255})
		}
	}
	return dst
}

func blobHash(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

// upload stores an image on every relay that takes it (signed request plus
// the relay's upload proof of work) and returns its hash. Relays also fetch
// images from each other by hash.
func (r *Runner) upload(ctx context.Context, priv ed25519.PrivateKey, data []byte) (string, error) {
	hash := blobHash(data)
	path := "/v1/relay/blobs/" + hash
	pub := priv.Public().(ed25519.PublicKey)
	ok := 0
	var errs []error
	for _, base := range r.Relays {
		info, err := r.info(ctx, base)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		req, err := http.NewRequestWithContext(ctx, "PUT", base+path, bytes.NewReader(data))
		if err != nil {
			return "", err
		}
		ts := time.Now().Unix()
		req.Header.Set("Content-Type", "image/jpeg")
		req.Header.Set("X-Collective-Pubkey", protocol.B64(pub))
		req.Header.Set("X-Collective-Ts", strconv.FormatInt(ts, 10))
		req.Header.Set("X-Collective-Sig", protocol.B64(ed25519.Sign(priv, cp.AuthMessage("PUT", path, ts))))
		if info.UploadPowBits > 0 {
			req.Header.Set("X-Collective-Pow", cp.MinePow(hash, info.UploadPowBits))
		}
		res, err := r.client().Do(req)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		msg, _ := io.ReadAll(io.LimitReader(res.Body, 1024))
		res.Body.Close()
		if res.StatusCode == 201 || res.StatusCode == 200 {
			ok++
			continue
		}
		errs = append(errs, fmt.Errorf("%s upload: HTTP %d %s", base, res.StatusCode, strings.TrimSpace(string(msg))))
	}
	if ok == 0 {
		return "", errors.Join(errs...)
	}
	return hash, nil
}

type relayInfo struct {
	PowBits       int `json:"pow_bits"`
	UploadPowBits int `json:"upload_pow_bits"`
}

func (r *Runner) info(ctx context.Context, base string) (relayInfo, error) {
	var info relayInfo
	req, err := http.NewRequestWithContext(ctx, "GET", base+"/v1/relay/info", nil)
	if err != nil {
		return info, err
	}
	res, err := r.client().Do(req)
	if err != nil {
		return info, err
	}
	defer res.Body.Close()
	if err := json.NewDecoder(io.LimitReader(res.Body, 1<<16)).Decode(&info); err != nil {
		return info, fmt.Errorf("%s info: %w", base, err)
	}
	if info.PowBits > 24 || info.UploadPowBits > 24 {
		return info, fmt.Errorf("%s asks for too much proof of work", base)
	}
	return info, nil
}
