// Package audit records privileged and security-relevant actions in the
// append-only audit_logs table.
package audit

import (
	"context"
	"encoding/json"
	"log/slog"

	"github.com/collective-ai/collective/backend/internal/db"
	"github.com/collective-ai/collective/backend/internal/httpx"
)

// Entry describes one audited action. Metadata must never contain secrets,
// prompts or model output.
type Entry struct {
	ActorUserID   string
	ActorWorkerID string
	Action        string
	TargetType    string
	TargetID      string
	IP            string
	Metadata      map[string]any
}

func nullable(s string) any {
	if s == "" {
		return nil
	}
	return s
}

// Log writes an entry using q (a pool or a transaction).
func Log(ctx context.Context, q db.Querier, e Entry) error {
	meta, _ := json.Marshal(e.Metadata)
	if e.Metadata == nil {
		meta = []byte("{}")
	}
	_, err := q.Exec(ctx, `INSERT INTO audit_logs (actor_user_id, actor_worker_id, action, target_type, target_id, ip, request_id, metadata)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, nullable(e.ActorUserID), nullable(e.ActorWorkerID), e.Action, e.TargetType, e.TargetID,
		e.IP, httpx.RequestID(ctx), meta)
	if err != nil {
		slog.Error("audit log write failed", "action", e.Action, "err", err)
	}
	return err
}
