# Status report — 2026-12-06

Legend. **Verified**: exercised end to end against real running components
(real model, real network calls). **Tested**: covered by automated tests that
pass. **Implemented**: code exists and compiles/bundles but was not run on its
target (for example, on a physical phone). **In progress**: partially built.
**Blocked**: cannot proceed without something outside this environment.
**Not started**.

## First target

> A question sent from a phone, processed by a GPU server via the coordinator,
> streamed back to the phone.

**Partially verified.** These were verified:

- The app's own networking code (`apps/mobile/src/core`, run in Node by
  `make e2e`) registered, verified the signed manifest, submitted a shared job,
  dropped the stream mid-answer, resumed, and got output identical to the
  server's.
- The coordinator and an independently running worker processed it with
  llama.cpp and Qwen2.5-0.5B, at about 46 tok/s and 250 ms TTFT.

What is not verified:

- **No physical phone or emulator was available** here, so the React Native
  UI and llama.rn on-device inference have been compiled, but not run on a
  device. Both platforms' Hermes bundles build.
- **No GPU was available**: the worker ran llama.cpp on CPU. The CUDA build
  path (`make worker-llama CUDA=1`, CUDA Docker build args) is untested.

## Product A — mobile app

| Feature | Status | Evidence / notes |
|---|---|---|
| Onboarding (7 steps, recorded consent, shared off by default) | Implemented | Typechecks and bundles; consent API tested |
| Chat: streaming, markdown + code copy, stop, regenerate, edit, copy | Implemented | Streaming client verified live; UI not run on device |
| Conversation history: list, rename, delete, retention | Implemented | Device-only storage |
| Per-conversation privacy (device only / shared allowed) | Tested | Routing unit tests; coordinator refuses jobs for `local_only` conversations (integration test) |
| Routing that never switches silently | Tested | `decideRoute` unit tests |
| Model library: signed manifest + SHA-256, RAM/storage checks | Implemented | Manifest verification tested live from the app client; device download not run |
| Android APK (arm64, debug-signed, sideload) | Implemented | 0.4.0 built 2026-12-06: `./gradlew assembleRelease` (compileSdk 37, NDK 27.1, JDK 17); contains llama.cpp for ARM (`librnllama*`) and the photo picker/re-encoder modules. Not installed on a device: no emulator here |
| Local inference (llama.rn) | Implemented | Typechecks against llama.rn 0.13 types; needs a dev build on a device |
| Shared inference with honest source labels | Verified | Live e2e: `source.execution=shared`, worker kind and region |
| Stream resume after disconnect / app restart | Verified | Live e2e: abort at a delta, resume from seq |
| Background: OS-scheduled checks + local notification | Implemented | Not run on device. iOS limits are stated in-app and in `docs/mobile/background.md` |
| Push notifications (APNs/FCM) | Blocked | Needs Apple/Google credentials |
| Privacy centre incl. server-side content erasure | Tested | Erasure endpoint integration-tested |
| Profile: credits ledger, settings, sign out, delete account | Implemented | APIs tested |
| Contribute: enroll a server with consent, real worker stats, revoke | Implemented | Consent gate and token flow verified via CLI and API; revoke endpoint verified live |
| Phone as a worker: protocol client (register, signed heartbeats, lease verification, streaming, cancel, complete/fail) | Verified | `liveMobileWorker.test.ts` runs the app's worker code against the live coordinator with a server worker also online: the phone tier is chosen, the answer streams to a requester, the phone's owner is credited; revocation stops it. llama-server with the same verified GGUF stands in for llama.rn |
| Phone as a worker: eligibility gate (charging, Wi-Fi, battery, Low Power Mode, foreground) | Tested + verified | Unit tests for the gate; live test closes the gate mid-answer and the job is reassigned to the server worker without an error for the user |
| Phone as a worker: on-device UI + llama.rn runtime | Implemented | Foreground-only "Contribute now" on the Contribute screen; typechecks and bundles; not run on a device |
| Phone GPU acceleration (Metal on iPhone, OpenCL on Adreno 700+) with CPU fallback; Q4_0 "(GPU)" models | Implemented | GPU first, CPU if the GPU fails; accelerator shown in the app and admin console. Q4_0 models hash-checked and run in llama.cpp. GPU execution not run on a device (no phone or emulator). See `docs/mobile/phone-gpu.md` |
| Phones-only network (`SCHEDULER_MOBILE_ONLY`) | Tested + verified | Scheduler unit test; live test with a server online: the job waited for a phone, then a phone served it; no attempts went to the server |
| Subscription / ad-preference UI | Not started (by design) | Payments don't exist. The UI says no plan can be bought and no ads are shown |

