package api

import (
	"crypto/ed25519"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/collective-ai/collective/backend/internal/auth"
	"github.com/collective-ai/collective/backend/internal/httpx"
	"github.com/collective-ai/collective/network/p2p"
	"github.com/collective-ai/collective/network/protocol"
	"github.com/jackc/pgx/v5"
)

func (s *Server) networkInfo(w http.ResponseWriter, r *http.Request) error {
	pub := s.Cfg.SigningKey.Public().(ed25519.PublicKey)
	httpx.JSON(w, 200, protocol.NetworkInfo{CoordinatorPublicKey: protocol.B64(pub), KeyID: protocol.KeyID(pub),
		ProtocolVersion: "1", ServerTime: time.Now().UTC()})
	return nil
}

// networkCoordinators lists the coordinators of this network that the p2p
// layer has found, as records signed with the network key. Clients verify
// each signature themselves, so a coordinator can't add a fake peer.
func (s *Server) networkCoordinators(w http.ResponseWriter, r *http.Request) error {
	recs := []p2p.SignedRecord{}
	if s.Directory != nil {
		recs = s.Directory.Records(r.Context())
	}
	httpx.JSON(w, 200, map[string]any{"data": recs, "p2p_enabled": s.Directory != nil})
	return nil
}

// networkStatus is public and aggregate-only: counts, never identities.
func (s *Server) networkStatus(w http.ResponseWriter, r *http.Request) error {
	var online, gpu, mobile, queued, running int
	err := s.DB.QueryRow(r.Context(), `SELECT
		count(*) FILTER (WHERE accepting),
		count(*) FILTER (WHERE accepting AND kind='gpu_server'),
		count(*) FILTER (WHERE accepting AND kind='mobile'),
		(SELECT count(*) FROM inference_jobs WHERE status='QUEUED'),
		(SELECT count(*) FROM inference_jobs WHERE status IN ('ASSIGNED','ACCEPTED','RUNNING'))
		FROM workers WHERE status='active' AND last_heartbeat_at > now() - make_interval(secs => $1)`, s.Cfg.HeartbeatTTL.Seconds()).
		Scan(&online, &gpu, &mobile, &queued, &running)
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"online_workers": online, "gpu_workers": gpu, "mobile_workers": mobile,
		"queued_jobs": queued, "running_jobs": running, "shared_available": online > 0})
	return nil
}

func (s *Server) listModels(w http.ResponseWriter, r *http.Request) error {
	ms, err := s.Models.List(r.Context(), false)
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"object": "list", "data": ms})
	return nil
}

func (s *Server) getModel(w http.ResponseWriter, r *http.Request) error {
	m, err := s.Models.Get(r.Context(), r.PathValue("slug"), false)
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, m)
	return nil
}

func (s *Server) manifest(w http.ResponseWriter, r *http.Request) error {
	sm, err := s.Models.Manifest(r.Context(), r.PathValue("slug"))
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, sm)
	return nil
}

// downloadTicket returns the signed manifest plus the immutable download URL
// and records the intent so the device's library can be tracked.
func (s *Server) downloadTicket(w http.ResponseWriter, r *http.Request) error {
	var in struct {
		DeviceID string `json:"device_id"`
	}
	if err := httpx.Decode(r, &in, smallBody); err != nil {
		return err
	}
	m, err := s.Models.Get(r.Context(), r.PathValue("slug"), false)
	if err != nil {
		return err
	}
	if in.DeviceID != "" {
		tag, err := s.DB.Exec(r.Context(), `INSERT INTO device_models (device_id, model_id)
			SELECT d.id, $3 FROM devices d WHERE d.id::text=$1 AND d.user_id=$2 AND d.revoked_at IS NULL
			ON CONFLICT DO NOTHING`, in.DeviceID, auth.FromContext(r.Context()).UserID, m.ID)
		if err != nil {
			return err
		}
		_ = tag
	}
	sm, err := s.Models.Manifest(r.Context(), m.Slug)
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"manifest": sm, "url": m.DownloadURL, "sha256": m.SHA256, "size_bytes": m.SizeBytes,
		"instructions": "verify the manifest signature against /v1/network/info and the file's SHA-256 before loading"})
	return nil
}

