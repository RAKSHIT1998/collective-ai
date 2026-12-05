// Package notify wakes stream readers and the scheduler. Notifications are
// hints only: every reader re-reads PostgreSQL, so a lost message costs
// latency (bounded by the poll interval), never correctness.
package notify

import (
	"context"
	"log/slog"
	"sync"

	"github.com/redis/go-redis/v9"
)

type Hub struct {
	R    *redis.Client
	mu   sync.Mutex
	subs map[string]map[chan struct{}]struct{}
}

func New(r *redis.Client) *Hub { return &Hub{R: r, subs: map[string]map[chan struct{}]struct{}{}} }

// Run relays Redis pub/sub messages to local subscribers until ctx ends.
func (h *Hub) Run(ctx context.Context) {
	ps := h.R.PSubscribe(ctx, "collective:*")
	defer ps.Close()
	ch := ps.Channel()
	for {
		select {
		case <-ctx.Done():
			return
		case m, ok := <-ch:
			if !ok {
				return
			}
			h.local(m.Channel)
		}
	}
}

func (h *Hub) local(topic string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for c := range h.subs[topic] {
		select {
		case c <- struct{}{}:
		default:
		}
	}
}

// Publish signals topic across all coordinator instances.
func (h *Hub) Publish(ctx context.Context, topic string) {
	t := "collective:" + topic
	h.local(t)
	if err := h.R.Publish(ctx, t, "1").Err(); err != nil {
		slog.Warn("notify publish failed", "err", err)
	}
}

// Subscribe returns a channel signalled on topic and a cancel func.
func (h *Hub) Subscribe(topic string) (<-chan struct{}, func()) {
	t := "collective:" + topic
	c := make(chan struct{}, 1)
	h.mu.Lock()
	if h.subs[t] == nil {
		h.subs[t] = map[chan struct{}]struct{}{}
	}
	h.subs[t][c] = struct{}{}
	h.mu.Unlock()
	return c, func() {
		h.mu.Lock()
		delete(h.subs[t], c)
		if len(h.subs[t]) == 0 {
			delete(h.subs, t)
		}
		h.mu.Unlock()
	}
}
