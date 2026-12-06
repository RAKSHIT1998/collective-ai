# Community: decentralised channels and messaging

The Community tab gives members:

- **public channels**, with replies and photos;
- **end-to-end encrypted direct messages**, with encrypted photos;
- **profiles**;
- **an encrypted key backup**, to move to a new phone;
- **deletion, blocking and reporting**.

Coordinators act as relays. Each keeps its own copy and exchanges events with
the others over libp2p, so the community doesn't depend on any one server.

## How it works

```
 phone (keys stay here)                       other coordinators
   │ signs posts, encrypts DMs                     ▲      ▲
   ▼ HTTPS                                         │gossip│ sync
 coordinator A ── relay ── libp2p (verified peers only) ── coordinator B
   own database                                          own database
```

### Events

An event is one of four kinds:

- `profile`: name, about, and the person's X25519 encryption key;
- `post`: a channel post, optionally a reply;
- `dm`: an encrypted direct message;
- `delete`: removes one of the author's own events.

Each event has:

- an **id**: the SHA-256 of a length-prefixed encoding of its fields;
- a **signature**: Ed25519 by the author's key over the id.

The Go relays and the app share a test vector, so they agree byte for byte.

### Relays

When an event arrives from a user:

1. The coordinator checks that the event's key is linked to the signed-in
   account (a one-time binding proof signed by that key).
2. It checks the id, the signature and the rules for that kind of event.
3. It stores the event.
4. It publishes the event on the gossip topic `collective/community/v1`.

Relays exchange events in two ways:

- **Gossip:** a relay accepts a gossip message only from a peer that serves
  a coordinator record signed by the network key, and it re-verifies every
  event in the message.
- **Sync:** every `COMMUNITY_SYNC_INTERVAL` (30 s by default), each relay pulls
  what it missed from the others over `/collective/community-sync/1.0.0`.
  This covers late joiners and network splits.

### Clients

The app re-verifies every event it shows. A relay can withhold or delay
events, but it cannot forge or alter them.

### Direct messages

A direct message is encrypted on the sender's phone:

- **Key:** derived with X25519, then HKDF-SHA256 (bound to both people's
  keys).
- **Cipher:** XChaCha20-Poly1305, with a random 24-byte nonce.
- **Authenticated data:** the sender, the recipient and the timestamp.

Both people can decrypt the message. Relays store only ciphertext.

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

## What relays can and cannot see

| | Relays see | Relays cannot |
|---|---|---|
| Channel posts | Everything (they are public) | Change them |
| Direct messages | Who messaged whom, when, and the size | Read or change the text |
| Photos | Channel photos; for DM photos, only the ciphertext and its size | See DM photos or swap any photo |
| Key backup | That one exists, and its size | Open it without the passphrase |
| Keys | Public keys | Private keys: they stay in the phone's keystore |

## Limitations

- **No forward secrecy.** Keys are long-lived. Anyone who later gets a
  phone's keys can read that phone's past DMs.
- **One phone at a time.** Keys can be moved to a new phone with the
  backup, but two phones can't use the same identity at once in a managed
  way. Without a backup, a lost phone means lost DMs.
- **Names aren't unique.** Check the key fingerprint, shown next to every
  name.
- **Photos only.** Other files and video aren't supported. Updates arrive by
  polling every 4–5 s; there is no push.
- **Photos removed by hash.** Deleting a post removes its photos by hash, so
  an identical photo in someone else's post disappears too.
- **DM photo ciphertext on other relays** stays after account deletion until
  removed by an operator; it can't be read without the key in the message.
- **Relays are coordinators.** Relaying is peer to peer between them, but
  phones relay nothing themselves. Running a relay means running a
  coordinator with the network signing key, which only the operator holds.
  That is the same limit described in `docs/p2p.md`.
- **Removal reaches only rule-following relays.** It reaches every relay that
  follows the protocol; nobody can force a modified relay to forget.
- **Blocking is per phone.** It hides the person's posts and DMs on this phone
  only.

## Configuration

`COMMUNITY_SYNC_INTERVAL` (default `30s`). The relay runs on every
coordinator. It exchanges events with other coordinators when the p2p layer
is on (`P2P_LISTEN`).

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
