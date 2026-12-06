# Security and privacy model

## What is and isn't protected

| Data | Who can read it |
|---|---|
| On-device chats | Only the phone. Never uploaded. |
| Shared prompts/answers | TLS in transit; the **assigned worker must read them** (not end-to-end encrypted); for a sampled temperature-0 job a second worker also reads them, and that copy is wiped once it finishes (`docs/verification.md`); stored by the coordinator for the user's history until erased (`/v1/me/shared-content/erase`) or account deletion. Admin APIs do not return content. |
| Passwords | Argon2id hashes only. |
| Access/refresh tokens, API keys | Refresh tokens and API keys stored as SHA-256; app tokens in the OS keystore. |
| Worker/device private keys | Generated and kept on the worker/device. The coordinator stores public keys only. |
| Coordinator signing key | Environment secret; signs leases and model manifests. |

## Threats and mitigations

- **Malicious worker** returns garbage or inflates usage → token counts
  bounded by the coordinator; output capped; measured reliability lowers
  ranking; owners can be suspended/revoked; self-dealing earns nothing;
  a sample of temperature-0 jobs is re-run on another owner's worker and
  mismatches lower reliability and alert admins (`docs/verification.md`).
  *Residual:* a worker can return low-quality text or retain prompts — this is
  disclosed to users; there is no verifiable-compute guarantee.
- **Replayed / forged worker requests** → Ed25519 signatures, ±60 s window,
  single-use nonces.
- **Stale worker after reassignment** → signed leases with fencing tokens.
- **Tampered model files** → coordinator-signed manifests pinned to commit
  URLs plus SHA-256 verification on worker and phone before loading.
- **Account takeover via stolen refresh token** → rotation with reuse
  detection revokes the whole session family.
- **Credit fraud / double settlement** → append-only ledger, idempotency
  keys, holds, settlement capped at the hold, zero-sum tests.
- **Abuse** → per-user, per-key and per-IP rate limits; request size limits;
  `DisallowUnknownFields` on inputs.
- **Admin misuse** → admin role rechecked per request, mandatory reasons,
  append-only audit log, no content access.
- **Misconfiguration** → `make production-check` refuses `sslmode=disable`,
  weak/placeholder secrets, wildcard or non-HTTPS CORS; `make security-check`
  scans for committed secrets, Go vulnerabilities and npm advisories.

## Known gaps

No external penetration test; no HSM/KMS for the signing key; no key rotation
procedure automated; contributor hardware attestation not implemented; worker
sandboxing relies on systemd/Docker hardening, not a VM.
