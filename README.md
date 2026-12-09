# Collective AI

A private AI assistant that runs on your phone, backed by an optional network
of computers (and phones) that people choose to contribute, with an
OpenAI-compatible API on top of the same network.

> **Status: early development, not production-ready.** Payments don't exist,
> nothing has been published to an app store, and the app hasn't yet been run
> on a physical phone. What works, what is only compiled and what isn't built
> is listed honestly in **[docs/STATUS.md](docs/STATUS.md)**.

**Try it:** https://collective-web-0qhk.onrender.com (free test deployment: the relay sleeps when idle and loses data on restart; see [docs/deploy-free.md](docs/deploy-free.md)).

**On-device AI:** translate, summarise and suggest replies under any post, with a small open model that runs in your browser. Posts are never sent to an AI server. See [docs/ai.md](docs/ai.md).

**Predict and Spaces:** buy and sell YES/NO shares in questions with points, priced by an automated market maker, with a price chart per question and a portfolio (a monthly game score: no money, nothing to buy or cash out), climb a leaderboard every browser computes from signed events, and join open topic rooms nobody owns. A labelled bot asks daily crypto questions and answers them from public prices. See [docs/predictions.md](docs/predictions.md).

**Crypto and Swap:** follow Base tokens like stocks (prices, candlestick charts, watchlist, portfolio with profit/loss) and swap them from your own wallet, routed by KyberSwap, with Collective's 0.1% fee shown up front. Collective never holds funds. **Earn** trading fees by providing liquidity to Aerodrome pools from your own wallet. Sellers can take payment, and anyone can be tipped, in USDC or ETH on Base, wallet to wallet. See [docs/swap.md](docs/swap.md).

## How it works

```
 ┌──────────────┐  HTTPS (signed manifests,     ┌────────────────────┐
 │  Mobile app  │  resumable SSE streams)       │    Coordinator     │
 │  on-device   │ ────────────────────────────▶ │  auth · scheduler  │
 │  llama.rn    │                               │  jobs · credits    │
 └──────────────┘                               │  PostgreSQL+Redis  │
        ▲  phones can also work for the network └─────────┬──────────┘
        │  (opt-in, foreground, charging, Wi-Fi)          │ signed leases
        │                                                 ▼ (workers dial out)
 ┌──────┴───────┐   libp2p private DHT:          ┌────────────────────┐
 │ Other        │◀─ coordinators find each   ──▶ │   GPU/CPU worker   │
 │ coordinators │   other; workers fail over     │  llama.cpp, Ed25519│
 └──────────────┘                                └────────────────────┘
```

1. **On-device first.** Chats marked "device only" run locally with llama.rn
   and never leave the phone.
2. **Shared when you allow it.** Heavier requests can go to the network. The
   coordinator picks a worker (phones first when enabled, then servers), signs
   a lease, and streams the answer back. Every answer says where it ran.
3. **Contributors earn credits.** Workers prove their identity with Ed25519
   signatures on every request; the credits ledger is zero-sum and audited.
   Contributors see their earnings per device, day and model, and a sample
   of answers is spot-checked on another owner's worker.
4. **Phone GPUs.** Phones run models on their GPU where they can (Metal on
   iPhone, OpenCL on Adreno 700+ with the Q4_0 "(GPU)" models), falling back
   to the CPU. `SCHEDULER_MOBILE_ONLY=true` runs the network on phones alone.
5. **Community.** A decentralised social network:
   - a timeline with follows, likes, reposts and hashtags;
   - 24-hour stories and profile photo grids;
   - end-to-end encrypted DMs and group chats;
   - opt-in Discover with mutual matches;
   - channels.

   Everything is signed on the phone. Anyone can run a relay (`cmd/relay`,
   no account or network key). Relays federate over libp2p, and the app
   publishes to several of them. See [docs/community.md](docs/community.md).
6. **Peer-to-peer discovery.** Coordinators publish signed records on a
   private libp2p DHT, so workers and apps aren't tied to one fixed URL and
   survive the loss of a coordinator.

## Privacy, plainly

- On-device chats never leave the phone.
- Shared requests are encrypted in transit but **not end-to-end encrypted**:
  the contributor's machine has to read the prompt to answer it. A small
  sample of temperature-0 requests is also re-run on a second contributor's
  machine to check the work ([verification](docs/verification.md)).
- Shared mode is off by default, needs recorded consent, can be turned off per
  conversation, and its stored content can be erased.
