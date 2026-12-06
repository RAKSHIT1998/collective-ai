# Community: a decentralised social network

The Community tab gives members:

- **a home timeline** of the people they follow, with **likes, reposts and
  replies** and **#hashtags** (the X model);
- **Explore**, with trending hashtags;
- **24-hour stories** and a **profile photo grid** (the Instagram model);
- **end-to-end encrypted group chats** and **direct messages**, with encrypted
  photos (the Telegram model);
- **Discover**: opt-in cards for friends, dating or networking, where a match
  appears only when both people like each other (the Bumble model);
- **public channels**, with replies and photos;
- **an encrypted key backup**, to move to a new phone;
- **deletion, blocking and reporting**.

No server is in charge:

- **Anyone can run a relay.** `cmd/relay` needs only PostgreSQL: no network
  key, no coordinator account, no Redis. Coordinators are relays too.
- **Relays federate with the peers they choose**, over libp2p.
- **Phones publish to several relays** and merge what they read, so if one
  relay is down, loses data or censors, the others still carry it.
- **Identity is a key on the phone**, not an account. On a relay without
  accounts, proof of work and per-key limits replace sign-up as spam control.

## How it works

```
 phone (keys stay here)
   │ signs every event, encrypts DMs and group messages
   │ publishes to every relay it uses, merges what they return
   ▼ HTTPS (/v1/relay; account token or proof of work)
 coordinator A ──┐                          ┌── independent relay X
   own database  │  libp2p gossip + sync,   │     own database, no accounts,
                 ├─ each relay accepts only ┤     no network key
 coordinator B ──┘  the peers it chose      └── independent relay Y
```

### Events

An event is one of these kinds:

- `profile`: name, about, the person's X25519 encryption key, and an
  optional Discover card;
- `post`: a channel post, or a post on the author's own timeline (no
  channel), optionally a reply; text and up to 4 photos;
- `dm`: an encrypted direct message (also carries Discover likes and group
  keys, see below);
- `delete`: removes one of the author's own events (a post, a like, a
  repost, a story);
- `follow`: the author's whole follow list (the newest one counts);
- `reaction`: one emoji on an event (a like);
- `repost`: shares an event, with an optional quote of up to 280 characters;
- `story`: text and/or one photo; relays refuse it, and delete it, 24 hours
  after it was made;
- `gmsg`: an encrypted group message, addressed to a random group id;
- `listing`: something for sale. The channel is a market category
  (electronics, fashion, home, vehicles, books, art, services, digital,
  sports, other); the content is JSON with `title`, `description`, `price`
  (decimal string, `0` = free), `currency` (3–5 capital letters), up to 4
  `images`, optional `area`, `condition` and `pay` (a Solana address).
  Deleting it marks it sold.

- `account`: a username sign-up. The channel is the username (3–24 of
  `a-z 0-9 _`, some names reserved); the content is JSON
  `{v:1, password:{kdf:"scrypt",N,r,p,salt,nonce,ct}, recovery:{kdf:"hkdf-sha256",salt,nonce,ct}}`:
  the author's keys encrypted on their device (XChaCha20-Poly1305, the
  username in the associated data) once under a password-derived key and
  once under a random 160-bit recovery code. Relays refuse scrypt cheaper
  than N=2^15. A relay keeps one live account per username, first come,
  first served (409 `handle_taken`); an author's newer account event
  replaces the older one, and moving to a new name frees the old one.

A profile may also carry `interests` (up to 12 topics, used for the For you
feed), `bot: true` (automated accounts: labelled "Automated" on their profile and in hover text, not in the feed) and `wallet`
(a Solana address people can pay).

Each event has:

- an **id**: the SHA-256 of a length-prefixed encoding of its fields;
- a **signature**: Ed25519 by the author's key over the id.

The Go relays and the app share a test vector, so they agree byte for byte.

### Relays

When an event arrives from a phone:

1. The relay checks who may publish: on a coordinator, a key linked to the
   signed-in account (a one-time binding proof signed by that key); on the
   open `/v1/relay` API of any relay, enough proof of work (see below).
