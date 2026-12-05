// Package models is the model registry: verified artifacts, licensing
// metadata, approval workflow, pricing and signed manifests.
package models

import (
	"context"
	"crypto/ed25519"
	"errors"
	"fmt"
	"time"

	"github.com/collective-ai/collective/backend/internal/credits"
	"github.com/collective-ai/collective/backend/internal/httpx"
	"github.com/collective-ai/collective/network/protocol"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Model is the registry view of a model.
type Model struct {
	ID                 string    `json:"uuid"`
	Slug               string    `json:"id"` // OpenAI-compatible id
	Object             string    `json:"object"`
	OwnedBy            string    `json:"owned_by"`
	Created            int64     `json:"created"`
	Name               string    `json:"name"`
	Publisher          string    `json:"publisher"`
	Description        string    `json:"description"`
	License            string    `json:"license"`
	LicenseURL         string    `json:"license_url"`
	CommercialUse      bool      `json:"commercial_use"`
	ParameterCount     int64     `json:"parameter_count"`
	Format             string    `json:"format"`
	Quantization       string    `json:"quantization"`
	SizeBytes          int64     `json:"size_bytes"`
	SHA256             string    `json:"sha256"`
	DownloadURL        string    `json:"download_url"`
	SourceRepo         string    `json:"source_repo"`
	SourceRevision     string    `json:"source_revision"`
	ContextLength      int       `json:"context_length"`
	RequiredRAMMB      int       `json:"required_ram_mb"`
	Platforms          []string  `json:"platforms"`
	Status             string    `json:"status"`
	PriceInputPerMTok  int64     `json:"price_input_per_mtok"`
	PriceOutputPerMTok int64     `json:"price_output_per_mtok"`
	OnlineWorkers      int       `json:"online_workers"`
	UpdatedAt          time.Time `json:"updated_at"`
}

// Pricing returns the model's credit pricing.
func (m *Model) Pricing() credits.Pricing {
	return credits.Pricing{InputPerMTok: m.PriceInputPerMTok, OutputPerMTok: m.PriceOutputPerMTok}
}

// Registry provides model operations.
type Registry struct {
	DB           *pgxpool.Pool
	Key          ed25519.PrivateKey
	HeartbeatTTL time.Duration
}

const cols = `m.id, m.slug, m.name, m.publisher, m.description, m.license, m.license_url, m.commercial_use, m.parameter_count,
	m.format, m.quantization, m.size_bytes, m.sha256, m.download_url, m.source_repo, m.source_revision, m.context_length,
	m.required_ram_mb, m.platforms, m.status, m.price_input_per_mtok, m.price_output_per_mtok, m.updated_at, m.created_at,
	(SELECT count(*) FROM worker_models wm JOIN workers w ON w.id=wm.worker_id
	  WHERE wm.model_id=m.id AND w.status='active' AND w.accepting AND w.last_heartbeat_at > now() - $1::interval)`

func scan(r pgx.Row) (*Model, error) {
	var m Model
	var created time.Time
	err := r.Scan(&m.ID, &m.Slug, &m.Name, &m.Publisher, &m.Description, &m.License, &m.LicenseURL, &m.CommercialUse,
		&m.ParameterCount, &m.Format, &m.Quantization, &m.SizeBytes, &m.SHA256, &m.DownloadURL, &m.SourceRepo,
		&m.SourceRevision, &m.ContextLength, &m.RequiredRAMMB, &m.Platforms, &m.Status, &m.PriceInputPerMTok,
		&m.PriceOutputPerMTok, &m.UpdatedAt, &created, &m.OnlineWorkers)
	m.Object, m.OwnedBy, m.Created = "model", m.Publisher, created.Unix()
	return &m, err
}

func (r *Registry) ttl() string { return fmt.Sprintf("%d seconds", int(r.HeartbeatTTL.Seconds())) }

// List returns models; includeAll adds non-approved models (admin).
func (r *Registry) List(ctx context.Context, includeAll bool) ([]*Model, error) {
	rows, err := r.DB.Query(ctx, `SELECT `+cols+` FROM models m WHERE $2 OR m.status='approved' ORDER BY m.parameter_count, m.slug`, r.ttl(), includeAll)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []*Model
	for rows.Next() {
		m, err := scan(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// Get returns one model by slug. Unapproved models are hidden unless includeAll.
func (r *Registry) Get(ctx context.Context, slug string, includeAll bool) (*Model, error) {
	m, err := scan(r.DB.QueryRow(ctx, `SELECT `+cols+` FROM models m WHERE m.slug=$2 AND ($3 OR m.status='approved')`, r.ttl(), slug, includeAll))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, httpx.E(404, "model_not_found", "no approved model with this id")
	}
	return m, err
}

// Manifest returns the signed manifest for an approved model.
func (r *Registry) Manifest(ctx context.Context, slug string) (protocol.SignedManifest, error) {
	m, err := r.Get(ctx, slug, false)
	if err != nil {
		return protocol.SignedManifest{}, err
	}
	return protocol.SignManifest(r.Key, ToManifest(m))
}

// ToManifest converts a registry row into the signed manifest shape.
func ToManifest(m *Model) protocol.ModelManifest {
	return protocol.ModelManifest{
		Slug: m.Slug, Name: m.Name, Publisher: m.Publisher, License: m.License, Format: m.Format,
		Quantization: m.Quantization, SizeBytes: m.SizeBytes, SHA256: m.SHA256, DownloadURL: m.DownloadURL,
		SourceRepo: m.SourceRepo, SourceRev: m.SourceRevision, ContextLength: m.ContextLength,
		RequiredRAMMB: m.RequiredRAMMB, Platforms: m.Platforms,
	}
}

// SetStatus moves a model through the approval workflow.
func (r *Registry) SetStatus(ctx context.Context, slug, status string) error {
	switch status {
	case "approved", "rejected", "deprecated", "pending":
	default:
		return httpx.Invalid("status", "status must be approved, rejected, deprecated or pending")
	}
	tag, err := r.DB.Exec(ctx, `UPDATE models SET status=$2, updated_at=now() WHERE slug=$1`, slug, status)
	if err == nil && tag.RowsAffected() == 0 {
		return httpx.ErrNotFound
	}
	return err
}

// SetPricing changes per-model pricing (admin override).
func (r *Registry) SetPricing(ctx context.Context, slug string, in, out int64) error {
	if in < 0 || out < 0 || in > 1e9 || out > 1e9 {
		return httpx.Invalid("price", "prices must be between 0 and 1e9 credits per million tokens")
	}
	tag, err := r.DB.Exec(ctx, `UPDATE models SET price_input_per_mtok=$2, price_output_per_mtok=$3, updated_at=now() WHERE slug=$1`, slug, in, out)
	if err == nil && tag.RowsAffected() == 0 {
		return httpx.ErrNotFound
	}
	return err
}
