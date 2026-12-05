# Community: decentralised channels and messaging

The Community tab gives members:

- **public channels**, with replies;
- **end-to-end encrypted direct messages**;
- **profiles**;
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

### Removal

- **Deletion by the author:** a signed `delete` event spreads like any
  other. Every relay then wipes the text.
- **Moderator removal and account deletion:** the coordinator issues a
  *purge* signed with the network key. Every relay verifies the purge,
  deletes the content and keeps a record, so the content can't come back
  through sync. Removals are audited.

## What relays can and cannot see

| | Relays see | Relays cannot |
|---|---|---|
| Channel posts | Everything (they are public) | Change them |
| Direct messages | Who messaged whom, when, and the size | Read or change the text |
| Keys | Public keys | Private keys: they stay in the phone's keystore |

## Limitations

- **No forward secrecy.** Keys are long-lived. Anyone who later gets a
  phone's keys can read that phone's past DMs.
- **Keys exist only on one phone.** If the phone is lost, its past DMs are
  lost too. There is no multi-device support or key backup yet.
- **Names aren't unique.** Check the key fingerprint, shown next to every
  name.
- **Text only.** Images and files aren't supported yet. Updates arrive by
  polling every 4–5 s; there is no push.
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

**Not verified:** the Community screen on a real phone. Like the rest of the
app UI, it typechecks and bundles but hasn't run on a device.
