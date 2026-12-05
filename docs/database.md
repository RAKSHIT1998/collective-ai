# Database

PostgreSQL 16. Migrations are embedded in the coordinator
(`backend/migrations/*.sql`), applied under an advisory lock by `serve` or
`coordinator migrate`, and tracked in `schema_migrations`.

| Area | Tables | Notes |
|---|---|---|
| Identity | `users`, `admin_users`, `sessions` | Argon2id hashes; sessions hold SHA-256 of refresh tokens with family ids for reuse detection |
| Consent | `consent_records` | Append-only history; latest record per type with the current policy version counts |
| Devices | `devices`, `contributor_preferences`, `device_models` | Device Ed25519 public keys and contribution limits |
| Models | `models` | Signed-catalogue source: URL pinned to a commit, size, SHA-256, license, status, prices |
| Workers | `worker_enrollment_tokens`, `workers`, `worker_models`, `worker_heartbeats` | Public keys only; measured TPS/TTFT/reliability; heartbeats pruned |
| Inference | `inference_jobs`, `job_attempts`, `job_leases`, `job_events` | Queue, per-attempt scores, fencing tokens, resumable event log |
| History | `conversations`, `messages` | Shared conversations only; `local_only` conversations never accept jobs |
| Developer | `api_keys` | SHA-256 of keys, prefix for display, per-key rate limit |
| Credits | `credit_accounts`, `credit_ledger`, `credit_holds`, `usage_records` | Ledger is append-only (trigger) with per-entry idempotency keys |
| Audit | `audit_logs` | Append-only (trigger) |

Account deletion (`DELETE /v1/me`) runs in one transaction: conversations,
sessions, devices and job event logs are deleted; request and output text of
every job is redacted; API keys and workers are revoked; the user row is
anonymised (email, name and password hash replaced). Ledger, usage and audit
rows are kept — without content — because they are append-only accounting
records.
