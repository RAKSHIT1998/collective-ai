// Log in on a new device by scanning a QR code, with no password typed.
//
// 1. The new device makes a one-time key pair and shows it as a QR code (a
//    link whose #fragment holds the public keys; the fragment never reaches
//    a server) with a short code under it.
// 2. A device that is logged in opens the link (scanning it with the phone
//    camera), checks that the short code matches, and confirms.
// 3. It sends the account's keys to the one-time key as an encrypted DM
//    (DM v2 to a single one-time prekey, so only that key opens it).
// 4. The new device, which polls its one-time inbox, opens it, checks the
//    keys belong to the account that sent them, deletes the message from
//    the relays and forgets the one-time key.
//
// Anyone who gets the link before the person confirms learns nothing: the
// link holds only public keys. The confirm step shows the code from the new
// device's screen, so a link sent by someone else can be spotted.
import { CommunityEvent, CommunityIdentity, RandomBytes, deleteEvent, fingerprint, identityFromSecrets, newIdentity } from './community';
import { DeviceState, openDmV2, sealDmV2 } from './forwardSecrecy';

export interface LinkOffer { pubkey: string; x25519: string }

/** How long a new device waits for the link (seconds). */
export const LINK_TTL = 10 * 60;
const LINK_DEVICE = '0000000000000001';
const B64 = /^[A-Za-z0-9_-]{43}$/;

/** A new device's one-time key for linking. Kept in memory only. */
export const newLinkKey = (random: RandomBytes): CommunityIdentity => newIdentity(random);

/** The link the QR code holds: base + '#' + pubkey '.' x25519. */
export const linkUrl = (base: string, k: CommunityIdentity) => `${base}#${k.pubkey}.${k.x25519Pub}`;

/** Reads a link's fragment ("#pub.x25519" or "pub.x25519"). */
export function parseLink(fragment: string): LinkOffer | null {
  const [pubkey, x25519, extra] = fragment.replace(/^#/, '').split('.');
  return extra === undefined && B64.test(pubkey ?? '') && B64.test(x25519 ?? '') ? { pubkey, x25519 } : null;
}

/** The code both screens show, to check the right device is being linked. */
export const linkCode = (offer: LinkOffer) => fingerprint(offer.pubkey);

/** The message that hands the account to the new device. */
export function linkMessage(id: CommunityIdentity, offer: LinkOffer, handle: string | null, nowSec: number, random: RandomBytes): CommunityEvent {
  if (offer.pubkey === id.pubkey) throw new Error('That is this same key.');
  const target = { device: LINK_DEVICE, x25519: offer.x25519, event: '', created: nowSec };
  return sealDmV2(id, offer.pubkey, [target], [], { text: '', images: [], link: { seed: id.seed, x25519Priv: id.x25519Priv, ...(handle ? { handle } : {}) } }, nowSec, random);
}

/**
 * Looks through the one-time inbox for the account. Returns it with the
 * message to delete, or null if it hasn't arrived. Keys that don't belong to
 * the account that sent them are ignored.
 */
export function receiveLink(k: CommunityIdentity, inbox: CommunityEvent[], nowSec: number): { identity: CommunityIdentity; handle: string | null; message: CommunityEvent } | null {
  const st: DeviceState = { device: LINK_DEVICE, keys: [{ pub: k.x25519Pub, priv: k.x25519Priv, created: nowSec, expires: nowSec + LINK_TTL }] };
  for (const e of inbox) {
    if (e.recipient !== k.pubkey || e.created_at < nowSec - LINK_TTL) continue;
    const p = openDmV2(k, e, st);
    if (!p?.link) continue;
    try {
      const identity = identityFromSecrets(p.link.seed, p.link.x25519Priv);
      if (identity.pubkey === e.pubkey) return { identity, handle: p.link.handle ?? null, message: e };
    } catch { /* not a key */ }
  }
  return null;
}

/** After linking, the new device (now holding the account) removes the message from the relays. */
export const linkCleanup = (identity: CommunityIdentity, message: CommunityEvent, nowSec: number) => deleteEvent(identity, message.id, nowSec);
