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
import { scryptAsync } from '@noble/hashes/scrypt';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { xchacha20poly1305 } from '@noble/ciphers/chacha';
import { b64urlEncode } from './mobileWorker';
import { b64urlDecode } from './verify';

export type EventKind = 'profile' | 'post' | 'dm' | 'delete' | 'follow' | 'reaction' | 'repost' | 'story' | 'gmsg' | 'listing' | 'account' | 'prekey' | 'predict' | 'bet' | 'resolve' | 'trade';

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
  /** Proof-of-work nonce for relays without accounts; not part of the id. */
  pow?: string;
}

export type UnsignedEvent = Omit<CommunityEvent, 'id' | 'pubkey' | 'sig' | 'pow'>;

export interface CommunityIdentity {
  /** Ed25519 seed (signing), base64url. Secret. */
  seed: string;
  /** X25519 private key (DM encryption), base64url. Secret. */
  x25519Priv: string;
  pubkey: string;
  x25519Pub: string;
}

/** An opt-in card for Discover (friends, dating or networking). Public. */
export interface Discover {
  intent: 'friends' | 'dating' | 'networking';
  bio?: string;
  interests?: string[];
  area?: string;
  /** Hash of a public photo blob. */
  photo?: string;
}

export interface Profile {
  name: string;
  about?: string;
  x25519: string;
  discover?: Discover;
  /** Topics the person follows; public. */
  interests?: string[];
  /** An automated account; apps label it. */
  bot?: boolean;
  /** Solana address (base58) for receiving payments; public. */
  wallet?: string;
  /** Base (0x…) address for receiving payments and tips in USDC or ETH; public. */
  wallet_base?: string;
}

/** Profile fields kept when the name, about or Discover card changes. */
export type ProfileExtras = Pick<Profile, 'interests' | 'bot' | 'wallet' | 'wallet_base'>;
export const MAX_INTERESTS = 12;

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
  return identityFromSecrets(b64urlEncode(seed), b64urlEncode(xPriv));
}

/** Rebuilds an identity from its two secrets (used when restoring a backup). */
export function identityFromSecrets(seed: string, x25519Priv: string): CommunityIdentity {
  const s = b64urlDecode(seed);
  const x = b64urlDecode(x25519Priv);
  if (s.length !== 32 || x.length !== 32) throw new Error('This backup is damaged.');
  return { seed, x25519Priv, pubkey: b64urlEncode(ed25519.getPublicKey(s)), x25519Pub: b64urlEncode(x25519.getPublicKey(x)) };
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

export function profileEvent(id: CommunityIdentity, name: string, about: string, nowSec: number, discover?: Discover, extras: ProfileExtras = {}): CommunityEvent {
  const p: Profile = { name: name.trim().slice(0, 40), x25519: id.x25519Pub };
  const interests = [...new Set((extras.interests ?? []).map((t) => [...t.trim().toLowerCase()].slice(0, 30).join('')).filter(Boolean))].slice(0, MAX_INTERESTS);
  if (interests.length) p.interests = interests;
  if (extras.bot) p.bot = true;
  if (extras.wallet) {
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(extras.wallet)) throw new Error('That is not a Solana address.');
    p.wallet = extras.wallet;
  }
  if (extras.wallet_base) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(extras.wallet_base) || /^0x0{40}$/.test(extras.wallet_base)) throw new Error('That is not a Base address (0x followed by 40 characters).');
    p.wallet_base = extras.wallet_base;
  }
  if (about.trim()) p.about = about.trim().slice(0, 280);
  if (discover) {
    const d: Discover = { intent: discover.intent };
    if (discover.bio?.trim()) d.bio = [...discover.bio.trim()].slice(0, 500).join('');
    const interests = (discover.interests ?? []).map((t) => [...t.trim()].slice(0, 30).join('')).filter(Boolean).slice(0, 10);
    if (interests.length) d.interests = interests;
    if (discover.area?.trim()) d.area = [...discover.area.trim()].slice(0, 60).join('');
    if (discover.photo && /^[0-9a-f]{64}$/.test(discover.photo)) d.photo = discover.photo;
    p.discover = d;
  }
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