## Community (decentralised social network)

| Feature | Status | Evidence / notes |
|---|---|---|
| Signed events (profiles, posts, replies, deletions) with a shared Go/TypeScript vector | Tested | Unit tests on both sides assert the same id and signature |
| End-to-end encrypted direct messages (X25519 + HKDF + XChaCha20-Poly1305) | Tested + verified | Unit tests (tampering detected); live: decrypted across two coordinators; relays hold only ciphertext |
| Relay replication between coordinators over libp2p (gossip + sync) | Tested + verified | Integration test with two relays on separate databases; live with two coordinator processes, separate PostgreSQL databases: identical event sets afterwards |
| Moderation: reports, network-signed removal, author deletion, account deletion purge | Tested | Integration tests; removal spreads between relays and can't come back via sync; audited. Admin console "Community" tab |
| Community screen in the app (channels, replies, DMs, photos, key backup, block, report, delete) | Implemented | Typechecks and bundles; not run on a device |
| Photos in channels and DMs (DM photos end-to-end encrypted), fetched between relays by hash | Verified | Integration tests (upload rules, removal by hash, relay-to-relay fetch and removal); live across two relays with separate databases. Photo picker and re-encoding not run on a phone |
| Passphrase-encrypted key backup and restore | Verified | App unit tests (wrong passphrase refused, same identity restored); live: restored keys read an earlier DM. Restore screen not run on a phone |
| Independent relays (`cmd/relay`: no network key, no accounts, no Redis) federating per hop with chosen peers | Tested + verified | Integration test (coordinator relay + independent relay on libp2p, via HTTP); live: coordinator process + relay process, separate databases |
| Open `/v1/relay` API: proof of work, signed inbox and uploads, per-IP/per-key limits | Tested + verified | Go and TS share PoW and signature vectors; integration test covers refusals (no PoW, unsigned, stale, wrong key, body/hash mismatch) |
| Multi-relay client in the app (publish to all, merge and verify reads) | Tested + verified | Unit tests (mocked relays, one down); live test |
| Home timeline, follows, likes, reposts, replies, hashtags and Explore | Tested + verified | Integration test; live: a follow, a photo post with a hashtag, and a like, repost and reply counted across relays |
| 24-hour stories | Tested + verified | Expired stories refused and pruned; live: a story reached the follower |
| End-to-end encrypted groups (keys in DMs, re-key on removal) | Tested + verified | Unit tests (wrong key, moved message, forged sender, post-removal); live: two-way group chat, relay holds only ciphertext |
| Discover cards and matches (likes sealed in DMs) | Tested + verified | Unit tests; live: a mutual like produced the match on both sides |
| Social screens in the app (Home with stories, Explore, Discover, Groups, profiles with a photo grid, Relays) | Implemented | Typechecks and bundles to Hermes bytecode; not run on a device. Proof-of-work time on a phone not measured (about 0.4 s estimated at 12 bits) |
| Web community (`/community`: onboarding, timeline with stories, Explore, Discover, encrypted messages and groups, profiles, relays, key backup) | Verified (browser) | Same core as the app. Driven in headless Chromium against the live coordinator: key created, profile and post published with proof of work, like counted; Explore, Discover, Groups and Relays rendered with no console errors. Not tried in a real phone browser or Safari |
| Public website (`/`: manifesto, benefits, how it works, devices, limits, live network panel) | Verified (browser) | Live panel reads `/v1/relay/info` and `/v1/network/status`; screenshots in `docs/screenshots/` |
| Username + password accounts with a recovery code (`account` events: keys encrypted on the device with scrypt N=2^16 for the password and HKDF for a 160-bit recovery code; log in, forgot password, change password, new recovery code) | Tested + verified (browser) | Go validation tests (reserved/bad names, cheap scrypt and missing recovery refused); integration test: first come first served per relay, `handle_taken` 409, password change replaces the old event, a late older event can't take over, rename frees the name, federation; app unit tests (wrong password and wrong code refused, recovered identity is the same key, new code invalidates the old one). Driven in headless Chromium against the local relays: sign up, log out, wrong password refused, log in, reset with the recovery code, old password then refused. Not audited. Limits: the encrypted copy is public so weak passwords can be guessed offline; changing a password doesn't protect against someone who already saved the old copy; two relays can accept the same name for different keys before they sync (log-in tries each; a web sign-up retry reuses its key so a half-claimed name is released). An audit found and fixed a bug where receiving the same account event twice erased it on that relay (regression test added) |
| Forward-secret direct messages (v2: per-device prekeys rotated daily, private halves deleted a week after expiry, per-message ephemeral key, message key wrapped for every device of both people; v1 fallback labelled) and Settings → Devices | Tested + verified (browser) | Go: protocol rules for `prekey` events and v2 DMs, relay test for the prekeys endpoint (newest per device, expired and removed devices left out). App tests: every device of both people opens it, other keys don't, the long-term keys alone don't, a message stays closed after its prekey is deleted even with the identity, forged/expired prekeys refused, tampering detected. Headless Chromium on the local relays: a v2 DM stored on the relay, read on both sides with the label, a device added later shows earlier messages as locked and reads new ones, the device list shows both. Web app only; the phone app still uses v1. Not audited |
| Log in with a QR code (one-time key shown as a QR code; a logged-in device scans, compares a short code and sends the account as a v2 DM to that key; the new device checks and deletes it) | Tested + verified (browser) | App tests (only the one-time key opens it, keys not belonging to the sender refused, expiry, bad links). QR encoder matches reportlab's encoder module for module (424 version/level/mask combinations at build time, a sample kept as a fixture). Headless Chromium: codes match on both screens, the key is removed from the address bar, the new browser logs in as the same account, the handover message is deleted from the relay. Scanning with a real phone camera has not been tried here |
| Clean app design (black and white themes with System/Light/Dark choice saved per browser and applied before first paint, line icons, line icons, image-first posts, stories, For you / Following tabs, profile grid, phone tab bar) and the redesigned homepage and log-in screen | Verified (browser) | Screenshots in `docs/screenshots/` at 1440×900 and iPhone 14 Pro size; no console errors |
| Interests and the For you feed (profile `interests`, feed merges follows and up to 8 interest tags) | Verified (browser) | Go and TS validation tests; picked at onboarding and edited on the profile in headless Chromium |
| Market (`listing` events, `/v1/relay/market` with category and text search, photos, encrypted message to the seller, seller removal) | Tested + verified | Integration test (publish, bad category refused, filters, federation to an independent relay, delete removes it); live: listing published and shown in the browser. No payments are held or settled by relays |
| News bots (`cmd/newsbot`: RSS/Atom, dedup, bot-marked profiles, PoW, a username per bot, feed photos and video thumbnails) | Tested + verified (local feeds only) | Integration tests with local feeds and a real relay: a 2400×1600 feed picture is stored as a 1080×720 JPEG under the relay limit, a broken picture still posts the text, a YouTube-style entry posts its link, description and thumbnail, each bot claims its username (account event in the app's format, password and recovery code kept only in its 0600 key file; a Go-made account opens in the app tests), a reserved name is refused, posts and usernames reach every listed relay, a handle change in the config moves the bot to the new name, and picture addresses on the bot's own network are refused. Default set: 18 topic accounts (world, India, tech, AI, science, space, business, crypto, sports, cricket, culture, gaming, health, climate, travel, food, photos, videos), each labelled automated on its profile. Live run: six bots (@worldnews, @technews, @sciencenews, @sportsnews, @photooftheday, @newsvideos) posted 10 `[Test feed]` items with generated, labelled test images to both local relays. Videos are YouTube links that play in a youtube-nocookie embed only when clicked; there is no native video upload. Real feeds (news sites, NASA, Wikimedia Commons, YouTube) are blocked by this environment's network, so no real headlines, photos or videos have been posted and the YouTube channel IDs in the default bots are unchecked |
| Solana wallet (create, encrypted backup, import, balance, send, test airdrop, history) | Tested offline only | Unit tests: base58 vectors, exact lamport maths, transfer bytes decoded field by field, signature verified, refusals, lock/unlock. NOT cross-checked against `@solana/web3.js` and NOT run against a Solana network (devnet blocked here). Mainnet disabled in code. Not audited: don't put real money in it |
| Network globe and live stats on `/` (relay locations from `RELAY_LOCATION`, public activity in 24 h) | Verified (browser) | Rendered with WebGL in headless Chromium against the local coordinator; counts come from `/v1/relay/info`. Only relays the site queries appear on the globe |
| Free public deployment (Render free tier: all-in-one relay image with its own Postgres and the news bots; web app as a static export; nothing paid) | Verified (live) | Web https://collective-web-0qhk.onrender.com, relay https://collective-relay.onrender.com (Singapore). Built and deployed by Render from `main`. Checked from a headless browser on 2026-12-06: homepage reads the live relay, a labelled test account (`livetest_…`) signed up and was stored on the relay, Explore shows real headlines posted by the bots from public feeds. Since 2026-12-07 the relay keeps its data in a free Neon Postgres (`DATABASE_URL` set in Render): verified live by a restart, after which all 19 accounts and all 17 `#news` posts recorded before it were still there, and the bots added 15 new posts with no repeated headline. The first Neon start showed a race (the bots started before the relay finished its migrations over the network and posted nothing); fixed by newsbot waiting for its relay, verified on the next deploy. Limits (see `docs/deploy-free.md`): the relay sleeps after 15 idle minutes and takes about a minute to wake; the Neon project is in AWS US East, so relay requests take about 0.2–0.4 s; Neon's free plan has 0.5 GB. Browsers still keep their own copies (keepsake) for other relays or a lost database. No P2P federation and no coordinator/GPU network in this deployment |
| Sharing: public post links (`/community/post/#id`, readable without an account, signature checked in the browser), a Share button on posts (share sheet or copied link), link previews (Open Graph and X card with a 1200×630 image) and an installable web app (manifest and icons) | Verified (browser) | Headless Chromium on the static export against the live relay: a bot post opened by its link with no account, page title set, Join button shown; an unknown id shows a message, no page errors. The Share button and Add to Home Screen were not tried on a real phone; previews not yet checked in the X or WhatsApp preview tools |
| Growth: public profile links (`/community/u/#username`), Share profile and Invite friends buttons (people who sign up from an invite link follow the inviter), robots.txt and sitemap | Verified (browser) | Headless Chromium on the static export against the live relay: @technews's profile opened with no account (title, posts, Join link carrying `ref=technews`), the sign-up showed "Invited by @technews", and the new labelled test account's follow list on the relay contained @technews; no page errors. Not tried on a real phone |
| On-device AI in the web app: Translate, Summarise and Suggest a reply under each post, run in the browser (Transformers.js, Web Worker); Gemma 3 1B 4-bit with WebGPU, Qwen3 0.6B 8-bit on the CPU without translation; download only after consent (`docs/ai.md`) | Verified (browser, CPU path); partly verified (WebGPU path) | Headless Chromium, static export, live relay, labelled test accounts, real bot posts. CPU path: the dialog named Qwen3, its licence and size, Translate showed as disabled, summary 49–61 s after the click (download and start included), reply suggestion 18–20 s, put into the reply box. WebGPU path on a *software* GPU (SwiftShader): a correct summary after about 9 minutes; translation did not finish within 25 minutes there, so translation is unverified in a browser (it worked through ONNX Runtime for Node: Spanish good, Hindi mostly right). Not measured on a real GPU or phone. Quality is small-model quality: one summary named the wrong newspaper (labelled "can be wrong"). Model comparison in `docs/ai.md` |
| Predict, points only (`predict`/`bet`/`resolve` events; relays refuse late or backdated bets, answers by anyone but the asker, second answers and deletions; odds, monthly balances, daily bonus, payouts, streaks, badges and the leaderboard computed in each browser from signed events) and the Daily Calls bot (`@dailycalls`, labelled bot: three crypto questions a day, answered from CoinGecko's price at 00:00 UTC, void if none). No money anywhere (`docs/predictions.md`) | Tested + verified (browser, local relay) | Go: validation tests, relay test for every refusal and the `/v1/relay/predictions` windows, bot test (one round a day, correct answers from a price 3 minutes after midnight, labelled profile). App tests: replay order doesn't matter, overspends and late bets ignored, payouts, refunds, daily bonus, streaks, monthly reset. Headless Chromium on the static export against a local relay with the bot reading a local stand-in for CoinGecko (made-up test prices): two labelled test accounts called the bot's Bitcoin question (odds moved to 70% yes), one asked her own question, both called it, she answered it after it closed, the payout (100 staked, 300 back) and the leaderboard matched in the other browser; phone layout (iPhone 14) with no sideways scrolling, and a shared question link opened on that question. Live (2026-12-07): the deployed relay applied the migration on Neon and the bot asked the first real round (Bitcoin above $48,100, Ethereum above $1,490, Solana vs Ethereum). Its first attempt got HTTP 429 from CoinGecko; after the retry and the Coinbase fallback were added, the round went out. The log doesn't say which source gave the prices, and the first live answers come after 00:00 UTC on 8 Dec, so they haven't been checked yet. The live site serves the Predict tab, and the live channel list (Spaces) returns 200 again. Limits: an asker can answer dishonestly (public and signed); several keys can farm starting points; on the free plan the bot only runs while the relay is awake |
| Predict shares with a market maker, points only (`trade` events; LMSR pricing in millionths of a point, rounded in the market maker's favour; buy and sell any time before the close with a 2% slippage limit; price chart per question; Portfolio with value now and profit/loss; the bot's questions use it with liquidity 300; older pool questions still score as before). Idea from prediction markets such as Polymarket; no code from them, and none of their real-money deposits, admin price controls or copied markets (`docs/predictions.md`) | Tested + verified (browser, local relay); deployed | Go: trade validation (buy/sell/min formats, liquidity range), relay refuses trades on pool questions, bets on market-maker questions, trades dated more than 2 minutes from its clock, late trades and deleting trades; bot test buys shares in the bot's question. App tests: market-maker maths and buy/sell round trip, replay with slippage limits and sells, answers paying 1 point a share, void refunds net of sales, trades on pool questions ignored. Headless Chromium on the static export against a local relay, bot questions from made-up test prices: two labelled test accounts bought YES and NO on Bitcoin (price 50% → 78% → 56%), the chart stepped with each trade, Ann sold half her YES for 92 points, Portfolio showed both positions with value and profit/loss, Ann asked a market-maker question, Ben bought NO, Ann bought YES (preview 302.00 shares, filled exactly) and answered YES: +202 points, and totals (1,225 for Ann) matched the hand sum. The trade preview first showed a stale price (board up to 15 s old); fixed by refetching on open and disabling Confirm until fresh prices arrive. Phone layout (iPhone 14). Live (2026-12-07): the deployed relay applied migration 0010 on Neon and lists `trade`, and the live site serves the trading screens. Today's live bot questions were asked before the deploy, so they stay pool questions; the first live market-maker round is the bot's 8 Dec round, not checked yet. No trade has been made on the live network. Limits: same as Predict; the market maker's subsidy (at most b·ln 2 a question) adds points to the game |
| Swap on Base from the person's own wallet (EIP-1193), routed by KyberSwap's public aggregator; Collective's 0.1% fee taken in the same transaction and sent to `NEXT_PUBLIC_SWAP_FEE_RECEIVER` (no address: no fee); exact-amount approvals; quotes and built transactions checked (known router, amount, fee, ETH value, minimum) before signing; fees and parties disclosed on the page. Real money, kept apart from points (`docs/swap.md`) | Tested + verified (browser with a stand-in wallet, transactions simulated on Base mainnet) | Unit tests for amounts, fee, encodings and every refusal. Headless Chromium with real KyberSwap quotes and builds; the stand-in wallet recorded transactions instead of sending; simulating them on Base: 0.01 ETH → 14.88 USDC with exactly 0.00001 ETH to the fee address, and 5 USDC → 0.003355 ETH after an exact 5 USDC approval with exactly 0.005 USDC to the fee address. Not done: a real swap with real funds. Live (2026-12-07): the deployed site is built with the owner's fee address (a plain wallet on Base, set as NEXT_PUBLIC_SWAP_FEE_RECEIVER on Render); a real quote and build carrying it, simulated on Base, sent exactly 0.1% (0.00001 ETH of 0.01 ETH) to it. No real swap has been made on the live site yet |
| Crypto tab: Base tokens shown like stocks (price, 24-hour change, volume, market cap on Base, candlestick charts 1D/1W/1M/1Y with hover, watchlist, sort), buy/sell via the embedded Swap, Predict questions about the token (points only), and a portfolio from the person's wallet with average-cost profit/loss for swaps made here (recorded on the device). Data from GeckoTerminal's free API. Five more swap tokens: VIRTUAL, WELL, BRETT, DEGEN, ZORA (`docs/swap.md`) | Tested + verified (browser, real market data; test wallet with made-up balances) | Unit tests on real GeckoTerminal responses (fixtures) and the cost-basis maths. Headless Chromium: real prices for 12 tokens, sorting, watchlist, ETH chart (96 and 42 candles, hover OHLC), the two Ethereum Predict questions, buying VIRTUAL with 10 USDC (exact approval, swap to KyberSwap's router), position and portfolio totals matching the made-up balances at real prices; phone layout. Fixed during testing: the crowd's chance shown ×100, and no retry for a minute when GeckoTerminal is busy (now 10 s, with the last prices shown at once). Limits: profit/loss only covers swaps made on this device; market cap for ETH and cbBTC is only the part on Base; GeckoTerminal allows about 30 requests a minute |
| Crypto payments on Base: pay sellers for Market listings and tip people in USDC or ETH, wallet to wallet, to a Base address they publish in their signed profile; Collective's 0.1% is a separate second transfer shown at checkout (the payee gets the full amount; the payer may decline the fee) (`docs/swap.md`) | Tested + verified (browser with a stand-in wallet; transfers simulated on Base mainnet) | Go tests for profile `wallet_base` and listing `pay_base` validation; unit tests for charges, encoding and fees. Headless Chromium with two labelled test accounts: Solana address refused, Base address published, 12.5 USD listing paid as 12.5 USDC to the seller + 0.0125 USDC fee, receipt message delivered, 0.005 ETH tip + 0.000005 ETH fee, phone layout. Both USDC transfers simulated on Base mainnet to the live fee address: succeeded with the exact amounts. Not done: a payment with real funds |
| Earn: provide liquidity to 11 Aerodrome classic pools on Base (verified tokens only) from your own wallet: deposit both tokens at the pool ratio (exact approvals, 0.5% slippage limit), LP tokens to your wallet, live liquidity/volume/estimated yearly fees, your position with fees ready to collect and comparison with holding, withdraw 25–100%, collect fees. No staking (Aerodrome's classic gauges are no longer alive; rewards ended 22 Oct 2026). Risks shown; Collective takes no fee here (`docs/swap.md`) | Tested + verified (simulated on Base mainnet; browser with a stand-in wallet) | Unit tests for encoding, token order, maths, a real GeckoTerminal response and the deposit record. Live simulation on Base mainnet: deposit 0.1 ETH + 151.4 USDC, a 2,000 USDC trade by another account, collect 0.003886 USDC fees (exact share of 0.3%), withdraw all. Browser: the deposit, 50% withdrawal and fee-collection transactions the page built were replayed in a Base mainnet simulation and succeeded; phone layout. Not done: a deposit with real funds |
| Spaces: open topic rooms on channel posts (start one by posting, merged across relays, nobody owns them) | Verified (browser, local relay) | A labelled test account started `/cricket-test` and posted; another saw it in the list and read the post. Fixed a relay bug found on the way: the channel list returned an internal error once any timeline post existed (it was failing on the live relay too; fixed there since this deploy); regression test added |
| Files and video, calls, push, simultaneous multi-device keys, forward secrecy, phones relaying | Not started | See `docs/community.md` limitations |

## Product B — contributor system

| Feature | Status | Evidence / notes |
|---|---|---|
| Worker registration (Ed25519 proof, single-use token, consent) | Tested + verified | Integration tests; live registrations |
| Signed requests, nonce replay protection, clock skew | Tested | Integration test covers forgery, replay and skew |
| Go worker with llama.cpp (CPU) | Verified | Served all live jobs |
| CUDA / NVIDIA | Implemented | No GPU here; `nvidia-smi` detection plus a CUDA build flag |
| Docker image (non-root, read-only, no caps) | Verified | Built here; a containerised worker served a real job through compose |
| Bare-metal installer (hardened systemd) | Implemented | Dry-run checked; not installed on a host |
| Contributor dashboard with measured stats | Implemented (app) / Verified (web admin) | Web console screenshots in `docs/screenshots/` |

## Product C — network

| Feature | Status | Evidence / notes |
|---|---|---|
| Coordinator modules: auth, devices, workers, models, scheduler, inference, credits, metering, admin, audit | Tested | 21 integration tests and unit tests pass |
| Job lifecycle with leases, fencing, retries, idempotency, expiry, cancel | Tested | Integration tests incl. lease expiry → other worker, stale-worker fencing, retry limit |
| Capability scheduler (filters, scoring, tiers) | Tested | Unit tests plus an integration test for hot-worker exclusion |
| Resumable SSE | Verified | Live |
| Credits: holds, zero-sum settlement, append-only ledger, self-dealing | Tested | Integration tests |
| Peer-to-peer coordinator discovery (libp2p DHT, signed records) | Verified | Live: two coordinators discovered each other; a worker that knew only coordinator A found B over the DHT, failed over when A was killed, and served a request submitted to B. See `docs/p2p.md` |
| App: multi-coordinator directory + failover | Tested | Unit tests with Go-signed records; not run on a device |
| Jobs over libp2p streams; NAT traversal across real networks | Not started / untested | Jobs still use HTTPS; relay and hole punching are enabled but untested |
| Fleet simulation: 8 simulated phones, 2 coordinators, faults injected (`make sim`) | Verified (simulated devices) | 30/30 jobs completed with one coordinator killed mid-run, a phone vanishing, unplugging and flaky Wi-Fi; credits zero-sum; every eligible phone got work (after the trial-period fix). See `docs/simulation.md` |
| Multiple coordinators (shared DB/Redis) | Verified | Killing one coordinator mid-run: clients failed over to the other (harness-side; the app has a single URL) |
| Retry-safe output batches (byte offset) and declines not counted as attempts | Tested | Found by the simulation; integration test |
| Full decentralisation (no single DB, signer or operator) | Not started | Discovery is now peer-to-peer, but there is still one PostgreSQL, one Redis and one signing key. See `docs/p2p.md` |
| Mobile-first tiering with GPU fallback | Verified | Live: with a server and a phone worker online the phone got the job; when the phone dropped out, the server took it over |
| Memory filter for phones (model resident) | Tested | Scheduler unit tests; exercised live by the phone worker |

## Product D — developer platform

| Feature | Status | Evidence / notes |
|---|---|---|
| API keys (hashed, per-key rate limits) | Tested | |
| `/v1/chat/completions` (streaming, strict params) | Verified | `make e2e` streams a real answer |
| Usage reporting | Implemented | Web developer page shows live data |
| Docs | Implemented | `docs/api/` |

## Web console

| Feature | Status | Notes |
|---|---|---|
| Developer portal | Verified | Driven with Playwright against the live coordinator |
| Admin: overview, workers, jobs (no content), models, users, credits, audit | Verified | Overview and workers screenshotted with live data; actions require reasons and are audited |

## Monetization

| Feature | Status | Notes |
|---|---|---|
| Internal credits + metering + pricing per model | Tested | Real accounting, no money |
| Spot-check verification of workers' answers (`VERIFY_SAMPLE_PERCENT`) | Verified | Integration test (honest passes, junk fails, copy wiped, zero-sum); live: 10/10 copies on a separate llama.cpp worker matched exactly. Only temperature-0 jobs; see `docs/verification.md` |
| Earnings view (per device, per day, per model) in the app's Contribute tab and the web console | Verified (web), compiled (app) | Integration test checks totals against the ledger and owner isolation; live against the fleet simulation the web page showed 50 credits over 30 jobs, equal to the ledger (`docs/screenshots/web-earnings.png`). The app card typechecks; not run on a phone |
| Payments, subscriptions, top-ups | Not started | Requires a payment provider account. Spending money and creating paid resources were out of scope by instruction |
| Ads | Not started | Never inside AI responses (policy, also stated in-app) |
| Enterprise, compute marketplace, model hosting, partner/financial dashboards | Not started | Deliberately deferred until payments and accounting work, per the brief |

## Developer experience

| Item | Status | Notes |
|---|---|---|
| Makefile (all requested targets) | Verified | Each target run locally; `infra-*` and `compose-*` run via the same compose file on alternate ports |
| `.env.example` (root, worker, mobile, web) | Implemented | `setup` never overwrites an existing `.env` |
| Docker Compose | Verified | Postgres, Redis, coordinator and worker brought up and used |
| CI (`.github/workflows/ci.yml`) | Implemented | actionlint-clean; pushed, but GitHub refuses to start any job: "your account is locked due to a billing issue". The account owner must fix billing in GitHub settings; the same checks pass locally |
| security-check | Verified | No secrets; govulncheck clean after the Go 1.27.4 + dependency upgrades; npm: 3 moderate advisories in Expo build tooling (minimatch), fixed only by a future Expo release |
| production-check | Tested | Correctly refuses the dev configuration; unit-tested |

## Known issues

- The free relay keeps no data across restarts (see the community table and
  `docs/deploy-free.md`). The web app's console and earnings pages have no
  coordinator to talk to in the free deployment.

- Commit `574e17e` contains a small Redis `dump.rdb` (rate-limit/nonce
  scratch data, no secrets). It is untracked from `763d24f` onward. Nothing
  has been pushed, so history can still be rewritten if wanted.
- The coordinator signing key has no rotation procedure; workers pin it.
- Thermal state on phones is not readable through Expo. Phone workers report
  `unknown`; the gate relies on charging, battery and Low Power Mode instead.
- Phone contribution shares the single llama.rn context with local chat. If
  the user chats locally during a contributed job, that job is handed back
  (retryable) rather than queued behind the chat.
- After the container was reset this session, the local dev database was
  recreated empty; earlier live accounts and jobs no longer exist.