2. It checks the id, the signature and the rules for that kind of event.
3. It stores the event.
4. It publishes the event on the gossip topic `collective/community/v1`.

Relays exchange events in two ways:

- **Gossip:** a relay accepts a gossip message only from a peer it chose (a
  verified coordinator, or one in `RELAY_PEERS`), and it re-verifies every
  event in the message.
- **Sync:** every `COMMUNITY_SYNC_INTERVAL` (30 s by default), each relay pulls
  what it missed from the others over `/collective/community-sync/1.0.0`.
  This covers late joiners and network splits.

### Independent relays and federation

`cmd/relay` is a relay anyone can run:

```
DATABASE_URL=postgres://… RELAY_PEERS=/ip4/203.0.113.7/tcp/4201/p2p/12D3Koo… ./relay serve
```

- It stores events in its own PostgreSQL database and serves the open HTTP
  API under `/v1/relay` (see `docs/api/README.md`) on `HTTP_ADDR` (`:8090`).
- It joins libp2p on `P2P_LISTEN` (`/ip4/0.0.0.0/tcp/4201`) and federates
  with the relays in `RELAY_PEERS`. A coordinator federates with every
  verified coordinator plus its own `RELAY_PEERS`.
- **Trust is per hop.** A relay accepts gossip, sync and photo requests only
  from peers it chose. Federation needs both sides: a coordinator syncs with
  an independent relay once its operator lists that relay in `RELAY_PEERS`.
  Messages pass on hop by hop, so events reach the whole connected network.
  Every event is still checked against its author's signature at every hop.
- **Moderation is per relay.** An independent relay applies network purges
  only if its operator sets `NETWORK_PUBLIC_KEY`. Otherwise it ignores them
  and removes content with `relay remove <event-id|pubkey> [reason]`. That
  removal is local: it isn't signed or sent to peers, and sync doesn't bring
  the content back.

### Proof of work and signed requests

A relay without accounts can't tell people apart, so:

- **Publishing** an event needs proof of work: a nonce `pow` (outside the
  signed id) such that `sha256("collective-pow-v1\n" + id + "\n" + pow)`
  starts with `RELAY_POW_BITS` zero bits (12 by default). A signed-in member
  posting to their own coordinator sends their account token instead.
- **Reading your DM inbox** needs a request signed by your key:
  `X-Collective-Pubkey`, `X-Collective-Ts` and `X-Collective-Sig` over
  `"collective-relay-auth-v1\n" + method + "\n" + path + "\n" + ts`, valid for
  5 minutes. DMs are encrypted anyway; this stops anyone from listing who
  talks to whom just by knowing a public key.
- **Uploading a photo** is `PUT /v1/relay/blobs/<sha256>`: signed the same way
  (the quota, 64 MB, is per key), with proof of work over the hash. The body
  must hash to the address.
- **Rate limits:** per IP and per key, in memory.

Proof of work is a speed bump, not a wall. Measured: a JIT-compiled
JavaScript engine does about 217,000 hashes a second, but with the JIT off,
which is closer to a phone's Hermes interpreter, it does about 9,500. So 12
bits take about 0.4 s on a phone (estimated, not measured on a device) and
almost nothing for a native spammer. The rate limits do most of the work.

### Clients

There are two clients, sharing one protocol core (`apps/mobile/src/core`):
the phone app and the web community at `/community` in `apps/web`. On the
web the key is created with the browser's `crypto.getRandomValues` and kept
in the browser's local storage, never sent to a server; anyone with access to
that browser profile can use it, so the page offers the same
passphrase-encrypted backup file as the app, and a sign-out that removes the
key. Relay endpoints answer cross-origin requests (`/v1/relay/*` only,
`Access-Control-Allow-Origin: *`; requests carry signatures, not cookies), and
the web page's CSP allows `https:` connections so people can add any relay.

The app re-verifies every event it shows. A relay can withhold or delay
events, but it cannot forge or alter them.

- **Several relays.** The app publishes each event to every relay it uses:
  the coordinators, plus any the person adds under Community › Relays. It
  merges the answers, drops duplicates and anything with a bad signature,
  and needs only one relay to accept a post.
