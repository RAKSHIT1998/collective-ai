# Running Collective on free hosting

This is how the public test network runs at no cost. It uses only Render's
free tier: no card, no paid plan, no paid add-on. The same files work on
any host that builds a Dockerfile and serves static files.

## Live now

- Web app: https://collective-web-0qhk.onrender.com
- Relay: https://collective-relay.onrender.com (Singapore)

Both are on Render's free plan and deploy from `main` on every push.

## What runs where

| Piece | Where | Built from |
|---|---|---|
| Relay + its Postgres + the news bots | one Render **free web service** (Docker) | `infrastructure/docker/relay-hosted.Dockerfile` |
| Web app | one Render **free static site** (CDN) | `apps/web`, exported as plain files |

The relay image runs three processes in one container
(`infrastructure/docker/relay-hosted.sh`):

1. Postgres 17, on a local Unix socket only (no network port).
2. The relay, on `$PORT` (Render sets it).
3. The news bots (`newsbot run`), which post headlines, photos and videos
   from public feeds to the relay. They are labelled as bots on their
   profiles. Set `NEWSBOT_ENABLED=false` to turn them off.

Postgres runs inside the container because the free plan allows one free
Postgres database per workspace, and free Postgres databases are deleted
after 30 days.

## Limits of the free tier, plainly

- **The relay's data does not last.** The free web service has no disk that
  survives a restart. Render stops it after 15 minutes without traffic and
  starts it again on the next request, with an empty database. Each restart
  loses everything on that relay.
- **People's own copies bring it back.** Every event is signed by its
  author, so any copy is as good as the original. Each browser keeps its
  person's account, profile, follow list, live message keys and newest 50
  posts and listings (`apps/mobile/src/core/keepsake.ts`). When the app
  opens (and every hour), it asks the relays which of those they have and
  republishes the missing ones, at most 20 a run. Verified: a test account
  signed up, the relay was wiped, the page was reloaded, and the account
  was back on the relay.
- **What doesn't come back:** photos (bytes aren't kept in browsers),
  messages, likes, reposts and stories. Posts come back only when their
  author opens the app again. Messages stay on the devices that already
  opened them.
- **The bots keep their identity.** `NEWSBOT_SEED` (set in Render only)
  derives the same bot keys every start, so the bots' accounts and handles
  come back after each restart and they post fresh headlines.
- **Cold starts.** The first request after a sleep takes about a minute
  while the container starts.
- **Shared free hours.** A workspace gets 750 free instance hours a month
  across all its free web services. Nothing pings the relay to keep it
  awake, so it only uses hours while people use it.
- **No peer-to-peer federation.** Render's free web services accept only
  HTTP on one port, so the relay's libp2p mesh listens on localhost only.
  People can still add more relays in Settings; the apps publish to all.
- **No GPU network.** The coordinator (jobs, workers, earnings, console) is
  not part of this deployment. The web app's console and earnings pages
  show it as unreachable.

## Keeping the data: a free Neon database

**In use since 2026-12-07.** The live relay keeps its data in Neon project
"Collective" (`long-cloud-17703431`, branch `production`). That project is
in AWS US East (Ohio), so each query from the Singapore relay crosses the
Pacific: relay requests take about 0.2–0.4 s instead of a few
milliseconds. A Neon project in AWS Asia Pacific (Singapore) would remove
most of that.

Verified 2026-12-07: after a restart of the relay, all 19 accounts and the
17 `#news` posts recorded before it were still there, and the news bots
added new posts without repeating a headline.

Set `DATABASE_URL` on the relay service to an outside Postgres and the
relay uses it instead of the container's own: accounts, posts, photos and
messages then survive restarts. Neon's free plan needs no card:

1. Sign up at neon.tech and create a project (region: AWS Asia Pacific
   (Singapore), next to the relay).
2. Dashboard → Connect → copy the connection string
   (`postgresql://…neon.tech/neondb?sslmode=require&channel_binding=require`).
3. Render → collective-relay → Environment → add `DATABASE_URL` with that
   value → Save. Render redeploys; the relay creates its tables itself.

The string holds the database password: paste it only into Render, never
into a chat, issue or commit. The free plan has 0.5 GB of storage; photos
are the largest part. The news bots check their recent posts on the relay
before posting, so a restart doesn't repeat headlines. Verified locally:
the image on an outside database kept its 18 bot accounts and 36 events
across a restart, with no duplicates.

## Set it up yourself

1. Fork or push this repository to GitHub.
2. Render → New → Web Service → the repository. Runtime **Docker**,
   Dockerfile path `./infrastructure/docker/relay-hosted.Dockerfile`,
   instance type **Free**. Environment variables:
   - `NEWSBOT_SEED`: 32 or more random bytes, base64
     (`head -c 32 /dev/urandom | base64`). Secret: keep it in Render only.
   - `RELAY_NAME`: shown on the relay's info page. `RELAY_LOCATION`
     (optional) is `lat,lon,label`, for example `1.29,103.85,Singapore`.
3. Render → New → Static Site → the same repository.
   - Build command:
     `cd apps/web && npm ci && STATIC_EXPORT=1 npm run build`
   - Publish directory: `apps/web/out`
   - Environment variable `NEXT_PUBLIC_COORDINATOR_URL`: the relay's URL
     from step 2 (the web app's default relay).
   - Environment variable `NEXT_PUBLIC_SITE_URL`: the static site's own URL,
     so link previews (Open Graph and X cards) point at the right image.

`STATIC_EXPORT=1` makes `next build` write plain files. The Content
Security Policy, which a server sends as a header, goes into a `<meta>` tag
instead (`apps/web/lib/csp.ts`); `frame-ancestors` can't be set that way.

## Test it locally

```bash
docker build -f infrastructure/docker/relay-hosted.Dockerfile -t collective/relay-hosted .
```

```bash
docker run --rm -p 10000:10000 -e NEWSBOT_SEED="$(head -c 32 /dev/urandom | base64)" collective/relay-hosted
```

```bash
cd apps/web && STATIC_EXPORT=1 NEXT_PUBLIC_COORDINATOR_URL=http://localhost:10000 npm run build && npx serve out
```
