// Package p2p is Collective AI's peer-to-peer layer.
//
// Coordinators run a libp2p node on a private Kademlia DHT (protocol prefix
// "/collective", so it never joins the public IPFS DHT). Each coordinator
// advertises itself under a rendezvous namespace and serves a signed record
// saying where its HTTPS API is. Workers and other nodes find coordinators
// by asking the DHT, fetch each record over a libp2p stream and accept it
// only if it is signed by the network key they pinned at registration and
// names the peer that served it.
//
// This removes fixed coordinator URLs and lets clients fail over between
// coordinators discovered at runtime. It does NOT remove the shared database
// or the single network signing key; see docs/p2p.md.
package p2p

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"sort"
	"sync"
	"time"

	"github.com/libp2p/go-libp2p"
	dht "github.com/libp2p/go-libp2p-kad-dht"
	"github.com/libp2p/go-libp2p/core/crypto"
	"github.com/libp2p/go-libp2p/core/host"
	"github.com/libp2p/go-libp2p/core/network"
	"github.com/libp2p/go-libp2p/core/peer"
	drouting "github.com/libp2p/go-libp2p/p2p/discovery/routing"
	dutil "github.com/libp2p/go-libp2p/p2p/discovery/util"
	"github.com/multiformats/go-multiaddr"

	"github.com/collective-ai/collective/network/protocol"
)

const (
	// Namespace is the DHT rendezvous key coordinators advertise under.
	Namespace = "collective/coordinators/v1"
	// RecordProtocol serves a coordinator's signed record over a stream.
	RecordProtocol = "/collective/coordinator-record/1.0.0"
	// DHTPrefix keeps the DHT private to Collective nodes.
	DHTPrefix     = "/collective"
	recordPrefix  = "collective-coordinator-record-v1\n"
	maxRecordSize = 16 << 10
)

// Record says where a coordinator's API is.
type Record struct {
	PeerID    string    `json:"peer_id"`
	URL       string    `json:"url"`
	Region    string    `json:"region,omitempty"`
	KeyID     string    `json:"key_id"`
	IssuedAt  time.Time `json:"issued_at"`
	ExpiresAt time.Time `json:"expires_at"`
}

// SignedRecord is a Record signed with the network signing key.
type SignedRecord struct {
	Record    Record `json:"record"`
	Payload   string `json:"payload"`
	Signature string `json:"signature"`
}

// SignRecord signs a coordinator record.
func SignRecord(priv ed25519.PrivateKey, r Record) (SignedRecord, error) {
	r.IssuedAt = r.IssuedAt.UTC().Truncate(time.Second)
	r.ExpiresAt = r.ExpiresAt.UTC().Truncate(time.Second)
	payload, err := json.Marshal(r)
	if err != nil {
		return SignedRecord{}, err
	}
	sig := ed25519.Sign(priv, append([]byte(recordPrefix), payload...))
	return SignedRecord{Record: r, Payload: protocol.B64(payload), Signature: protocol.B64(sig)}, nil
}

// ErrRecord is returned for any record that fails verification.
var ErrRecord = errors.New("p2p: invalid coordinator record")

// VerifyRecord checks the signature against the pinned network key, expiry
// and, when servedBy is non-empty, that the record names the peer that
// served it (so a node can't impersonate another coordinator's identity).
// It returns the *signed* record, never the unsigned copy.
func VerifyRecord(pub ed25519.PublicKey, sr SignedRecord, servedBy string, now time.Time) (Record, error) {
	payload, err := protocol.FromB64(sr.Payload)
	if err != nil {
		return Record{}, fmt.Errorf("%w: payload", ErrRecord)
	}
	sig, err := protocol.FromB64(sr.Signature)
	if err != nil || len(sig) != ed25519.SignatureSize || !ed25519.Verify(pub, append([]byte(recordPrefix), payload...), sig) {
		return Record{}, fmt.Errorf("%w: signature", ErrRecord)
	}
	var r Record
	if err := json.Unmarshal(payload, &r); err != nil {
		return Record{}, fmt.Errorf("%w: encoding", ErrRecord)
	}
	if !now.Before(r.ExpiresAt) {
		return Record{}, fmt.Errorf("%w: expired", ErrRecord)
	}
	if servedBy != "" && r.PeerID != servedBy {
		return Record{}, fmt.Errorf("%w: served by another peer", ErrRecord)
	}
	return r, nil
}

// Config configures a node.
type Config struct {
	// Identity is the node's own libp2p key (not the network signing key).
	Identity ed25519.PrivateKey
	// Listen are multiaddrs, e.g. /ip4/0.0.0.0/tcp/4001 and /ip4/0.0.0.0/udp/4001/quic-v1.
	// Empty means a client that dials out only.
	Listen []string
	// Bootstrap are full multiaddrs including /p2p/<peer id>.
	Bootstrap []string
	// Server makes the node a DHT server and a circuit-relay service for
	// peers behind NAT (coordinators). Workers run as clients.
	Server bool
}

// Node is a running libp2p host with the Collective DHT.
type Node struct {
	Host host.Host
	DHT  *dht.IpfsDHT
	disc *drouting.RoutingDiscovery

	mu     sync.RWMutex
	record *SignedRecord
}