- **Counts** (likes, reposts, replies, followers) come from relays that only
  count what reached them, so the app shows the most complete answer.

### Direct messages

A direct message is encrypted on the sender's phone:

- **Key:** derived with X25519, then HKDF-SHA256 (bound to both people's
  keys).
- **Cipher:** XChaCha20-Poly1305, with a random 24-byte nonce.
- **Authenticated data:** the sender, the recipient and the timestamp.

Both people can decrypt the message. Relays store only ciphertext.

### Forward-secret direct messages (v2) and devices

Chat messages from the web app are sent forward secret when the recipient
has a device that publishes message keys (`apps/mobile/src/core/forwardSecrecy.ts`):

- **Prekeys.** Each device (one browser, for now) makes a new X25519
  prekey every day and publishes it as a signed `prekey` event: channel = a
  random 16-hex device id, content `{v:1, x25519, expires}`, valid for two
  days. It deletes the private half 7 days after it expires. Relays serve
  the newest live prekey of each device at `GET /v1/relay/prekeys/{pubkey}`
  (at most 16 devices).
- **Sending.** A random message key encrypts the body (XChaCha20-Poly1305,
  authenticated data: sender, recipient, time). A fresh ephemeral X25519
  key per message wraps the message key for each of the recipient's live
  prekeys and each of the sender's own (HKDF-SHA256 over the shared secret,
  bound to both people, the prekey and the ephemeral key). The DM content
  is `{v:2, eph, nonce, ciphertext, keys:[{d, p, n, w}]}`.
- **What it gives.** Once a device has deleted a prekey, nobody can open the
  messages encrypted to it from the relays, even with the account's
  long-term keys (password, recovery code or key backup). Each device keeps
  the messages it has opened, so its own history stays readable.
- **What it doesn't.** Someone holding an unlocked device reads what it has
  stored and its last week of prekeys. A device added later can't read
  earlier messages (it shows them as locked). If the recipient has no live
  prekey, the message is sent the v1 way (end-to-end encrypted, not forward
  secret); each message is labelled. Discover likes and group keys stay v1
  so that every device of a person can rebuild them. A relay that hides a
  person's prekeys forces the v1 fallback; the label shows it.
- **Devices.** Settings → Devices lists the account's devices. Removing one
  publishes a delete of its prekey, so new messages stop going to it; what
  it already has stays on it.

### Logging in with a QR code

A new browser chooses *Log in with a QR code* (`core/deviceLink.ts`). It
makes a one-time key pair and shows a QR code of
`/community/link#<pubkey>.<x25519>` (the fragment never reaches a server)
with a short code. A logged-in phone scans it with its camera, which opens
the link there; after the person checks the codes match and confirms, the
phone sends the account's keys as a v2 DM to the one-time key only. The new
browser polls that one-time inbox, checks the keys belong to the account
that sent them, asks "Log in as @name?", then deletes the message from the
relays. A link expires after 10 minutes. The QR encoder is our own
(`core/qr.ts`, byte mode, levels L/M, versions 1 to 10), checked module for
module against reportlab's encoder.

### Photos

Photos are stored as **blobs**, filed under the SHA-256 of their bytes.

- The phone re-encodes each photo as a JPEG of at most 1280 px (under the
  512 KB limit). Re-encoding writes only the pixels, so metadata such as the
  location in the original file isn't copied. (Not yet checked on a real
  phone.)
- **Channel photos:** the post's signed text carries `{{image:<sha256>}}`
  (up to 4). Because the hash is inside the signed post, a relay can't swap
  the photo: the app checks that whatever it receives hashes to that value.
- **DM photos:** each photo is encrypted on the phone with its own random
  key (XChaCha20-Poly1305) and uploaded as an opaque blob. The key travels
  only inside the encrypted message, so relays hold ciphertext only.
- **Between relays:** blobs aren't pushed around. A relay that lacks a blob
  asks its verified peers over `/collective/community-blob/1.0.0` the first
  time someone needs it, checks the hash, and keeps a copy.
- **Limits:** 512 KB per photo, 64 MB per account per relay, 30 uploads a
  minute. Only members with a linked community key can upload.

