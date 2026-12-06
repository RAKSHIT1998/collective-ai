// Package api wires domain services to HTTP routes.
package api

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"strconv"
	"time"

	"github.com/collective-ai/collective/backend/internal/auth"
	"github.com/collective-ai/collective/backend/internal/community"
	"github.com/collective-ai/collective/backend/internal/config"
	"github.com/collective-ai/collective/backend/internal/directory"
	"github.com/collective-ai/collective/backend/internal/httpx"
	"github.com/collective-ai/collective/backend/internal/inference"
	"github.com/collective-ai/collective/backend/internal/models"
	"github.com/collective-ai/collective/backend/internal/notify"
	"github.com/collective-ai/collective/backend/internal/ratelimit"
	"github.com/collective-ai/collective/backend/internal/workers"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
)

// Server holds every dependency the handlers need.
type Server struct {
	Cfg       *config.Config
	DB        *pgxpool.Pool
	Redis     *redis.Client
	Auth      *auth.Service
	Workers   *workers.Service
	Models    *models.Registry
	Inference *inference.Service
	Hub       *notify.Hub
	Directory *directory.Directory // nil when the p2p layer is off
	Community *community.Service
	// CommunityMesh exchanges community events with other coordinators (nil when p2p is off).
	CommunityMesh *community.Mesh
	Limiter       *ratelimit.Limiter
}

