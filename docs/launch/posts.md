# Launch posts (drafts)

Drafts for announcing the free test deployment. Each says plainly that it
is an early test, so nobody is misled. Post them from your own accounts;
one honest post per community. Read each subreddit's rules on
self-promotion first, and reply to comments yourself.

Links:
- App: https://collective-web-0qhk.onrender.com
- Code: https://github.com/RAKSHIT1998/collective-ai

## Hacker News (Show HN)

Title: Show HN: Collective – a decentralised social network with forward-secret DMs

Text:
Collective is an open-source social network, marketplace and wallet where
every post is signed with a key that stays on your device and carried by
relays anyone can run. Sign up takes a username and password, no email or
phone number: your keys are encrypted with the password in the browser
before a copy goes to the relays.

Some things that might interest HN:
- Direct messages are forward secret: per-device prekeys rotated daily, a
  per-message ephemeral key, private halves deleted a week after expiry.
- Log in on a new device by scanning a QR code; the account travels as an
  encrypted message to a one-time key.
- The relay is Go + Postgres; the web app is Next.js, sharing its protocol
  code with the React Native app.
- It runs entirely on free hosting. The free relay restarts with an empty
  database, so each browser keeps its own signed events and puts them back.

It is an early test: the public relay sleeps when idle and loses photos
and messages when it restarts, and nothing has had a security audit.
Feedback welcome, especially on the protocol.

## Reddit (r/opensource, r/selfhosted, r/privacy: check each one's rules)

Title: I built an open-source, decentralised social network you can self-host (early test)

Body: same as the Hacker News text, plus for r/selfhosted:
"The relay is one Docker image (relay + its own Postgres); see
docs/deploy-free.md for running it on a free host or your own box."

## X / Threads (one post, under 280 characters)

Collective: an open-source social network owned by no one. Posts signed by
a key only you hold, carried by relays anyone can run, forward-secret DMs,
no email or phone number. Early test, free to try:
https://collective-web-0qhk.onrender.com

## Bluesky (300 characters; links aren't clickable in API posts)

Built Collective: an open-source, decentralised social network. Your posts
are signed by a key only you hold, relays anyone can run carry them, DMs
are forward secret, and sign-up needs no email or phone. Early test, try it:
collective-web-0qhk.onrender.com

## LinkedIn

I've been building Collective, an open-source social network, marketplace
and wallet that no company owns. Posts are signed by a key that never
leaves your device and carried by relays anyone can run; direct messages
are end-to-end encrypted and forward secret; signing up needs no email or
phone number.

The test version runs entirely on free hosting, which forced a nice
design: the server can forget everything and people's own devices put
their accounts back. It's early and unaudited, and I'd love feedback.

https://collective-web-0qhk.onrender.com
Code: https://github.com/RAKSHIT1998/collective-ai

## Mastodon

Same text as X, with #opensource #decentralized #privacy.

## Product Hunt

Save this for later, once the relay keeps its data (a free persistent
database, or a second relay). A launch there is one-shot.