- Phone contribution is off by default and only runs while the app is open,
  charging, on Wi-Fi and above a battery floor. There is no hidden background
  computation.

Details: [threat model](docs/security/threat-model.md).

## Repository layout

| Path | What it is |
|---|---|
| `apps/mobile` | Expo / React Native app: on-device models, shared chat, model library, privacy centre, contribution |
| `apps/web` | Next.js: public website, web community app, developer portal (API keys, usage) and network admin |
| `backend` | Go coordinator: auth, devices, workers, models, scheduler, inference jobs, credits, metering, admin, audit |
| `workers/gpu-worker` | Go worker wrapping llama.cpp's `llama-server`; outbound-only, Ed25519 identity |
| `network/protocol` | Shared message types and signing rules |
| `network/p2p` | libp2p coordinator discovery (private DHT, signed records) |
| `infrastructure` | Dockerfiles and Docker Compose |
| `scripts` | Setup, end-to-end test, simulation, security checks |
| `docs` | Architecture, API, protocol, security, operations, status |

## Quick start

Requirements: Go 1.26+ (the pinned toolchain 1.27.4 downloads automatically),
Node 22, Docker, and cmake and a C++ compiler to build llama.cpp.

```bash
make setup        # creates .env with random secrets (never overwrites an existing one)
make infra-up     # PostgreSQL + Redis in Docker
make dev          # coordinator on http://localhost:8080
```

In a second terminal, run a worker and check the whole path end to end:

```bash
make worker-llama                                 # build llama-server once
eval "$(make -s worker-token EMAIL=you@example.com)"
make worker-run                                   # downloads and verifies the model
make e2e                                          # live test through coordinator and worker
```

Use the API like OpenAI's (create a key in the web console first):

```bash
curl http://localhost:8080/v1/chat/completions \
  -H "Authorization: Bearer $COLLECTIVE_API_KEY" -H "Content-Type: application/json" \
  -d '{"model":"qwen2.5-0.5b-instruct-q4_k_m","messages":[{"role":"user","content":"Hello"}]}'
```

### Website and web community

```bash
make web-dev      # http://localhost:3000
```

`/` is the public site: what Collective is, the manifesto, the benefits for
people and for the network, and a panel that reads the live network from the
relay API. `/community` is the social network in the browser, built on the
same protocol code as the phone app (`apps/mobile/src/core`): the key is made
and kept in the browser, and every post is signature-checked there.
The developer and admin console moved to `/console`.

| Website: live globe of relays | Log in |
|---|---|
| ![Landing page](docs/screenshots/web-landing.png) | ![Log in](docs/screenshots/web-login.png) |

| Home feed | Profile |
|---|---|
| ![Home](docs/screenshots/web-community-home.png) | ![Profile](docs/screenshots/web-profile.png) |

| Market | Wallet (Solana devnet) |
|---|---|
| ![Market](docs/screenshots/web-market.png) | ![Wallet](docs/screenshots/web-wallet.png) |

| On a phone browser | Market on a phone |
|---|---|
| ![Mobile community](docs/screenshots/mobile-community.png) | ![Mobile market](docs/screenshots/mobile-market.png) |

The globe shows relays that publish a location (`RELAY_LOCATION`), never
people. The stats count public events in the last 24 hours.