// Routes builds the HTTP handler.
func (s *Server) Routes() http.Handler {
	mux := http.NewServeMux()
	user := func(h httpx.HandlerFunc) http.HandlerFunc { return s.Auth.Require(false, false, s.limited(httpx.H(h))) }
	userOrKey := func(h httpx.HandlerFunc) http.HandlerFunc { return s.Auth.Require(false, true, s.limited(httpx.H(h))) }
	admin := func(h httpx.HandlerFunc) http.HandlerFunc { return s.Auth.Require(true, false, s.limited(httpx.H(h))) }
	public := func(h httpx.HandlerFunc) http.HandlerFunc { return s.ipLimited(30, httpx.H(h)) }
	worker := func(h httpx.HandlerFunc) http.HandlerFunc { return s.Workers.Authenticate(httpx.H(h)) }

	// Health & network
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { httpx.JSON(w, 200, map[string]string{"status": "ok"}) })
	mux.HandleFunc("GET /readyz", httpx.H(s.ready))
	mux.HandleFunc("GET /v1/network/info", httpx.H(s.networkInfo))
	mux.HandleFunc("GET /v1/network/coordinators", httpx.H(s.networkCoordinators))
	mux.HandleFunc("GET /v1/network/status", httpx.H(s.networkStatus))

	// Auth
	mux.HandleFunc("POST /v1/auth/register", public(s.register))
	mux.HandleFunc("POST /v1/auth/login", public(s.login))
	mux.HandleFunc("POST /v1/auth/refresh", public(s.refresh))
	mux.HandleFunc("POST /v1/auth/logout", user(s.logout))
	mux.HandleFunc("GET /v1/me", user(s.me))
	mux.HandleFunc("DELETE /v1/me", user(s.deleteMe))
	mux.HandleFunc("POST /v1/me/shared-content/erase", user(s.eraseSharedContent))
	mux.HandleFunc("GET /v1/me/usage", user(s.myUsage))

	// Consent & devices
	mux.HandleFunc("GET /v1/consents", user(s.listConsents))
	mux.HandleFunc("POST /v1/consents", user(s.recordConsent))
	mux.HandleFunc("GET /v1/devices", user(s.listDevices))
	mux.HandleFunc("POST /v1/devices", user(s.registerDevice))
	mux.HandleFunc("POST /v1/devices/{id}/heartbeat", user(s.deviceHeartbeat))
	mux.HandleFunc("GET /v1/devices/{id}/preferences", user(s.getPreferences))
	mux.HandleFunc("PUT /v1/devices/{id}/preferences", user(s.putPreferences))
	mux.HandleFunc("DELETE /v1/devices/{id}", user(s.revokeDevice))

	// Models (GET /v1/models is also the OpenAI-compatible list)
	mux.HandleFunc("GET /v1/models", s.ipLimited(120, httpx.H(s.listModels)))
	mux.HandleFunc("GET /v1/models/{slug}", s.ipLimited(120, httpx.H(s.getModel)))
	mux.HandleFunc("GET /v1/models/{slug}/manifest", s.ipLimited(120, httpx.H(s.manifest)))
	mux.HandleFunc("POST /v1/models/{slug}/download-ticket", user(s.downloadTicket))

	// Conversations
	mux.HandleFunc("GET /v1/conversations", user(s.listConversations))
	mux.HandleFunc("POST /v1/conversations", user(s.createConversation))
	mux.HandleFunc("PATCH /v1/conversations/{id}", user(s.updateConversation))
	mux.HandleFunc("DELETE /v1/conversations/{id}", user(s.deleteConversation))
	mux.HandleFunc("GET /v1/conversations/{id}/messages", user(s.listMessages))
	mux.HandleFunc("POST /v1/conversations/{id}/messages", user(s.addMessage))

	// Shared inference
	mux.HandleFunc("POST /v1/inference/jobs", userOrKey(s.submitJob))
	mux.HandleFunc("GET /v1/inference/jobs", user(s.listJobs))
	mux.HandleFunc("GET /v1/inference/jobs/{id}", userOrKey(s.getJob))
	mux.HandleFunc("GET /v1/inference/jobs/{id}/stream", userOrKey(s.streamJob))
	mux.HandleFunc("POST /v1/inference/jobs/{id}/cancel", userOrKey(s.cancelJob))

	// Contributors (owner side)
	mux.HandleFunc("POST /v1/workers/enrollment-tokens", user(s.createEnrollment))
	mux.HandleFunc("GET /v1/workers", user(s.myWorkers))
	mux.HandleFunc("GET /v1/workers/{id}", user(s.myWorker))
	mux.HandleFunc("DELETE /v1/workers/{id}", user(s.revokeMyWorker))

	// Worker protocol (Ed25519-signed requests)
	mux.HandleFunc("POST /v1/worker/register", s.ipLimited(10, httpx.H(s.workerRegister)))
	mux.HandleFunc("POST /v1/worker/heartbeat", worker(s.workerHeartbeat))
	mux.HandleFunc("POST /v1/worker/assignments/poll", worker(s.workerPoll))
	mux.HandleFunc("POST /v1/worker/jobs/{id}/accept", worker(s.workerAccept))
	mux.HandleFunc("POST /v1/worker/jobs/{id}/reject", worker(s.workerReject))
	mux.HandleFunc("POST /v1/worker/jobs/{id}/events", worker(s.workerEvents))
	mux.HandleFunc("POST /v1/worker/jobs/{id}/complete", worker(s.workerComplete))
	mux.HandleFunc("POST /v1/worker/jobs/{id}/fail", worker(s.workerFail))

	// Community (signed events; direct messages are end-to-end encrypted on device)
	// Open relay API: no account needed (proof of work or key signatures).
	loc, _ := community.ParseLocation(s.Cfg.RelayLocation) // checked at startup
	relay := &community.RelayAPI{Svc: s.Community, Name: "Collective coordinator relay", PowBits: s.Cfg.RelayPowBits, Location: loc,
		ClientIP: s.ip,
		Account: func(r *http.Request) string {
			p, err := s.Auth.Authenticate(r.Context(), r.Header.Get("Authorization"))
			if err != nil || p.APIKeyID != "" {
				return ""
			}
			return p.UserID
		},
		Peers: func() []string {
			if s.CommunityMesh == nil {
				return []string{}
			}
			return s.CommunityMesh.Peers()
		}}
	relay.Mount(mux)
	mux.HandleFunc("GET /v1/community/status", user(s.communityStatus))
	mux.HandleFunc("GET /v1/community/keys", user(s.communityKeys))
	mux.HandleFunc("POST /v1/community/keys", user(s.communityBindKey))
	mux.HandleFunc("POST /v1/community/events", user(s.communitySubmit))
	mux.HandleFunc("GET /v1/community/channels", user(s.communityChannels))
	mux.HandleFunc("GET /v1/community/channels/{name}/posts", user(s.communityPosts))
	mux.HandleFunc("GET /v1/community/dms", user(s.communityDMs))
	mux.HandleFunc("GET /v1/community/profiles", user(s.communityProfiles))
	mux.HandleFunc("POST /v1/community/reports", user(s.communityReport))
	mux.HandleFunc("POST /v1/community/blobs", user(s.communityPutBlob))
	mux.HandleFunc("GET /v1/community/blobs/{hash}", user(s.communityGetBlob))
	mux.HandleFunc("GET /v1/community/backup", user(s.communityGetBackup))
	mux.HandleFunc("PUT /v1/community/backup", user(s.communityPutBackup))
	mux.HandleFunc("DELETE /v1/community/backup", user(s.communityDeleteBackup))

	// Credits
	mux.HandleFunc("GET /v1/credits/balance", user(s.balance))
	mux.HandleFunc("GET /v1/credits/ledger", user(s.ledger))
	mux.HandleFunc("GET /v1/credits/summary", user(s.creditSummary))
	mux.HandleFunc("GET /v1/credits/earnings", user(s.earnings))

	// Developer platform
	mux.HandleFunc("GET /v1/developer/api-keys", user(s.listKeys))
	mux.HandleFunc("POST /v1/developer/api-keys", user(s.createKey))
	mux.HandleFunc("DELETE /v1/developer/api-keys/{id}", user(s.revokeKey))
	mux.HandleFunc("GET /v1/developer/usage", user(s.developerUsage))
	mux.HandleFunc("POST /v1/chat/completions", userOrKey(s.chatCompletions))

	// Administration
	mux.HandleFunc("GET /v1/admin/overview", admin(s.adminOverview))
	mux.HandleFunc("GET /v1/admin/workers", admin(s.adminWorkers))
	mux.HandleFunc("GET /v1/admin/workers/{id}", admin(s.adminWorker))
	mux.HandleFunc("POST /v1/admin/workers/{id}/status", admin(s.adminWorkerStatus))
	mux.HandleFunc("GET /v1/admin/jobs", admin(s.adminJobs))
	mux.HandleFunc("GET /v1/admin/jobs/{id}", admin(s.adminJob))
	mux.HandleFunc("POST /v1/admin/jobs/{id}/cancel", admin(s.adminCancelJob))
	mux.HandleFunc("GET /v1/admin/models", admin(s.adminModels))
	mux.HandleFunc("POST /v1/admin/models/{slug}/status", admin(s.adminModelStatus))
	mux.HandleFunc("POST /v1/admin/models/{slug}/pricing", admin(s.adminModelPricing))
	mux.HandleFunc("GET /v1/admin/users", admin(s.adminUsers))
	mux.HandleFunc("POST /v1/admin/users/{id}/status", admin(s.adminUserStatus))
	mux.HandleFunc("POST /v1/admin/credits/adjust", admin(s.adminAdjustCredits))
	mux.HandleFunc("GET /v1/admin/credits/ledger", admin(s.adminLedger))
	mux.HandleFunc("GET /v1/admin/audit", admin(s.adminAudit))
	mux.HandleFunc("GET /v1/admin/community/reports", admin(s.adminCommunityReports))
	mux.HandleFunc("POST /v1/admin/community/events/{id}/remove", admin(s.adminCommunityRemove))
	mux.HandleFunc("POST /v1/admin/community/events/{id}/dismiss", admin(s.adminCommunityDismiss))

	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) { httpx.WriteError(w, r, httpx.ErrNotFound) })
	return httpx.Middleware(httpx.RelayCORS(httpx.CORS(s.Cfg.CORSOrigins, mux)))
}

