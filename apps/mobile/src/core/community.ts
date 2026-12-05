// Community protocol, app side: identities, signed events and end-to-end
// encrypted direct messages. Platform-free (runs on device and in Node tests)
// and byte-compatible with network/community in Go.
//
// Trust model:
// - Every event is signed by its author's Ed25519 key, and the app verifies
//   the id and signature of everything it shows. A relay can drop or delay
//   events but can't forge or alter them.
// - A direct message is encrypted on the sender's phone with a key derived
//   (X25519 + HKDF-SHA256) from the sender's and recipient's encryption keys,
//   using XChaCha20-Poly1305. Relays store only ciphertext. They do see who
//   messaged whom, when, and the message size. There is no forward secrecy:
//   anyone who later steals a phone's keys can read that phone's past DMs.
// - Names are not unique. Identity is the public key; the UI shows a short
//   fingerprint so people can check who they're talking to.
import { ed25519, x25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha256';
import { hkdf } from '@noble/hashes/hkdf';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { xchacha20poly1305 } from '@noble/ciphers/chacha';
import { b64urlEncode } from './mobileWorker';
import { b64urlDecode } from './verify';

export type EventKind = 'profile' | 'post' | 'dm' | 'delete';

export interface CommunityEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: EventKind;
  channel?: string;
  recipient?: string;
  reply_to?: string;
  content: string;
  sig: string;
}

export type UnsignedEvent = Omit<CommunityEvent, 'id' | 'pubkey' | 'sig'>;

export interface CommunityIdentity {
  /** Ed25519 seed (signing), base64url. Secret. */
  seed: string;
  /** X25519 private key (DM encryption), base64url. Secret. */
  x25519Priv: string;
  pubkey: string;
  x25519Pub: string;
}

export interface Profile { name: string; about?: string; x25519: string }

export type RandomBytes = (n: number) => Uint8Array;

const ID_PREFIX = 'collective-community-v1\n';
const SIG_PREFIX = 'collective-community-sig-v1\n';
const BIND_PREFIX = 'collective-community-bind-v1\n';
export const MAX_POST_CHARS = 4000;
export const CHANNEL_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export function newIdentity(random: RandomBytes): CommunityIdentity {
  const seed = random(32);
  const xPriv = random(32);
  if (seed.length !== 32 || xPriv.length !== 32) throw new Error('random source returned the wrong length');
  return {
    seed: b64urlEncode(seed),
    x25519Priv: b64urlEncode(xPriv),
    pubkey: b64urlEncode(ed25519.getPublicKey(seed)),
    x25519Pub: b64urlEncode(x25519.getPublicKey(xPriv)),
  };
}

/** Length-prefixed canonical encoding; identical to the Go relay's. */
function canonical(e: Omit<CommunityEvent, 'id' | 'sig'>): Uint8Array {
  let s = ID_PREFIX;
  for (const f of [e.pubkey, String(e.created_at), e.kind, e.channel ?? '', e.recipient ?? '', e.reply_to ?? '', e.content]) {
    s += `${utf8ToBytes(f).length}:${f}\n`;
  }
  return utf8ToBytes(s);
}

export function computeId(e: Omit<CommunityEvent, 'id' | 'sig'>): string {
  return bytesToHex(sha256(canonical(e)));
}

export function signEvent(id: CommunityIdentity, ev: UnsignedEvent): CommunityEvent {
  const base = { ...ev, pubkey: id.pubkey };
  const eventId = computeId(base);
  const sig = b64urlEncode(ed25519.sign(utf8ToBytes(SIG_PREFIX + eventId), b64urlDecode(id.seed)));
  return { ...base, id: eventId, sig };
}

/** True when the id matches the content and the author's signature is valid. */
export function verifyEvent(e: CommunityEvent): boolean {
  try {
    if (computeId(e) !== e.id) return false;
    return ed25519.verify(b64urlDecode(e.sig), utf8ToBytes(SIG_PREFIX + e.id), b64urlDecode(e.pubkey));
  } catch {
    return false;
  }
}

/** Proof that this key's holder links it to userId on a coordinator. */
export function bindProof(id: CommunityIdentity, userId: string): string {
  return b64urlEncode(ed25519.sign(utf8ToBytes(BIND_PREFIX + userId), b64urlDecode(id.seed)));
}

export function profileEvent(id: CommunityIdentity, name: string, about: string, nowSec: number): CommunityEvent {
  const p: Profile = { name: name.trim().slice(0, 40), x25519: id.x25519Pub };
  if (about.trim()) p.about = about.trim().slice(0, 280);
  return signEvent(id, { kind: 'profile', created_at: nowSec, content: JSON.stringify(p) });
}

