# Coordinator HTTP API

Base URL: the coordinator (`http://localhost:8080` in development). JSON in
and out; errors are `{"error":{"code","message","details"},"request_id"}`.
Every response carries `X-Request-Id`. List endpoints return `{"data":[…]}`
(never `null`).

Auth types: **public**, **user** (access token from login, 15 min, refresh
rotates), **key** (developer API key), **worker** (Ed25519 request
signature, see [protocol](../protocol.md)), **admin** (user with role admin;
re-checked against the database on every request).

| Method & path | Auth | Purpose |
|---|---|---|
| GET /healthz, /readyz | public | Liveness; readiness checks Postgres and Redis |
| GET /v1/network/info | public | Coordinator Ed25519 public key (pin it) |
| GET /v1/network/status | public | Online workers, queue depth, `shared_available` |
| POST /v1/auth/register, /login, /refresh, /logout | public/user | Accounts. Refresh-token reuse revokes the session family |
| GET/DELETE /v1/me | user | Profile; delete account (`{"confirm":"DELETE MY ACCOUNT"}`) |
| POST /v1/me/shared-content/erase | user | Remove text of your finished shared jobs (billing kept) |
| GET /v1/me/usage | user | Your usage and your workers' served work |
| GET/POST /v1/consents | user | Versioned consent records: `shared_inference`, `compute_contribution`, `analytics`, `advertising` |
| /v1/devices… | user | Register devices (Ed25519 public key), heartbeats, contribution preferences, revoke |
| GET /v1/models[/{slug}] | public | Catalogue (approved only). Also the OpenAI model list |
| GET /v1/models/{slug}/manifest | public | Coordinator-signed manifest (URL, size, SHA-256, license) |
| /v1/conversations… | user | Server-side history for shared conversations; `local_only` conversations refuse shared jobs |
| POST /v1/inference/jobs | user/key | Submit a shared job (idempotency key required) |
| GET /v1/inference/jobs/{id}[/stream] | user/key | Status; SSE stream resumable with `?after=<seq>` or `Last-Event-ID` |
| POST /v1/inference/jobs/{id}/cancel | user/key | Cancel; releases reserved credits |
| POST /v1/workers/enrollment-tokens | user | Single-use, 24 h token (needs `compute_contribution` consent) |
| GET/DELETE /v1/workers[/{id}] | user | Your workers and their measured stats; revoke |
| /v1/worker/… | worker | Register, heartbeat, poll, accept/reject, events, complete, fail |
| GET /v1/credits/balance, /ledger, /summary | user | Credits from the append-only ledger |
| GET /v1/credits/earnings?days=30 | user | What the caller's workers earned (1–365 days): totals and breakdowns by UTC day, by device and by model, from settled jobs |
| GET/POST /v1/community/keys | user | List / link a community key to your account (proof signed by the key) |
| POST /v1/community/events | user | Submit a signed event (profile, post, dm, delete); 30 per minute. See [community](../community.md) |
| GET /v1/community/channels, /channels/{name}/posts | user | Channels; posts newest first (`?before=<unix>`) |
| GET /v1/community/dms | user | Your encrypted DMs after a cursor (`?after=`) |
| GET /v1/community/profiles | user | `?pubkeys=a,b` or `?q=name` |
| POST /v1/community/reports; GET /v1/community/status | user | Report an event; relay peers |
| POST /v1/community/blobs; GET /v1/community/blobs/{sha256} | user | Upload a photo (`{"data": base64url}`, ≤ 512 KB, needs a linked key, 30/min) / fetch one by hash, from peer relays if needed |
| GET/PUT/DELETE /v1/community/backup | user | Your passphrase-encrypted key backup (opaque to the relay, ≤ 4096 chars) |
| /v1/developer/api-keys, /usage | user | API keys and per-request usage |
| POST /v1/chat/completions | key/user | [OpenAI-compatible](openai-compatibility.md) |
| /v1/admin/… | admin | Overview, workers, jobs (no content), models, users, credits, community reports and removal, audit |

Job lifecycle: `CREATED → QUEUED → ASSIGNED → ACCEPTED → RUNNING →
COMPLETED`, with `RETRYING → QUEUED` on worker failure or lease expiry (up
to 3 attempts, failed workers excluded), and terminal `FAILED`, `EXPIRED`
(no capacity before the queue deadline) or `CANCELLED`.