### Follows, likes, reposts and stories

- Following someone publishes your whole follow list again. The relays keep
  the newest one, so your home timeline is the same on any relay that has
  it, and a new phone gets it back with your keys.
- A like is a `reaction` event; unliking is deleting it. Reposts work the
  same way. Both are public, like on X.
- Hashtags are indexed by every relay (`#word`, up to 32 letters, digits or
  `_`). Explore shows the most used tags of the last day.
- Stories are public. Relays refuse a story more than 24 hours old and
  delete expired stories and their photos every few minutes. Anyone could
  have saved a copy before that.

### Encrypted groups

- A group is a random id (`g` + 30 hex digits) and a random 32-byte key.
- The creator sends the key to each member inside an end-to-end encrypted
  DM. Messages are XChaCha20-Poly1305 under the group key, bound to the group
  id, the key's epoch, the sender and the time. Relays carry ciphertext.
- **Removing someone** makes a new key (a new epoch), sent to everyone else.
  The removed person can still read what was sent before.
- The phone stores no extra secrets: groups are rebuilt from the inbox,
  including the invites this phone sent. Restoring a key backup brings them
  back.

### Discover and matches

- A Discover card (intent, bio, interests, area, photo) is part of the
  public, signed profile. It is opt-in, and removed by publishing the
  profile without it. Exact location is never asked for.
- A like is an encrypted DM with `{"like": true}` inside. Only the two people
  can read it. A match is a like in each direction, worked out on each phone.
- Relays see that one key sent another a message, not that it was a like.

### Key backup

A member can back up their keys from the Messages tab:

1. They choose a passphrase of at least 12 characters.
2. The phone derives a key from it with scrypt (N = 2^14, r = 8, p = 1) and
   encrypts both secret keys with XChaCha20-Poly1305.
3. The relay stores the result for their account. It can't decrypt it.

On a new phone, signing in to the same account and opening Community offers
to restore the keys with the passphrase. Old messages are readable again.

Anyone who gets the backup (for example, the relay operator) can try to
guess the passphrase offline, which is why it must be long. A forgotten
passphrase can't be recovered by anyone.

### Removal

- **Deletion by the author:** a signed `delete` event spreads like any
  other. Every relay then wipes the text and deletes the post's photos.
  Deleted photos are remembered by hash, so they can't be uploaded or
  fetched again.
- **Moderator removal and account deletion:** the coordinator issues a
  *purge* signed with the network key. Every relay verifies the purge,
  deletes the content (photos included) and keeps a record, so the content
  can't come back through sync. Removals are audited. Account deletion also
  removes everything the account uploaded to that relay, including DM photo
  ciphertext, and its key backup.

### Accounts, log-in and forgot password

Sign-up makes the keys in the browser or app, then publishes an `account`
event. Log-in fetches `GET /v1/relay/accounts/{username}` from every relay
and opens the result with the password on the device. The password and
the recovery code never leave the device, and no relay or company can
reset them:

- **Forgot password**: the recovery code (shown once at sign-up, 8 groups
  of 4 characters) opens the account and sets a new password. The code
  stays valid until a new one is made in Settings.
- **Lost both**: the account can't be opened by anyone. A key backup file
  (Settings) is a third way back in.
- The encrypted copy is public, so a weak password can be guessed offline;
  the app requires 10+ characters and refuses common ones, and scrypt costs
  64 MiB per guess. Changing a password doesn't help if someone already
  saved the old copy and knows the old password.
- Two relays can each accept a different key for the same username before
  they sync. Log-in tries every candidate; only the right password opens one.

## What relays can and cannot see

| | Relays see | Relays cannot |
|---|---|---|
| Channel posts, timeline posts, stories | Everything (they are public) | Change them |
| Follows, likes, reposts | Everything (they are public) | Change them |
| Discover cards | Everything (they are public) | Change them |
| Direct messages, Discover likes, group invites | Who messaged whom, when, and the size (and, for v2, how many devices) | Read or change them, or tell a like from a message |
| Device prekeys | How many devices an account has and when each was last active | Use them to read messages |
| Group messages | The group id, who posts to it, when, and the size | Read or change them |
| Photos | Channel photos; for DM photos, only the ciphertext and its size | See DM photos or swap any photo |
| Key backup | That one exists, and its size | Open it without the passphrase |
| Keys | Public keys | Private keys: they stay in the phone's keystore |