export function parseProfile(e: CommunityEvent): Profile | null {
  if (e.kind !== 'profile' || !verifyEvent(e)) return null;
  try {
    const p = JSON.parse(e.content) as Profile;
    return typeof p.name === 'string' && typeof p.x25519 === 'string' && b64urlDecode(p.x25519).length === 32 ? p : null;
  } catch {
    return null;
  }
}

export function postEvent(id: CommunityIdentity, channel: string, text: string, nowSec: number, replyTo?: string): CommunityEvent {
  if (!CHANNEL_RE.test(channel)) throw new Error('Channel names are lowercase letters, digits and hyphens.');
  const t = text.trim();
  if (!t) throw new Error('Write something first.');
  if ([...t].length > MAX_POST_CHARS) throw new Error(`Posts are limited to ${MAX_POST_CHARS} characters.`);
  return signEvent(id, { kind: 'post', created_at: nowSec, channel, reply_to: replyTo, content: t });
}

export function deleteEvent(id: CommunityIdentity, targetId: string, nowSec: number): CommunityEvent {
  return signEvent(id, { kind: 'delete', created_at: nowSec, content: targetId });
}

// --- end-to-end encrypted direct messages ---

function dmKey(myX25519Priv: string, peerX25519Pub: string, edA: string, edB: string): Uint8Array {
  const shared = x25519.getSharedSecret(b64urlDecode(myX25519Priv), b64urlDecode(peerX25519Pub));
  const [lo, hi] = [edA, edB].sort();
  return hkdf(sha256, shared, undefined, utf8ToBytes(`collective-dm-v1\n${lo}\n${hi}`), 32);
}

function dmAad(sender: string, recipient: string, createdAt: number): Uint8Array {
  return utf8ToBytes(`collective-dm-aad-v1\n${sender}\n${recipient}\n${createdAt}`);
}

/** Encrypts text for a recipient whose verified profile gave their X25519 key. */
export function encryptDm(id: CommunityIdentity, recipient: { pubkey: string; x25519: string }, text: string, nowSec: number, random: RandomBytes): CommunityEvent {
  const t = text.trim();
  if (!t) throw new Error('Write something first.');
  if (recipient.pubkey === id.pubkey) throw new Error("You can't message yourself.");
  const nonce = random(24);
  const key = dmKey(id.x25519Priv, recipient.x25519, id.pubkey, recipient.pubkey);
  const ct = xchacha20poly1305(key, nonce, dmAad(id.pubkey, recipient.pubkey, nowSec)).encrypt(utf8ToBytes(JSON.stringify({ text: t })));
  const content = JSON.stringify({ v: 1, nonce: b64urlEncode(nonce), ciphertext: b64urlEncode(ct) });
  if (content.length > 16 << 10) throw new Error('That message is too long.');
  return signEvent(id, { kind: 'dm', created_at: nowSec, recipient: recipient.pubkey, content });
}

/**
 * Decrypts a DM sent to or by this identity. peerX25519 is the other
 * party's encryption key from their verified profile. Returns null when the
 * event is forged, not ours, or doesn't decrypt.
 */
export function decryptDm(id: CommunityIdentity, e: CommunityEvent, peerX25519: string): string | null {
  if (e.kind !== 'dm' || !e.recipient || !verifyEvent(e)) return null;
  if (e.pubkey !== id.pubkey && e.recipient !== id.pubkey) return null;
  try {
    const env = JSON.parse(e.content) as { v: number; nonce: string; ciphertext: string };
    if (env.v !== 1) return null;
    const key = dmKey(id.x25519Priv, peerX25519, e.pubkey, e.recipient);
    const pt = xchacha20poly1305(key, b64urlDecode(env.nonce), dmAad(e.pubkey, e.recipient, e.created_at)).decrypt(b64urlDecode(env.ciphertext));
    const msg = JSON.parse(new TextDecoder().decode(pt)) as { text?: string };
    return typeof msg.text === 'string' ? msg.text : null;
  } catch {
    return null;
  }
}

/** The other party in a DM, from this identity's point of view. */
export const dmPeer = (id: CommunityIdentity, e: CommunityEvent) => (e.pubkey === id.pubkey ? e.recipient! : e.pubkey);

/** Short, human-checkable fingerprint of a public key. */
export function fingerprint(pubkey: string): string {
  const h = bytesToHex(sha256(utf8ToBytes(pubkey)));
  return `${h.slice(0, 4)}-${h.slice(4, 8)}-${h.slice(8, 12)}`.toUpperCase();
}