// limited applies the per-principal rate limit (API keys use their own).
func (s *Server) limited(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		p := auth.FromContext(r.Context())
		key, limit := "u:"+p.UserID, s.Cfg.RateLimitPerMinute
		if p.APIKeyID != "" {
			key, limit = "k:"+p.APIKeyID, p.RateLimit
		}
		if !s.allow(w, r, key, limit) {
			return
		}
		next(w, r)
	}
}

func (s *Server) ipLimited(perMin int, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.allow(w, r, "ip:"+r.URL.Path+":"+httpx.ClientIP(r, s.Cfg.TrustProxyHeaders), perMin) {
			return
		}
		next(w, r)
	}
}

func (s *Server) allow(w http.ResponseWriter, r *http.Request, key string, limit int) bool {
	res, err := s.Limiter.Allow(r.Context(), key, limit, time.Minute)
	if err != nil {
		slog.Warn("rate limiter unavailable; allowing", "err", err)
	}
	w.Header().Set("X-RateLimit-Limit", strconv.Itoa(res.Limit))
	w.Header().Set("X-RateLimit-Remaining", strconv.Itoa(res.Remaining))
	if !res.Allowed {
		w.Header().Set("Retry-After", strconv.Itoa(int(res.ResetIn.Seconds())+1))
		httpx.WriteError(w, r, httpx.E(429, "rate_limited", fmt.Sprintf("rate limit of %d requests per minute exceeded", limit)))
		return false
	}
	return true
}

func (s *Server) ready(w http.ResponseWriter, r *http.Request) error {
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	checks := map[string]string{"postgres": "ok", "redis": "ok"}
	status := 200
	if err := s.DB.Ping(ctx); err != nil {
		checks["postgres"], status = "unavailable", 503
	}
	if err := s.Redis.Ping(ctx).Err(); err != nil {
		checks["redis"], status = "unavailable", 503
	}
	httpx.JSON(w, status, checks)
	return nil
}