/** A post in a channel, or on the author's own timeline when channel is ''. */
export function postEvent(id: CommunityIdentity, channel: string, text: string, nowSec: number, replyTo?: string): CommunityEvent {
  if (channel !== '' && !CHANNEL_RE.test(channel)) throw new Error('Channel names are lowercase letters, digits and hyphens.');
  const t = text.trim();
  if (!t) throw new Error('Write something first.');
  if ([...t].length > MAX_POST_CHARS) throw new Error(`Posts are limited to ${MAX_POST_CHARS} characters.`);
  return signEvent(id, { kind: 'post', created_at: nowSec, channel: channel || undefined, reply_to: replyTo, content: t });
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

/**
 * An image in a DM. The image bytes are encrypted with their own random key
 * (encryptBlob) and uploaded as an opaque blob; the key and nonce travel
 * only inside the encrypted message.
 */
export interface DmImage { blob: string; key: string; nonce: string }

/** A key to an encrypted group, sent to each member inside a DM. */
export interface GroupInvite { group: string; name: string; key: string; epoch: number; members: string[] }

export interface DmPayload {
  text: string;
  images: DmImage[];
  /** A Discover like: only the two people can read it, and a match is when both have sent one. */
  like?: boolean;
  invite?: GroupInvite;
  /** Device linking: the account's keys, sent to a new device's one-time key (see deviceLink.ts). */
  link?: { seed: string; x25519Priv: string; handle?: string };
}

const isDmImage = (x: any): x is DmImage =>
  x && typeof x.blob === 'string' && /^[0-9a-f]{64}$/.test(x.blob) && typeof x.key === 'string' && typeof x.nonce === 'string';

/** Encrypts text (and image references) for a recipient whose verified profile gave their X25519 key. */
export function encryptDm(id: CommunityIdentity, recipient: { pubkey: string; x25519: string }, text: string, nowSec: number, random: RandomBytes, images: DmImage[] = []): CommunityEvent {
  const t = text.trim();
  if (!t && images.length === 0) throw new Error('Write something first.');
  if (images.length > MAX_IMAGES) throw new Error(`Up to ${MAX_IMAGES} photos per message.`);
  if (recipient.pubkey === id.pubkey) throw new Error("You can't message yourself.");
  return sealDm(id, recipient, images.length ? { text: t, images } : { text: t, images: [] }, nowSec, random);
}

/** The JSON object a DM payload is encrypted as (v1 and v2 DMs). */
export function dmBody(payload: DmPayload): Record<string, unknown> {
  const body: Record<string, unknown> = { text: payload.text };
  if (payload.images.length) body.images = payload.images;
  if (payload.like) body.like = true;
  if (payload.invite) body.invite = payload.invite;
  if (payload.link) body.link = payload.link;
  return body;
}

/** Checks a decrypted DM body; null when it isn't one. */
export function parseDmBody(pt: Uint8Array): DmPayload | null {
  try {
    const msg = JSON.parse(new TextDecoder().decode(pt)) as { text?: string; images?: unknown; like?: unknown; invite?: any; link?: any };
    if (typeof msg.text !== 'string') return null;
    const images = Array.isArray(msg.images) ? msg.images.filter(isDmImage).slice(0, MAX_IMAGES) : [];
    const out: DmPayload = { text: msg.text, images };
    if (msg.like === true) out.like = true;
    const inv = msg.invite;
    if (inv && typeof inv.group === 'string' && /^g[0-9a-f]{30}$/.test(inv.group) && typeof inv.key === 'string' && typeof inv.name === 'string'
      && Number.isInteger(inv.epoch) && Array.isArray(inv.members) && inv.members.every((m: unknown) => typeof m === 'string')) {
      out.invite = { group: inv.group, name: inv.name.slice(0, 60), key: inv.key, epoch: inv.epoch, members: inv.members.slice(0, 256) };
    }
    const l = msg.link;
    if (l && typeof l.seed === 'string' && typeof l.x25519Priv === 'string' && (l.handle === undefined || typeof l.handle === 'string')) {
      out.link = { seed: l.seed, x25519Priv: l.x25519Priv, ...(l.handle ? { handle: l.handle.slice(0, 24) } : {}) };
    }
    return out;
  } catch {
    return null;
  }
}

/** Encrypts any DM payload (text, images, a Discover like, a group invite). */
export function sealDm(id: CommunityIdentity, recipient: { pubkey: string; x25519: string }, payload: DmPayload, nowSec: number, random: RandomBytes): CommunityEvent {
  if (recipient.pubkey === id.pubkey) throw new Error("You can't message yourself.");
  const body = dmBody(payload);
  const nonce = random(24);
  const key = dmKey(id.x25519Priv, recipient.x25519, id.pubkey, recipient.pubkey);
  const ct = xchacha20poly1305(key, nonce, dmAad(id.pubkey, recipient.pubkey, nowSec)).encrypt(utf8ToBytes(JSON.stringify(body)));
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
  return decryptDmPayload(id, e, peerX25519)?.text ?? null;
}

/** Like decryptDm, with the message's images. */
export function decryptDmPayload(id: CommunityIdentity, e: CommunityEvent, peerX25519: string): DmPayload | null {
  if (e.kind !== 'dm' || !e.recipient || !verifyEvent(e)) return null;
  if (e.pubkey !== id.pubkey && e.recipient !== id.pubkey) return null;
  try {
    const env = JSON.parse(e.content) as { v: number; nonce: string; ciphertext: string };
    if (env.v !== 1) return null;
    const key = dmKey(id.x25519Priv, peerX25519, e.pubkey, e.recipient);
    return parseDmBody(xchacha20poly1305(key, b64urlDecode(env.nonce), dmAad(e.pubkey, e.recipient, e.created_at)).decrypt(b64urlDecode(env.ciphertext)));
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

// ---------------------------------------------------------------- images

/** Up to this many images per post or DM (the relays enforce it for posts). */
export const MAX_IMAGES = 4;
const IMAGE_RE = /\{\{image:([0-9a-f]{64})\}\}/g;

/** The token a post's (signed) content uses to reference an image blob. */
export const imageToken = (hash: string) => `{{image:${hash}}}`;

/** Splits a post's content into its text and the image hashes it references. */
export function parsePost(content: string): { text: string; images: string[] } {
  const images = [...content.matchAll(IMAGE_RE)].map((m) => m[1]);
  return { text: content.replace(IMAGE_RE, '').trim(), images };
}

/** A post's content: text then image tokens, one per line. */
export function postContent(text: string, imageHashes: string[]): string {
  if (imageHashes.length > MAX_IMAGES) throw new Error(`Up to ${MAX_IMAGES} photos per post.`);
  return [text.trim(), ...imageHashes.map(imageToken)].filter(Boolean).join('\n');
}

const BLOB_AAD = utf8ToBytes('collective-dm-image-v1');

/** Encrypts image bytes for a DM with a fresh random key. */
export function encryptBlob(data: Uint8Array, random: RandomBytes): { ciphertext: Uint8Array; key: string; nonce: string } {
  const key = random(32);
  const nonce = random(24);
  return { ciphertext: xchacha20poly1305(key, nonce, BLOB_AAD).encrypt(data), key: b64urlEncode(key), nonce: b64urlEncode(nonce) };
}

/** Decrypts a DM image; throws if the blob was altered. */
export function decryptBlob(ciphertext: Uint8Array, img: Pick<DmImage, 'key' | 'nonce'>): Uint8Array {
  return xchacha20poly1305(b64urlDecode(img.key), b64urlDecode(img.nonce), BLOB_AAD).decrypt(ciphertext);
}

/** The SHA-256 a relay will file a blob under. */
export const blobHash = (data: Uint8Array) => bytesToHex(sha256(data));

// ---------------------------------------------------------------- key backup
//
// The identity (signing seed and DM key) is encrypted with a key derived
// from a passphrase (scrypt), then stored on the relay, which can't read it.
// Anyone who gets the backup can try to guess the passphrase offline, so
// the passphrase must be long.

export const MIN_PASSPHRASE = 12;
const BACKUP_AAD = utf8ToBytes('collective-identity-backup-v1');
// scrypt cost: 2^14 × 8 × 128 bytes = 16 MiB of memory per guess. Stored in
// the backup, so it can be raised later without breaking old backups.
const SCRYPT = { N: 1 << 14, r: 8, p: 1 };

export async function makeBackup(id: CommunityIdentity, passphrase: string, random: RandomBytes): Promise<string> {
  if (passphrase.length < MIN_PASSPHRASE) throw new Error(`Use a passphrase of at least ${MIN_PASSPHRASE} characters.`);
  const salt = random(16);
  const nonce = random(24);
  const key = await scryptAsync(utf8ToBytes(passphrase.normalize('NFKC')), salt, { ...SCRYPT, dkLen: 32 });
  const pt = utf8ToBytes(JSON.stringify({ seed: id.seed, x25519Priv: id.x25519Priv }));
  const ct = xchacha20poly1305(key, nonce, BACKUP_AAD).encrypt(pt);
  return JSON.stringify({ v: 1, kdf: 'scrypt', ...SCRYPT, salt: b64urlEncode(salt), nonce: b64urlEncode(nonce), ciphertext: b64urlEncode(ct) });
}

/** Opens a backup. Throws "Wrong passphrase" when it doesn't decrypt. */
export async function openBackup(backup: string, passphrase: string): Promise<CommunityIdentity> {
  const b = JSON.parse(backup) as { v: number; kdf: string; N: number; r: number; p: number; salt: string; nonce: string; ciphertext: string };
  if (b.v !== 1 || b.kdf !== 'scrypt' || b.N > 1 << 20 || b.r > 32 || b.p > 4) throw new Error('This backup is from a newer app version.');
  const key = await scryptAsync(utf8ToBytes(passphrase.normalize('NFKC')), b64urlDecode(b.salt), { N: b.N, r: b.r, p: b.p, dkLen: 32 });
  let pt: Uint8Array;
  try {
    pt = xchacha20poly1305(key, b64urlDecode(b.nonce), BACKUP_AAD).decrypt(b64urlDecode(b.ciphertext));
  } catch {
    throw new Error('Wrong passphrase.');
  }
  const { seed, x25519Priv } = JSON.parse(new TextDecoder().decode(pt)) as { seed: string; x25519Priv: string };
  return identityFromSecrets(seed, x25519Priv);
}