**Accounts.** Sign up with a username and password, no email or phone.
Your keys are encrypted with your password on your device and stored on the
relays, so you can log in anywhere; nobody can read them or reset the
password. Sign-up shows a one-time **recovery code**: it is how "forgot
password" works. Lose both and the account is gone. See
[docs/community.md](docs/community.md#accounts-log-in-and-forgot-password).

**Market.** Anyone can list something for sale (signed `listing` event,
up to 4 photos). Buyers message the seller end-to-end encrypted. Relays hold
no money and settle no disputes.

**Private messages that stay private.** Chats are end-to-end encrypted and
forward secret: each device deletes its message keys after about a week, so
messages can't be opened later from the relays even by someone who steals
your password, recovery code or key backup. Add a browser by scanning a QR
code from a logged-in phone, no password typed; see and remove devices in
Settings.

**Wallet.** A non-custodial Solana wallet in the browser, separate from
your community key, encrypted at rest with your passphrase (scrypt +
XChaCha20-Poly1305). It runs on devnet/testnet only; mainnet is switched off
in code until it has been checked against the official library and audited.

**News bots.** `cmd/newsbot` reads RSS/Atom feeds and posts each new
headline once, with its link, source and picture, from accounts marked as
bots. Eight bots come built in (@worldnews, @technews, @sciencenews,
@businessnews, @sportsnews, @culturenews, @photooftheday, @newsvideos); each
claims its username on first run. Pictures are shrunk to 1080 px JPEGs and
stored on the relays; videos are YouTube links that play only when tapped:

```bash
NEWSBOT_RELAYS=http://localhost:8080 go run ./backend/cmd/newsbot run
```

Each bot's key, account password and recovery code are kept in
`NEWSBOT_DIR` (mode 0600). `NEWSBOT_BOTS` points at a JSON file to choose
your own bots and feeds; `NEWSBOT_IMAGES=off` posts text only. The machine
running it must reach the feed hosts, e.g. feeds.bbci.co.uk,
www.theguardian.com, www.nasa.gov, commons.wikimedia.org,
upload.wikimedia.org, www.youtube.com and i.ytimg.com.

### Web console

| Developer portal | Admin overview |
|---|---|
| ![Developer portal](docs/screenshots/web-developer.png) | ![Admin overview](docs/screenshots/web-admin-overview.png) |

Contributors see what each device earned on the **Earnings** page (here, the
fleet simulation's phones):

![Earnings](docs/screenshots/web-earnings.png)

### Mobile app

llama.rn needs a development build; it doesn't run in Expo Go.

```bash
cp apps/mobile/.env.example apps/mobile/.env   # set EXPO_PUBLIC_COORDINATOR_URL
make mobile-start                               # Metro for a dev build
```

To build an installable Android APK (arm64), with the Android SDK, NDK 27.1
and JDK 17 installed:

```bash
cd apps/mobile && npx expo prebuild --platform android
cd android && ./gradlew assembleRelease -PreactNativeArchitectures=arm64-v8a
```

The APK is debug-signed, for sideloading and testing only. Release builds
block plain HTTP, so point the app at an HTTPS coordinator.

### Peer-to-peer (optional)

Set these on each coordinator (see [docs/p2p.md](docs/p2p.md)):

```
PUBLIC_URL=https://coord-a.example.com
P2P_LISTEN=/ip4/0.0.0.0/tcp/4001,/ip4/0.0.0.0/udp/4001/quic-v1
P2P_BOOTSTRAP=/dns4/coord-b.example.com/tcp/4001/p2p/12D3KooW...
```

and `COLLECTIVE_BOOTSTRAP_PEERS` on workers.

## Testing

| Command | What it runs |
|---|---|
| `make lint` | gofmt, go vet, TypeScript checks |
| `make test` | Go and Jest unit tests |
| `make integration-test` | Coordinator tests against PostgreSQL (wipes `TEST_DATABASE_URL`) |
| `make e2e` | Live test against a running coordinator and worker |
| `make sim` | Fleet simulation: 8 simulated phones, 2 coordinators, one killed mid-run |
| `make security-check` | Secret scan, Go vulnerability scan, npm audit |

`make help` lists every command; see also [docs/commands.md](docs/commands.md).

## Known limitations

- Not fully decentralised yet: one PostgreSQL, one Redis and one network
  signing key. Jobs still travel over HTTPS; NAT traversal is untested.
- Never run on a physical phone or emulator, and never on a GPU (CPU only).
- Payments, push notifications and background contribution aren't built.

## Documentation

[Architecture](docs/architecture.md) · [API](docs/api/README.md) ·
[OpenAI compatibility](docs/api/openai-compatibility.md) ·
[Worker protocol](docs/protocol.md) · [Database](docs/database.md) ·
[Security](docs/security/threat-model.md) ·
[Mobile background](docs/mobile/background.md) · [Phone GPUs](docs/mobile/phone-gpu.md) ·
[Operations](docs/operations.md) · [Simulation](docs/simulation.md) ·
[P2P](docs/p2p.md) · [Community](docs/community.md) · [Free hosting](docs/deploy-free.md) · [Verification](docs/verification.md) · [Decisions](docs/adr) · [Status](docs/STATUS.md)

## Security

Please report vulnerabilities privately to the maintainer rather than in a
public issue. Never commit `.env` files or keys; `make security-check` scans
for them.

## License

[MIT](LICENSE). Model weights downloaded at runtime keep their own licenses
(for example, Qwen2.5 is Apache-2.0).
