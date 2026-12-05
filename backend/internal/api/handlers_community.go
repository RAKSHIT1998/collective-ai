package api

import (
	"net/http"
	"strconv"
	"strings"

	"github.com/collective-ai/collective/backend/internal/audit"
	"github.com/collective-ai/collective/backend/internal/auth"
	"github.com/collective-ai/collective/backend/internal/httpx"
	cp "github.com/collective-ai/collective/network/community"
)

// Community posting limit per account, on top of the general request limit.
const communityEventsPerMinute = 30

func (s *Server) communityBindKey(w http.ResponseWriter, r *http.Request) error {
	var in struct {
		PubKey string `json:"pubkey"`
		Proof  string `json:"proof"`
	}
	if err := httpx.Decode(r, &in, smallBody); err != nil {
		return err
	}
	if err := s.Community.BindKey(r.Context(), auth.FromContext(r.Context()).UserID, in.PubKey, in.Proof); err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]string{"pubkey": in.PubKey})
	return nil
}

func (s *Server) communityKeys(w http.ResponseWriter, r *http.Request) error {
	keys, err := s.Community.Keys(r.Context(), auth.FromContext(r.Context()).UserID)
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"data": keys})
	return nil
}

func (s *Server) communitySubmit(w http.ResponseWriter, r *http.Request) error {
	uid := auth.FromContext(r.Context()).UserID
	if !s.allow(w, r, "community:"+uid, communityEventsPerMinute) {
		return nil
	}
	var e cp.Event
	if err := httpx.Decode(r, &e, 64<<10); err != nil {
		return err
	}
	stored, err := s.Community.Submit(r.Context(), uid, e)
	if err != nil {
		return err
	}
	status := 201
	if !stored {
		status = 200 // already had it: resending is safe
	}
	httpx.JSON(w, status, map[string]any{"id": e.ID, "stored": stored})
	return nil
}

func (s *Server) communityChannels(w http.ResponseWriter, r *http.Request) error {
	chs, err := s.Community.Channels(r.Context())
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"data": chs})
	return nil
}

func (s *Server) communityPosts(w http.ResponseWriter, r *http.Request) error {
	ch := r.PathValue("name")
	if !cp.ValidChannel(ch) {
		return httpx.Invalid("name", "channel names are 1-32 lowercase letters, digits or hyphens")
	}
	limit, err := httpx.IntQuery(r, "limit", 50, 1, 200)
	if err != nil {
		return err
	}
	before, _ := strconv.ParseInt(r.URL.Query().Get("before"), 10, 64)
	evs, err := s.Community.ChannelPosts(r.Context(), ch, before, limit)
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"data": evs})
	return nil
}

func (s *Server) communityDMs(w http.ResponseWriter, r *http.Request) error {
	limit, err := httpx.IntQuery(r, "limit", 200, 1, 500)
	if err != nil {
		return err
	}
	after, _ := strconv.ParseInt(r.URL.Query().Get("after"), 10, 64)
	evs, cursor, err := s.Community.DMs(r.Context(), auth.FromContext(r.Context()).UserID, after, limit)
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"data": evs, "cursor": cursor})
	return nil
}

func (s *Server) communityProfiles(w http.ResponseWriter, r *http.Request) error {
	q := r.URL.Query()
	var keys []string
	for _, k := range strings.Split(q.Get("pubkeys"), ",") {
		if k = strings.TrimSpace(k); k != "" {
			keys = append(keys, k)
		}
	}
	if len(keys) > 200 {
		return httpx.Invalid("pubkeys", "at most 200 keys per request")
	}
	evs, err := s.Community.Profiles(r.Context(), keys, q.Get("q"), 50)
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"data": evs})
	return nil
}

func (s *Server) communityReport(w http.ResponseWriter, r *http.Request) error {
	var in struct {
		EventID string `json:"event_id"`
		Reason  string `json:"reason"`
	}
	if err := httpx.Decode(r, &in, smallBody); err != nil {
		return err
	}
	if err := s.Community.Report(r.Context(), auth.FromContext(r.Context()).UserID, in.EventID, in.Reason); err != nil {
		return err
	}
	httpx.JSON(w, 201, map[string]bool{"ok": true})
	return nil
}

func (s *Server) communityStatus(w http.ResponseWriter, r *http.Request) error {
	out := map[string]any{"p2p_enabled": s.CommunityMesh != nil, "relay_peers": []string{}}
	if s.CommunityMesh != nil {
		out["relay_peers"] = s.CommunityMesh.Peers()
	}
	httpx.JSON(w, 200, out)
	return nil
}

func (s *Server) adminCommunityReports(w http.ResponseWriter, r *http.Request) error {
	limit, err := httpx.IntQuery(r, "limit", 100, 1, 500)
	if err != nil {
		return err
	}
	rows, err := s.Community.Reports(r.Context(), r.URL.Query().Get("status"), limit)
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"data": rows})
	return nil
}

func (s *Server) adminCommunityRemove(w http.ResponseWriter, r *http.Request) error {
	var in struct {
		Reason string `json:"reason"`
	}
	if err := httpx.Decode(r, &in, smallBody); err != nil {
		return err
	}
	if strings.TrimSpace(in.Reason) == "" {
		return httpx.Invalid("reason", "a reason is required for the audit log")
	}
	id := r.PathValue("id")
	if err := s.Community.Purge(r.Context(), cp.Purge{EventID: id, Reason: in.Reason}); err != nil {
		return err
	}
	_ = audit.Log(r.Context(), s.DB, audit.Entry{ActorUserID: s.adminID(r), Action: "community.event_removed", TargetType: "community_event",
		TargetID: id, IP: s.ip(r), Metadata: map[string]any{"reason": in.Reason}})
	httpx.JSON(w, 200, map[string]bool{"ok": true})
	return nil
}

func (s *Server) adminCommunityDismiss(w http.ResponseWriter, r *http.Request) error {
	id := r.PathValue("id")
	if err := s.Community.DismissReports(r.Context(), id); err != nil {
		return err
	}
	_ = audit.Log(r.Context(), s.DB, audit.Entry{ActorUserID: s.adminID(r), Action: "community.reports_dismissed", TargetType: "community_event", TargetID: id, IP: s.ip(r)})
	httpx.JSON(w, 200, map[string]bool{"ok": true})
	return nil
}