// New starts a node and connects to the bootstrap peers it can reach.
func New(ctx context.Context, cfg Config) (*Node, error) {
	key, err := crypto.UnmarshalEd25519PrivateKey(cfg.Identity)
	if err != nil {
		return nil, fmt.Errorf("p2p identity: %w", err)
	}
	opts := []libp2p.Option{
		libp2p.Identity(key),
		libp2p.EnableHolePunching(),
		libp2p.EnableRelay(),
	}
	if len(cfg.Listen) > 0 {
		opts = append(opts, libp2p.ListenAddrStrings(cfg.Listen...))
	} else {
		opts = append(opts, libp2p.NoListenAddrs)
	}
	if cfg.Server {
		opts = append(opts, libp2p.EnableRelayService(), libp2p.EnableNATService())
	}
	h, err := libp2p.New(opts...)
	if err != nil {
		return nil, err
	}
	boot, err := parsePeers(cfg.Bootstrap)
	if err != nil {
		_ = h.Close()
		return nil, err
	}
	mode := dht.ModeClient
	if cfg.Server {
		mode = dht.ModeServer
	}
	kd, err := dht.New(h, dht.Mode(mode), dht.ProtocolPrefix(DHTPrefix), dht.BootstrapPeers(boot...))
	if err != nil {
		_ = h.Close()
		return nil, err
	}
	n := &Node{Host: h, DHT: kd, disc: drouting.NewRoutingDiscovery(kd)}
	h.SetStreamHandler(RecordProtocol, n.serveRecord)
	connected := 0
	for _, p := range boot {
		cctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		if err := h.Connect(cctx, p); err != nil {
			slog.Warn("p2p bootstrap peer unreachable", "peer", p.ID, "err", err)
		} else {
			connected++
		}
		cancel()
	}
	if err := kd.Bootstrap(ctx); err != nil {
		_ = n.Close()
		return nil, err
	}
	if len(boot) > 0 && connected == 0 {
		slog.Warn("p2p: no bootstrap peer reachable; discovery will retry")
	}
	return n, nil
}

// Close shuts the node down.
func (n *Node) Close() error {
	_ = n.DHT.Close()
	return n.Host.Close()
}

// Addrs returns the node's dialable multiaddrs including its peer id.
func (n *Node) Addrs() []string {
	var out []string
	for _, a := range n.Host.Addrs() {
		out = append(out, a.String()+"/p2p/"+n.Host.ID().String())
	}
	return out
}

// SetRecord sets the signed record this node serves (coordinators only).
func (n *Node) SetRecord(sr SignedRecord) {
	n.mu.Lock()
	n.record = &sr
	n.mu.Unlock()
}

func (n *Node) serveRecord(s network.Stream) {
	defer s.Close()
	n.mu.RLock()
	r := n.record
	n.mu.RUnlock()
	if r == nil {
		_ = s.Reset()
		return
	}
	_ = s.SetWriteDeadline(time.Now().Add(5 * time.Second))
	_ = json.NewEncoder(s).Encode(r)
}

// Advertise keeps this node advertised under Namespace until ctx ends.
func (n *Node) Advertise(ctx context.Context) {
	dutil.Advertise(ctx, n.disc, Namespace)
}

// FetchRecord asks one peer for its signed record and verifies it.
func (n *Node) FetchRecord(ctx context.Context, p peer.AddrInfo, pub ed25519.PublicKey) (SignedRecord, Record, error) {
	if len(p.Addrs) > 0 {
		n.Host.Peerstore().AddAddrs(p.ID, p.Addrs, time.Minute)
	}
	s, err := n.Host.NewStream(ctx, p.ID, RecordProtocol)
	if err != nil {
		return SignedRecord{}, Record{}, err
	}
	defer s.Close()
	_ = s.SetReadDeadline(time.Now().Add(5 * time.Second))
	var sr SignedRecord
	if err := json.NewDecoder(io.LimitReader(s, maxRecordSize)).Decode(&sr); err != nil {
		return SignedRecord{}, Record{}, err
	}
	r, err := VerifyRecord(pub, sr, p.ID.String(), time.Now())
	return sr, r, err
}

// Discover finds coordinators on the DHT and returns the verified records,
// sorted by URL. Peers whose records fail verification are skipped.
func (n *Node) Discover(ctx context.Context, pub ed25519.PublicKey) ([]SignedRecord, error) {
	ch, err := n.disc.FindPeers(ctx, Namespace)
	if err != nil {
		return nil, err
	}
	seen := map[peer.ID]bool{}
	var out []SignedRecord
	for p := range ch {
		if seen[p.ID] {
			continue
		}
		seen[p.ID] = true
		var sr SignedRecord
		if p.ID == n.Host.ID() {
			n.mu.RLock()
			if n.record != nil {
				sr = *n.record
			}
			n.mu.RUnlock()
			if _, err := VerifyRecord(pub, sr, p.ID.String(), time.Now()); err != nil {
				continue
			}
		} else {
			fctx, cancel := context.WithTimeout(ctx, 8*time.Second)
			sr, _, err = n.FetchRecord(fctx, p, pub)
			cancel()
			if err != nil {
				slog.Debug("p2p: skipping peer", "peer", p.ID, "err", err)
				continue
			}
		}
		out = append(out, sr)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Record.URL < out[j].Record.URL })
	return out, nil
}

func parsePeers(addrs []string) ([]peer.AddrInfo, error) {
	var out []peer.AddrInfo
	for _, a := range addrs {
		if a == "" {
			continue
		}
		ma, err := multiaddr.NewMultiaddr(a)
		if err != nil {
			return nil, fmt.Errorf("bootstrap %q: %w", a, err)
		}
		ai, err := peer.AddrInfoFromP2pAddr(ma)
		if err != nil {
			return nil, fmt.Errorf("bootstrap %q: %w", a, err)
		}
		out = append(out, *ai)
	}
	return out, nil
}
