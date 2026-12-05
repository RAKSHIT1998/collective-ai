# Collective AI

A private AI assistant that runs on your phone, with an optional network of
contributor-run computers for heavier requests — and an OpenAI-compatible API
on top of the same network.

- **apps/mobile** — Expo / React Native app: on-device models (llama.rn),
  shared inference with explicit consent, honest "where did this run" labels,
  resumable streams, and foreground-only phone contribution (charging + Wi-Fi
  by default).
- **apps/web** — Next.js console: developer portal and network admin.
- **backend** — Go coordinator: auth, devices, workers, models, scheduler,
  inference jobs, credits ledger, metering, admin, audit.
- **workers/gpu-worker** — Go worker wrapping llama.cpp; outbound-only,
  Ed25519 identity, signed leases.
- **network/protocol** — shared signing and message types.
- **network/p2p** — libp2p discovery of coordinators (private DHT, signed records).

What actually works today, what is only compiled, and what isn't built yet is
in **[docs/STATUS.md](docs/STATUS.md)**.

## Privacy in one paragraph

On-device chats never leave the phone. Shared requests are encrypted in
transit but **not end-to-end encrypted**: the contributor's machine must read
the prompt to answer it. Shared mode is off by default, needs recorded
consent, can be disabled per conversation, and its content can be erased.
See [docs/security/threat-model.md](docs/security/threat-model.md).

## Quick start

Requirements: Go 1.24+ (the toolchain auto-upgrades to the pinned 1.27.4),
Node 22, Docker, and cmake/g++ to build llama.cpp.

```bash
make setup                                 # .env with random secrets
make infra-up                              # postgres + redis
make dev                                   # coordinator on :8080
```

In another terminal, contribute a worker and run an end-to-end check:

```bash
make worker-llama                          # build llama-server once
eval "$(make -s worker-token EMAIL=you@example.com)"
make worker-run                            # downloads + verifies the model
make e2e
# optional: also test the phone-worker code (llama-server stands in for llama.rn)
make phone-runtime &                       # serves the verified model on :8091
LIVE_LLAMA_URL=http://127.0.0.1:8091 make e2e
```

Mobile: `cp apps/mobile/.env.example apps/mobile/.env`, set the coordinator
URL, then create a development build (`npx expo prebuild` and run with
Android Studio/Xcode, or EAS) — llama.rn doesn't run in Expo Go — and
`make mobile-start`. Web console: `make web-dev` → http://localhost:3000.

`make help` lists every command; see [docs/commands.md](docs/commands.md).

## Documentation

[Architecture](docs/architecture.md) · [API](docs/api/README.md) ·
[OpenAI compatibility](docs/api/openai-compatibility.md) ·
[Worker protocol](docs/protocol.md) · [Database](docs/database.md) ·
[Security](docs/security/threat-model.md) ·
[Mobile background](docs/mobile/background.md) ·
[Operations](docs/operations.md) · [Simulation](docs/simulation.md) · [P2P](docs/p2p.md) · [Status](docs/STATUS.md)
