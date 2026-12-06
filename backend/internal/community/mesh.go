package community

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"sync"
	"time"

	"github.com/collective-ai/collective/backend/internal/directory"
	cp "github.com/collective-ai/collective/network/community"
	pubsub "github.com/libp2p/go-libp2p-pubsub"
	"github.com/libp2p/go-libp2p/core/network"
	"github.com/libp2p/go-libp2p/core/peer"
)

const (
	// Topic is the gossip topic relays exchange new events on.
	Topic = "collective/community/v1"
	// SyncProtocol lets a relay catch up on what it missed.
	SyncProtocol = "/collective/community-sync/1.0.0"
	// BlobProtocol fetches an image blob by hash from a peer relay.
	BlobProtocol = "/collective/community-blob/1.0.0"
	syncPageSize = 500
	maxSyncBody  = 32 << 20
)

type wireMsg struct {
	T     string          `json:"t"` // "event" | "purge"
	Event *cp.Event       `json:"event,omitempty"`
	Purge *cp.SignedPurge `json:"purge,omitempty"`
}

type syncReq struct {
	AfterEvent int64 `json:"after_event"`
	AfterPurge int64 `json:"after_purge"`
	Limit      int   `json:"limit"`
}

// Mesh connects this relay to the other coordinators' relays: gossip for new
// events, plus periodic pull-sync for anything missed (late joiners,
// partitions). Only peers that serve a coordinator record signed by the
// network key may publish or sync.
type Mesh struct {
	svc   *Service
	dir   *directory.Directory
	ps    *pubsub.PubSub
	topic *pubsub.Topic
	self  peer.ID

	mu      sync.RWMutex
	allowed map[peer.ID]bool
	cursors map[peer.ID]syncReq
}

// StartMesh joins the gossip topic and starts the sync loop.
func StartMesh(ctx context.Context, svc *Service, dir *directory.Directory, syncEvery time.Duration) (*Mesh, error) {
	h := dir.Node.Host
	ps, err := pubsub.NewGossipSub(ctx, h)
	if err != nil {
		return nil, err
	}
	m := &Mesh{svc: svc, dir: dir, ps: ps, self: h.ID(), allowed: map[peer.ID]bool{h.ID(): true}, cursors: map[peer.ID]syncReq{}}
	if err := ps.RegisterTopicValidator(Topic, m.validate); err != nil {
		return nil, err
	}
	if m.topic, err = ps.Join(Topic); err != nil {
		return nil, err
	}
	sub, err := m.topic.Subscribe()
	if err != nil {
		return nil, err
	}
	h.SetStreamHandler(SyncProtocol, m.serveSync)
	h.SetStreamHandler(BlobProtocol, m.serveBlob)
	m.refreshPeers(ctx)
	go m.receive(ctx, sub)
	go func() {
		t := time.NewTicker(syncEvery)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				m.refreshPeers(ctx)
				m.syncAll(ctx)
			}
		}
	}()
	return m, nil
}

// refreshPeers rebuilds the allow-list from verified coordinator records and
// connects to those peers so gossip can reach them.
func (m *Mesh) refreshPeers(ctx context.Context) {
	recs := m.dir.Records(ctx)
	allowed := map[peer.ID]bool{m.self: true}
	for _, r := range recs {
		id, err := peer.Decode(r.Record.PeerID)
		if err != nil {
			continue
		}
		allowed[id] = true
		if id != m.self {
			cctx, cancel := context.WithTimeout(ctx, 5*time.Second)
			_ = m.dir.Node.Host.Connect(cctx, peer.AddrInfo{ID: id})
			cancel()
		}
	}
	m.mu.Lock()
	m.allowed = allowed
	m.mu.Unlock()
}

func (m *Mesh) isAllowed(id peer.ID) bool {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.allowed[id]
}

// Peers returns the relays this one exchanges events with.
func (m *Mesh) Peers() []string {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := []string{}
	for id := range m.allowed {
		if id != m.self {
			out = append(out, id.String())
		}
	}
	return out
}

// validate runs before a gossip message is accepted or forwarded.
func (m *Mesh) validate(ctx context.Context, from peer.ID, msg *pubsub.Message) pubsub.ValidationResult {
	if !m.isAllowed(msg.GetFrom()) {
		m.refreshPeers(ctx) // a coordinator that joined since the last refresh
		if !m.isAllowed(msg.GetFrom()) {
			return pubsub.ValidationReject
		}
	}
	var w wireMsg
	if err := json.Unmarshal(msg.Data, &w); err != nil {
		return pubsub.ValidationReject
	}
	switch {
	case w.T == "event" && w.Event != nil:
		if cp.Validate(*w.Event, m.svc.now()) != nil {
			return pubsub.ValidationReject
		}
	case w.T == "purge" && w.Purge != nil:
		if _, err := cp.VerifyPurge(m.svc.netPub(), *w.Purge); err != nil {
			return pubsub.ValidationReject
		}
	default:
		return pubsub.ValidationReject
	}
	msg.ValidatorData = w
	return pubsub.ValidationAccept
}

func (m *Mesh) receive(ctx context.Context, sub *pubsub.Subscription) {
	for {
		msg, err := sub.Next(ctx)
		if err != nil {
			return
		}
		if msg.ReceivedFrom == m.self {
			continue
		}
		w, _ := msg.ValidatorData.(wireMsg)
		origin := msg.GetFrom().String()
		switch w.T {
		case "event":
			if _, err := m.svc.Ingest(ctx, *w.Event, origin); err != nil {
				slog.Warn("community: storing gossiped event", "err", err)
			}
		case "purge":
			if _, err := m.svc.ApplyPurge(ctx, *w.Purge); err != nil {
				slog.Warn("community: applying purge", "err", err)
			}
		}
	}
}

