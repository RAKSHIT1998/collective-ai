# Operations

## Running locally

```
make setup        # .env with random secrets (never overwrites)
make infra-up     # postgres + redis (Docker)
make dev          # coordinator on :8080 — migrates and seeds on start
make worker-llama # build llama-server (once)
make worker-token EMAIL=you@example.com   # prints COLLECTIVE_ENROLLMENT_TOKEN
make worker-run   # with the token exported
make e2e          # live check: app client + OpenAI stream
```

Everything in containers: `make compose-up`, then `make compose-worker` with
`COLLECTIVE_ENROLLMENT_TOKEN` set. Behind a TLS-intercepting proxy, set
`PROXY_CA_FILE` (used only at build time).

## Production checklist

1. `COLLECTIVE_ENV=production`; `make production-check` passes.
2. Postgres with TLS (`sslmode=verify-full`), backups and PITR; Redis on a
   private network or `rediss://`.
3. TLS termination in front of the coordinator; set `TRUST_PROXY_HEADERS=true`
   only behind a proxy you control.
4. Secrets from a secret manager, not files. The coordinator signing key is
   pinned by every worker: rotating it requires re-enrolling workers.
5. Run ≥2 coordinator replicas; they coordinate via Postgres locks.
6. `GET /readyz` for load-balancer health; JSON logs on stdout (no request
   bodies or credentials are logged).
7. Grant the first admin: `coordinator make-admin <email>`.

## Workers on bare metal

`sudo workers/gpu-worker/install.sh --coordinator https://… --token … [--cuda] --start`
installs a hardened systemd unit running as user `collective` (no
capabilities, read-only system, writes only `/var/lib/collective`).