## Limitations

- **Forward secrecy only for web chats so far.** v2 messages and prekeys are
  in the web app; the phone app still sends and reads v1 messages, which
  have no forward secrecy (anyone who later gets the keys can read them).
  A phone app sharing an identity with a browser can't open v2 messages
  sent to that identity.
- **Devices.** Browsers can be added with a QR code. The phone app keeps
  its own identity per coordinator account and can't be linked this way
  yet; it moves keys with the backup file.
- **Names aren't unique.** Check the key fingerprint, shown next to every
  name.
- **Photos only.** Other files, video, and voice or video calls aren't
  supported. Updates arrive by polling (4–30 s); there is no push.
- **Photos removed by hash.** Deleting a post removes its photos by hash, so
  an identical photo in someone else's post disappears too.
- **DM photo ciphertext on other relays** stays after account deletion until
  removed by an operator; it can't be read without the key in the message.
- **Phones don't relay.** A phone talks to relays over HTTPS; it does not
  carry other people's events. Anyone can run a relay, but someone has to.
- **Federation is opt-in on both sides.** An independent relay reaches the
  coordinators only through a coordinator (or another relay) that lists it
  in `RELAY_PEERS`. The app can still publish to it directly, so its users'
  posts spread wherever the app publishes them.
- **Metadata is visible to relays.** Who follows whom, who likes what, who
  messages whom and when, and who posts in which group are visible to the
  relays that carry them.
- **Proof of work is weak against native spammers.** See above; rate limits
  and per-relay moderation do most of the work.
- **Groups have no forward secrecy and no admin roles.** Only the creator can
  remove members. A removed member keeps everything sent before removal.
- **Counts are per relay.** A relay that missed some likes reports fewer.
- **Removal reaches only rule-following relays.** It reaches every relay that
  follows the protocol; nobody can force a modified relay to forget.
- **Blocking is per phone.** It hides the person's posts and DMs on this phone
  only.

## Configuration

Coordinator: `COMMUNITY_SYNC_INTERVAL` (default `30s`), `RELAY_PEERS`
(independent relays to federate with), `RELAY_POW_BITS` (default 12) and
`RELAY_LOCATION`.

News bot (`cmd/newsbot`): `NEWSBOT_RELAYS` (comma-separated, required),
`NEWSBOT_DIR` (keys and state, default `.newsbot`), `NEWSBOT_BOTS` (JSON
file of bots and feeds), `NEWSBOT_INTERVAL` (default `15m`, at least `1m`),
`NEWSBOT_PER_FEED` (posts per feed per run, default 5), `NEWSBOT_IMAGES=off`
(text-only posts). Picture addresses come from the feeds' content, so the
bot refuses ones on loopback, private or link-local networks unless
`NEWSBOT_IMAGES=local` (for local test feeds). Bots post to every relay
listed. A bot with a `handle` in the JSON claims that username
once; its password and recovery code stay in its key file.
The relay runs on every coordinator. It exchanges events with other relays
when the p2p layer is on (`P2P_LISTEN`).

Independent relay (`cmd/relay`): `DATABASE_URL`, `HTTP_ADDR`, `P2P_LISTEN`,
`P2P_KEY_FILE`, `RELAY_PEERS`, `RELAY_NAME`, `RELAY_POW_BITS`, optional
`NETWORK_PUBLIC_KEY` (to follow network removals), `TRUST_PROXY_HEADERS` and
`COMMUNITY_SYNC_INTERVAL`, and optional `RELAY_LOCATION`
(`lat,lon[,label]`, shown on the website globe; use a city, not an exact
address). Put it behind a TLS proxy: the app only adds
`https://` relays (or local addresses for testing).

## Verification (2026-12-05)

**Unit tests:**

