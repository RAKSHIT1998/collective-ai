# Architecture

```
 ┌──────────── phone ────────────┐          ┌──── contributor machine ────┐
 │ Collective app (Expo/RN)      │          │ collective-worker (Go)       │
 │  • llama.rn on-device model   │          │  • Ed25519 identity          │
 │  • signed-manifest + SHA-256  │  HTTPS   │  • llama-server on 127.0.0.1 │
 │  • routing: never silent      ├────┐ ┌───┤  • outbound long-poll only   │
 └───────────────────────────────┘    │ │   └──────────────────────────────┘
 ┌─ web console (Next.js) ─┐          ▼ ▼
 │ developer + admin       ├──► Coordinator (Go modular monolith) ──► Postgres (authoritative)
 └─────────────────────────┘     auth · devices · workers · models     Redis (rate limits,
 OpenAI SDKs ──────────────────► scheduler · inference · credits         nonces, pub/sub wakeups)
                                  metering · admin · audit
```

**Coordinator** (`backend/`): one Go binary. Packages map to bounded
contexts — `auth`, `workers`, `models`, `scheduler` (pure scoring),
`inference` (job state machine, dispatch, reaper), `credits` (ledger),
`audit`, `ratelimit`, `notify`, `api` (HTTP). Postgres is the source of
truth: the queue is the `inference_jobs` table, claimed with `FOR UPDATE
SKIP LOCKED`; the per-job `job_events` log (with sequence numbers) is what
makes SSE streams resumable after any disconnect. Redis is only an
accelerator: losing it degrades latency (pub/sub wakeups fall back to
polling ticks), not correctness. Several coordinator replicas can run
against the same database.

**Worker** (`workers/gpu-worker/`): registers with a one-time token,
heartbeats measured hardware, downloads models only from the signed manifest
and verifies SHA-256, runs llama.cpp's `llama-server` bound to loopback, and
executes leased jobs with fencing tokens. CPU and NVIDIA builds.

**Mobile app** (`apps/mobile/`): local inference via llama.rn, shared
inference via the coordinator, explicit consent, per-conversation privacy,
honest source labels, resumable streams and OS-scheduled background checks.
`src/core` is platform-free and unit-tested in Node; `src/native` wraps Expo
modules.

**Credits** (`credits_ledger`): append-only (a trigger forbids UPDATE and
DELETE), idempotency key per entry. Submit places a hold from `max_tokens`;
settlement charges actual tokens (capped at the hold), pays 70% to the worker
owner and the rest to the platform account — zero-sum, verified by tests.
Self-dealing (requester owns the worker) is charged and paid nothing.

## Decisions

- [ADR-001](adr/001-postgres-queue.md): Postgres as queue and event log.
- [ADR-002](adr/002-outbound-workers.md): outbound long-poll workers before P2P.
- [ADR-003](adr/003-no-silent-routing.md): the app never silently switches local/shared.

## Not built yet

libp2p/QUIC transport and relays, phones as workers, push notifications
(APNs/FCM), payments/subscriptions/ads, model hosting marketplace, partner
and financial dashboards. See [STATUS.md](STATUS.md).
