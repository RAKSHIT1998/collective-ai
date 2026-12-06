package api

import (
	"net/http"

	"github.com/collective-ai/collective/backend/internal/auth"
	"github.com/collective-ai/collective/backend/internal/community"
	"github.com/collective-ai/collective/backend/internal/httpx"
	"github.com/collective-ai/collective/network/protocol"
)

// Image uploads per account per minute.
const communityBlobsPerMinute = 30

// Blobs travel as base64url in JSON (simplest for the app to send and to
// show as an image).
func (s *Server) communityPutBlob(w http.ResponseWriter, r *http.Request) error {
	uid := auth.FromContext(r.Context()).UserID
	if !s.allow(w, r, "community-blob:"+uid, communityBlobsPerMinute) {
		return nil
	}
	var in struct {
		Data string `json:"data"`
	}
	if err := httpx.Decode(r, &in, community.MaxBlobBytes*4/3+1024); err != nil {
		return err
	}
	data, err := protocol.FromB64(in.Data)
	if err != nil {
		return httpx.Invalid("data", "data must be base64url")
	}
	hash, err := s.Community.PutBlob(r.Context(), uid, data)
	if err != nil {
		return err
	}
	httpx.JSON(w, 201, map[string]any{"hash": hash, "size": len(data)})
	return nil
}

func (s *Server) communityGetBlob(w http.ResponseWriter, r *http.Request) error {
	hash := r.PathValue("hash")
	data, err := s.Community.GetBlob(r.Context(), hash)
	if err != nil {
		return err
	}
	if data == nil {
		return community.ErrBlobMissing
	}
	// Content-addressed: the bytes for a hash never change.
	w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	httpx.JSON(w, 200, map[string]any{"hash": hash, "data": protocol.B64(data)})
	return nil
}

func (s *Server) communityPutBackup(w http.ResponseWriter, r *http.Request) error {
	var in struct {
		Backup string `json:"backup"`
	}
	if err := httpx.Decode(r, &in, smallBody); err != nil {
		return err
	}
	if err := s.Community.SaveBackup(r.Context(), auth.FromContext(r.Context()).UserID, in.Backup); err != nil {
		return err
	}
	w.WriteHeader(204)
	return nil
}

func (s *Server) communityGetBackup(w http.ResponseWriter, r *http.Request) error {
	b, at, err := s.Community.Backup(r.Context(), auth.FromContext(r.Context()).UserID)
	if err != nil {
		return err
	}
	httpx.JSON(w, 200, map[string]any{"backup": b, "updated_at": at})
	return nil
}

func (s *Server) communityDeleteBackup(w http.ResponseWriter, r *http.Request) error {
	if err := s.Community.DeleteBackup(r.Context(), auth.FromContext(r.Context()).UserID); err != nil {
		return err
	}
	w.WriteHeader(204)
	return nil
}
