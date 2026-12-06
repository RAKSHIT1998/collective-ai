# Worker protocol

Workers connect **outbound only** over HTTPS and long-poll for work; they
never accept inbound connections. (libp2p/QUIC transport and relays are not
implemented.)

## Identity and registration

1. The owner creates a single-use enrollment token (24 h) after recording
   `compute_contribution` consent.
2. The worker generates an Ed25519 key locally (`worker.key`, mode 600; the
   private key never leaves the machine) and calls `POST /v1/worker/register`
   with its public key and a proof signature over
   `"collective-register-v1\n<token>\n<base64url pubkey>"`.
3. The coordinator stores only the public key and returns the worker id and
   its own public key, which the worker pins in `state.json`; it refuses to run
   if the coordinator key later changes.

## Request signing

Every worker request carries `X-Collective-Worker`, `X-Collective-Timestamp`,
`X-Collective-Nonce` and `X-Collective-Signature`: an Ed25519 signature over

```
collective-request-v1\n<METHOD>\n<PATH>\n<unix ts>\n<nonce>\n<sha256 hex of body>
```

Timestamps outside ±60 s are rejected; nonces are single-use (Redis `SETNX`
with TTL); revoked or suspended workers are refused.

## Heartbeats and capability

Every 10 s: measured hardware (RAM/VRAM free, cores, GPUs via `nvidia-smi`),
thermal state (`unknown` when no sensor is readable — never guessed),
accepting flag and installed models with their SHA-256. Only models whose hash
matches the signed catalogue are recorded as servable. Throughput, time to
first token and reliability are **measured by the coordinator** from completed
jobs, not self-reported.

Phones can't measure free memory reliably, so a `mobile` worker reports
`ram_free_mb: 0` and lists the models already resident in its runtime in
`hardware.loaded_models`. A resident model satisfies the memory filter (running
it needs no new allocation); every other filter still applies. The phone
client (`apps/mobile/src/core/mobileWorker.ts`) speaks exactly this protocol;
its signatures are tested against vectors produced by `network/protocol`.

## Scheduling

Hard filters: not excluded for this job, fresh heartbeat, thermal not
serious/critical, free capacity, enough memory for the model (or the model
already resident), reliability ≥
0.25. Then tiering (mobile before GPU only when mobile workers exist and
`SCHEDULER_PREFER_MOBILE`; with `SCHEDULER_MOBILE_ONLY=true` non-phone
workers are excluded and jobs wait for a phone), then a score: reliability 0.30, measured
performance 0.25, load 0.15, fairness 0.15, region 0.10, freshness 0.05. Fairness
falls as a worker's attempts in the last 10 minutes rise (1/(1+n/2)), so work
spreads across contributors instead of piling onto the fastest few. A worker
with fewer than 3 outcomes is in a trial period and is scored as fast and at
least 0.9 reliable, so new contributors get tried and measured. Reliability is
Laplace-smoothed: (completed+1)/(completed+failed+expired+2). Assignment uses
`FOR UPDATE SKIP LOCKED` plus an advisory lock so coordinators can scale out.

## Leases and fencing

An assignment carries a coordinator-signed lease
(`"collective-lease-v1\n"` + payload: job, worker, fencing token, expiry).
The worker verifies it before accepting. Every subsequent call includes the
fencing token; a stale token (lease expired and reassigned) gets `409
stale_lease`, so a slow or partitioned worker can never complete or bill a
job that moved elsewhere. Leases are extended by output events; an expired
lease puts the job back in the queue with that worker excluded.

## Output and completion

Deltas are batched (~100 ms or 24 tokens). Output is capped at `max_tokens ×
32` bytes. On completion, reported token counts are bounded (completion ≤
min(max_tokens, output bytes); prompt ≤ prompt bytes + template allowance)
before settlement. A `{"cancel":true}` response to an events call tells the
worker to stop.