// ---------------------------------------------------------------- conversations

type conversation struct {
	ID        string    `json:"id"`
	Title     string    `json:"title"`
	Privacy   string    `json:"privacy"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
}

func validPrivacy(p string) bool { return p == "local_only" || p == "shared_allowed" }

func (s *Server) listConversations(w http.ResponseWriter, r *http.Request) error {
	limit, err := httpx.IntQuery(r, "limit", 30, 1, 100)
	if err != nil {
		return err
	}
	before := r.URL.Query().Get("before")
	var beforeT any
	if before != "" {
		t, err := time.Parse(time.RFC3339Nano, before)
		if err != nil {
			return httpx.Invalid("before", "before must be an RFC3339 timestamp")
		}
		beforeT = t
	}
	rows, err := s.DB.Query(r.Context(), `SELECT id, title, privacy, created_at, updated_at FROM conversations
		WHERE user_id=$1 AND ($2::timestamptz IS NULL OR updated_at < $2) ORDER BY updated_at DESC LIMIT $3`,
		auth.FromContext(r.Context()).UserID, beforeT, limit)
	if err != nil {
		return err
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (conversation, error) {
		var c conversation
		return c, r.Scan(&c.ID, &c.Title, &c.Privacy, &c.CreatedAt, &c.UpdatedAt)
	})
	if err != nil {
		return err
	}
	var next *string
	if len(out) == limit {
		t := out[len(out)-1].UpdatedAt.Format(time.RFC3339Nano)
		next = &t
	}
	httpx.JSON(w, 200, map[string]any{"data": out, "next_before": next})
	return nil
}

func (s *Server) createConversation(w http.ResponseWriter, r *http.Request) error {
	var in struct {
		Title   string `json:"title"`
		Privacy string `json:"privacy"`
	}
	if err := httpx.Decode(r, &in, smallBody); err != nil {
		return err
	}
	if in.Title == "" {
		in.Title = "New conversation"
	}
	if in.Privacy == "" {
		in.Privacy = "local_only"
	}
	if !validPrivacy(in.Privacy) || utf8.RuneCountInString(in.Title) > 120 {
		return httpx.Invalid("privacy", "privacy must be local_only or shared_allowed; title at most 120 characters")
	}
	var c conversation
	err := s.DB.QueryRow(r.Context(), `INSERT INTO conversations (user_id, title, privacy) VALUES ($1,$2,$3)
		RETURNING id, title, privacy, created_at, updated_at`, auth.FromContext(r.Context()).UserID, strings.TrimSpace(in.Title), in.Privacy).
		Scan(&c.ID, &c.Title, &c.Privacy, &c.CreatedAt, &c.UpdatedAt)
	if err != nil {
		return err
	}
	httpx.JSON(w, 201, c)
	return nil
}

func (s *Server) updateConversation(w http.ResponseWriter, r *http.Request) error {
	var in struct {
		Title   *string `json:"title"`
		Privacy *string `json:"privacy"`
	}
	if err := httpx.Decode(r, &in, smallBody); err != nil {
		return err
	}
	if in.Title != nil && (strings.TrimSpace(*in.Title) == "" || utf8.RuneCountInString(*in.Title) > 120) {
		return httpx.Invalid("title", "title must be 1 to 120 characters")
	}
	if in.Privacy != nil && !validPrivacy(*in.Privacy) {
		return httpx.Invalid("privacy", "privacy must be local_only or shared_allowed")
	}
	var c conversation
	err := s.DB.QueryRow(r.Context(), `UPDATE conversations SET title=COALESCE($3,title), privacy=COALESCE($4,privacy), updated_at=now()
		WHERE id::text=$1 AND user_id=$2 RETURNING id, title, privacy, created_at, updated_at`,
		r.PathValue("id"), auth.FromContext(r.Context()).UserID, in.Title, in.Privacy).Scan(&c.ID, &c.Title, &c.Privacy, &c.CreatedAt, &c.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpx.ErrNotFound
	}
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, c)
	return nil
}

func (s *Server) deleteConversation(w http.ResponseWriter, r *http.Request) error {
	tag, err := s.DB.Exec(r.Context(), `DELETE FROM conversations WHERE id::text=$1 AND user_id=$2`, r.PathValue("id"), auth.FromContext(r.Context()).UserID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return httpx.ErrNotFound
	}
	w.WriteHeader(204)
	return nil
}

type message struct {
	ID        string    `json:"id"`
	Role      string    `json:"role"`
	Content   string    `json:"content"`
	ModelSlug string    `json:"model"`
	Source    string    `json:"source"`
	JobID     *string   `json:"job_id"`
	CreatedAt time.Time `json:"created_at"`
}

// listMessages pages newest-first so long conversations never load whole.
func (s *Server) listMessages(w http.ResponseWriter, r *http.Request) error {
	limit, err := httpx.IntQuery(r, "limit", 50, 1, 200)
	if err != nil {
		return err
	}
	var beforeT any
	if b := r.URL.Query().Get("before"); b != "" {
		t, err := time.Parse(time.RFC3339Nano, b)
		if err != nil {
			return httpx.Invalid("before", "before must be an RFC3339 timestamp")
		}
		beforeT = t
	}
	rows, err := s.DB.Query(r.Context(), `SELECT m.id, m.role, m.content, m.model_slug, m.source, m.job_id::text, m.created_at
		FROM messages m JOIN conversations c ON c.id=m.conversation_id
		WHERE c.id::text=$1 AND c.user_id=$2 AND ($3::timestamptz IS NULL OR m.created_at < $3)
		ORDER BY m.created_at DESC LIMIT $4`, r.PathValue("id"), auth.FromContext(r.Context()).UserID, beforeT, limit)
	if err != nil {
		return err
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (message, error) {
		var m message
		return m, r.Scan(&m.ID, &m.Role, &m.Content, &m.ModelSlug, &m.Source, &m.JobID, &m.CreatedAt)
	})
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"data": out})
	return nil
}

// addMessage stores a message produced on-device (local inference), only
// when the user syncs history. Local-only conversations stay on the device by
// default; the app calls this only if the user enabled history sync.
func (s *Server) addMessage(w http.ResponseWriter, r *http.Request) error {
	var in struct {
		Role    string `json:"role"`
		Content string `json:"content"`
		Model   string `json:"model"`
		Source  string `json:"source"`
	}
	if err := httpx.Decode(r, &in, 64<<10); err != nil {
		return err
	}
	if in.Role != "user" && in.Role != "assistant" {
		return httpx.Invalid("role", "role must be user or assistant")
	}
	if in.Source != "local" {
		return httpx.Invalid("source", "only locally generated messages can be added directly")
	}
	if in.Content == "" || utf8.RuneCountInString(in.Content) > 32000 {
		return httpx.Invalid("content", "content must be 1 to 32000 characters")
	}
	var m message
	err := s.DB.QueryRow(r.Context(), `INSERT INTO messages (conversation_id, role, content, model_slug, source)
		SELECT c.id, $3, $4, $5, 'local' FROM conversations c WHERE c.id::text=$1 AND c.user_id=$2
		RETURNING id, role, content, model_slug, source, job_id::text, created_at`,
		r.PathValue("id"), auth.FromContext(r.Context()).UserID, in.Role, in.Content, in.Model).
		Scan(&m.ID, &m.Role, &m.Content, &m.ModelSlug, &m.Source, &m.JobID, &m.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpx.ErrNotFound
	}
	if err != nil {
		return err
	}
	_, _ = s.DB.Exec(r.Context(), `UPDATE conversations SET updated_at=now() WHERE id::text=$1`, r.PathValue("id"))
	httpx.JSON(w, 201, m)
	return nil
}