- Go (`network/community`): the shared signing vector, tampering, the
  rules for each kind of event, binding proofs, purges.
- App (`__tests__/community.test.ts`): the same vector. A DM is readable by
  the sender and recipient only, and a relay altering the ciphertext,
  timestamp or recipient is detected.

**Integration tests** (`backend/tests/community_test.go`):

- The API: key binding, impersonation refused, tampering refused, DM
  visibility, author-only deletion, reports, network-signed removal (which
  stays removed), and account deletion removing everything.
- Two relays with separate databases on libp2p: a late joiner catches up by
  sync, new posts arrive by gossip, a removal spreads, and a forged event is
  refused.

**Live** (`__tests__/liveCommunity.test.ts`): two coordinator processes, each
with its own PostgreSQL database and Redis, linked only by libp2p, with the
app's community code. All of these worked:

- a post on A appeared on B, and a reply on B appeared threaded on A;
- Bo on B found Ada's profile;
- encrypted DMs went both ways and were decrypted;
- the relays held only ciphertext;
- a deletion on A reached B.

Afterwards both databases held identical event sets.

**Found and fixed along the way:** deleting an account always failed with a
500. The audit-log insert used one SQL parameter as both a uuid and text.

**Live, photos and backup (2026-12-06):** on the same two-relay setup, a
200 KB photo posted on A was fetched by B from A and matched byte for byte;
a DM photo sent from B was decrypted on A while both relays held only
ciphertext; Ada backed up her keys, a wrong passphrase was refused, and a
"new phone" restored the same key and read her earlier DM. Each relay's
database showed the other's upload as "fetched from peer".

**Not verified:** the Community screen on a real phone, including the photo
picker and re-encoding. Like the rest of the
app UI, it typechecks and bundles but hasn't run on a device.

## Verification: social network and independent relays (2026-12-06)

**Unit tests:**

- Go (`network/community`): the rules for every new kind; proof of work and
  request signatures against pinned vectors.
- App (`__tests__/social.test.ts`): the same proof-of-work and signature
  vectors, so the app and the relays agree. Also: event builders, hashtag
  parsing, Discover cards, likes and group invites sealed so only the two
  people can open them, group encryption (wrong key, moved message, forged
  sender and post-removal reading all refused), and the relay pool
  (publishing to every relay, mining only for relays that need it, merging
  reads while dropping forgeries and duplicates).

**Integration test** (`backend/tests/relay_test.go`): a coordinator relay and
an independent relay (no network key, its own database) on libp2p, driven
through the HTTP API. All of these passed:

- publishing without proof of work is refused and with it accepted;
- posts travel both ways;
- follows, unfollows, the home feed and hashtags work;
- likes, reposts, replies and unlikes are counted, and deleting someone
  else's post is refused;
- live stories are listed and expired ones refused;
- group ciphertext is served with a working cursor;
- Discover filters by intent;
- the inbox is refused unsigned, with a stale signature, or to another key;
- uploads without proof of work, or whose body doesn't match the hash, are
  refused, and the coordinator fetches the relay's photo;
- a network purge is ignored by the independent relay, while its own local
  removal holds against sync and republishing.

**Live** (`__tests__/liveSocial.test.ts`): a coordinator process and a
`cmd/relay` process, each with its own database, federating over libp2p. The
app's social client ran with Ada (a coordinator account, publishing to both)
and Bo (no account anywhere, only the independent relay, proof of work at 14
bits). All of these worked:

- Bo followed Ada;
- Ada's photo post with a hashtag reached Bo's home timeline, the photo
  matched byte for byte, and the hashtag search found it;
- Bo's like, repost and reply were counted on Ada's side, and the follower
  count showed Bo;
- Ada's story reached Bo;
- both set Discover cards, liked each other, and the match showed on both
  phones;
- Ada made an encrypted group; Bo got the key from his inbox, read Ada's
  message and replied, Ada read the reply, and the relay held only
  ciphertext.

**Not verified:** the new screens (Home, Explore, Discover, Groups, profiles,
stories, Relays) on a real phone, and proof-of-work time on a phone. They
typecheck and bundle to Hermes bytecode but haven't run on a device.