func (m *Mesh) publish(ctx context.Context, w wireMsg) {
	b, err := json.Marshal(w)
	if err != nil {
		return
	}
	if err := m.topic.Publish(ctx, b); err != nil {
		slog.Warn("community: gossip publish failed; peers will catch up by sync", "err", err)
	}
}

// PublishEvent forwards an accepted event to the other relays.
func (m *Mesh) PublishEvent(ctx context.Context, e cp.Event) {
	m.publish(context.WithoutCancel(ctx), wireMsg{T: "event", Event: &e})
}

// PublishPurge forwards a network-signed purge.
func (m *Mesh) PublishPurge(ctx context.Context, sp cp.SignedPurge) {
	m.publish(context.WithoutCancel(ctx), wireMsg{T: "purge", Purge: &sp})
}

func (m *Mesh) serveSync(s network.Stream) {
	defer s.Close()
	if !m.isAllowed(s.Conn().RemotePeer()) {
		_ = s.Reset()
		return
	}
	_ = s.SetDeadline(time.Now().Add(30 * time.Second))
	var req syncReq
	if err := json.NewDecoder(io.LimitReader(s, 4096)).Decode(&req); err != nil {
		_ = s.Reset()
		return
	}
	if req.Limit <= 0 || req.Limit > syncPageSize {
		req.Limit = syncPageSize
	}
	page, err := m.svc.Since(context.Background(), req.AfterEvent, req.AfterPurge, req.Limit)
	if err != nil {
		_ = s.Reset()
		return
	}
	_ = json.NewEncoder(s).Encode(page)
}

func (m *Mesh) syncAll(ctx context.Context) {
	m.mu.RLock()
	var peers []peer.ID
	for id := range m.allowed {
		if id != m.self {
			peers = append(peers, id)
		}
	}
	m.mu.RUnlock()
	for _, id := range peers {
		if n, err := m.SyncFrom(ctx, id); err != nil {
			slog.Debug("community: sync failed", "peer", id, "err", err)
		} else if n > 0 {
			slog.Info("community: synced events from relay", "peer", id, "stored", n)
		}
	}
}

// SyncFrom pulls everything new from one relay, page by page.
func (m *Mesh) SyncFrom(ctx context.Context, id peer.ID) (int, error) {
	total := 0
	for range 50 {
		m.mu.RLock()
		cur := m.cursors[id]
		m.mu.RUnlock()
		cur.Limit = syncPageSize
		page, err := m.fetchPage(ctx, id, cur)
		if err != nil {
			return total, err
		}
		stored, rejected, err := m.svc.ApplyPage(ctx, page, id.String())
		total += stored
		if rejected > 0 {
			slog.Warn("community: relay sent invalid events", "peer", id, "rejected", rejected)
		}
		if err != nil {
			return total, err
		}
		m.mu.Lock()
		m.cursors[id] = syncReq{AfterEvent: page.EventCursor, AfterPurge: page.PurgeCursor}
		m.mu.Unlock()
		if page.EventCursor == cur.AfterEvent && page.PurgeCursor == cur.AfterPurge {
			return total, nil
		}
	}
	return total, nil
}

func (m *Mesh) fetchPage(ctx context.Context, id peer.ID, req syncReq) (SyncPage, error) {
	cctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	s, err := m.dir.Node.Host.NewStream(cctx, id, SyncProtocol)
	if err != nil {
		return SyncPage{}, err
	}
	defer s.Close()
	_ = s.SetDeadline(time.Now().Add(30 * time.Second))
	if err := json.NewEncoder(s).Encode(req); err != nil {
		return SyncPage{}, err
	}
	var page SyncPage
	err = json.NewDecoder(io.LimitReader(s, maxSyncBody)).Decode(&page)
	return page, err
}

type blobReq struct {
	Hash string `json:"hash"`
}

// serveBlob answers a verified peer's request for a blob this relay stores.
// It never fetches on the peer's behalf, so requests can't bounce around.
func (m *Mesh) serveBlob(s network.Stream) {
	defer s.Close()
	if !m.isAllowed(s.Conn().RemotePeer()) {
		_ = s.Reset()
		return
	}
	_ = s.SetDeadline(time.Now().Add(20 * time.Second))
	var req blobReq
	if err := json.NewDecoder(io.LimitReader(s, 256)).Decode(&req); err != nil || !hashRe.MatchString(req.Hash) {
		_ = s.Reset()
		return
	}
	data, err := m.svc.localBlob(context.Background(), req.Hash)
	if err != nil || data == nil {
		_ = s.Reset()
		return
	}
	_, _ = s.Write(data)
}

// FetchBlob asks each verified peer in turn for a blob and returns the
// first answer whose SHA-256 matches.
func (m *Mesh) FetchBlob(ctx context.Context, hash string) ([]byte, error) {
	for _, p := range m.Peers() {
		id, err := peer.Decode(p)
		if err != nil {
			continue
		}
		data, err := m.fetchBlobFrom(ctx, id, hash)
		if err == nil && BlobHash(data) == hash {
			return data, nil
		}
	}
	return nil, ErrBlobMissing
}

func (m *Mesh) fetchBlobFrom(ctx context.Context, id peer.ID, hash string) ([]byte, error) {
	cctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	s, err := m.dir.Node.Host.NewStream(cctx, id, BlobProtocol)
	if err != nil {
		return nil, err
	}
	defer s.Close()
	_ = s.SetDeadline(time.Now().Add(15 * time.Second))
	if err := json.NewEncoder(s).Encode(blobReq{Hash: hash}); err != nil {
		return nil, err
	}
	_ = s.CloseWrite()
	return io.ReadAll(io.LimitReader(s, MaxBlobBytes+1))
}
