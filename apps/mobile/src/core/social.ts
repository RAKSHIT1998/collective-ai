// Social features on the community protocol: follows, likes, reposts,
// 24-hour stories, hashtags, end-to-end encrypted groups and Discover
// matches, plus the two things relays without accounts ask for: proof of
// work on events and signed requests. Platform-free and byte-compatible
// with network/community in Go (shared test vectors in __tests__).
import { ed25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha256';
import { utf8ToBytes } from '@noble/hashes/utils';
import { xchacha20poly1305 } from '@noble/ciphers/chacha';
import {
  CommunityEvent, CommunityIdentity, DmImage, GroupInvite, MAX_IMAGES, RandomBytes, imageToken, signEvent,
} from './community';
import { b64urlEncode } from './mobileWorker';
import { b64urlDecode } from './verify';

export const MAX_FOLLOWS = 2000;
export const MAX_QUOTE = 280;
export const MAX_STORY_TEXT = 280;
export const STORY_TTL_SEC = 24 * 3600;
export const GROUP_RE = /^g[0-9a-f]{30}$/;

// ---------------------------------------------------------------- proof of work

const POW_PREFIX = 'collective-pow-v1\n';

/** Leading zero bits of sha256("collective-pow-v1\n" + id + "\n" + nonce). */
export function powBits(id: string, nonce: string): number {
  const h = sha256(utf8ToBytes(POW_PREFIX + id + '\n' + nonce));
  let n = 0;
  for (const b of h) {
    if (b === 0) { n += 8; continue; }
    let x = b;
    while ((x & 0x80) === 0) { n++; x <<= 1; }
    break;
  }
  return n;
}

/**
 * Finds the first decimal nonce giving at least `bits` (the same one the Go
 * relay's MinePow finds). Yields to the UI every few thousand tries.
 */
export async function minePow(id: string, bits: number, yieldEvery = 4000): Promise<string> {
  for (let i = 0; ; i++) {
    const n = String(i);
    if (powBits(id, n) >= bits) return n;
    if (yieldEvery > 0 && i % yieldEvery === yieldEvery - 1) await new Promise((r) => setTimeout(r, 0));
  }
}

// ---------------------------------------------------------------- signed requests

const AUTH_PREFIX = 'collective-relay-auth-v1\n';

/** Headers proving this phone holds the key, for one request (inbox, uploads). */
export function authHeaders(id: CommunityIdentity, method: string, path: string, tsSec: number): Record<string, string> {
  const sig = ed25519.sign(utf8ToBytes(`${AUTH_PREFIX}${method}\n${path}\n${tsSec}`), b64urlDecode(id.seed));
  return { 'X-Collective-Pubkey': id.pubkey, 'X-Collective-Ts': String(tsSec), 'X-Collective-Sig': b64urlEncode(sig) };
}

// ---------------------------------------------------------------- events

export function followEvent(id: CommunityIdentity, following: string[], nowSec: number): CommunityEvent {
  const keys = [...new Set(following)].filter((k) => k !== id.pubkey);
  if (keys.length > MAX_FOLLOWS) throw new Error(`You can follow up to ${MAX_FOLLOWS} people.`);
  return signEvent(id, { kind: 'follow', created_at: nowSec, content: JSON.stringify(keys) });
}

export function reactionEvent(id: CommunityIdentity, target: string, emoji: string, nowSec: number): CommunityEvent {
  const e = emoji.trim();
  if (!e || [...e].length > 8 || /\s/.test(e)) throw new Error('A reaction is one emoji.');
  return signEvent(id, { kind: 'reaction', created_at: nowSec, reply_to: target, content: e });
}

export function repostEvent(id: CommunityIdentity, target: string, quote: string, nowSec: number): CommunityEvent {
  const q = quote.trim();
  if ([...q].length > MAX_QUOTE) throw new Error(`Quotes are limited to ${MAX_QUOTE} characters.`);
  return signEvent(id, { kind: 'repost', created_at: nowSec, reply_to: target, content: q });
}

export function storyEvent(id: CommunityIdentity, text: string, imageHash: string | null, nowSec: number): CommunityEvent {
  const t = text.trim();
  if (!t && !imageHash) throw new Error('Add a photo or some text.');
  if ([...t].length > MAX_STORY_TEXT) throw new Error(`Story text is limited to ${MAX_STORY_TEXT} characters.`);
  const content = [t, imageHash ? imageToken(imageHash) : ''].filter(Boolean).join('\n');
  return signEvent(id, { kind: 'story', created_at: nowSec, content });
}

export const storyLive = (e: CommunityEvent, nowSec: number) => e.kind === 'story' && e.created_at + STORY_TTL_SEC > nowSec;

/** Hashtags in a post, lowercased and deduplicated (same rule as the relay). */
export function hashtags(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?:^|[^\p{L}\p{N}_])#([\p{L}\p{N}_]{1,32})/gu)) {
    const t = m[1].toLowerCase();
    if (!out.includes(t)) out.push(t);
  }
  return out;
}

// ---------------------------------------------------------------- encrypted groups
//
// A group is a random id and a random 32-byte key. The creator sends the key
// to each member inside an end-to-end encrypted DM (a GroupInvite). Messages
// are encrypted with XChaCha20-Poly1305 under the key, so relays carry
// ciphertext only. Removing someone means making a new key (a new epoch)
// and sending it to everyone else; until then they can still read.

export interface GroupMessage { text: string; images: DmImage[] }

export function newGroup(name: string, members: string[], random: RandomBytes): GroupInvite {
  const n = name.trim();
  if (!n) throw new Error('Give the group a name.');
  const id = 'g' + [...random(15)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return { group: id, name: [...n].slice(0, 60).join(''), key: b64urlEncode(random(32)), epoch: 0, members: [...new Set(members)] };
}

function groupAad(group: string, epoch: number, sender: string, createdAt: number) {
  return utf8ToBytes(`collective-group-v1\n${group}\n${epoch}\n${sender}\n${createdAt}`);
}

export function groupMessageEvent(id: CommunityIdentity, g: GroupInvite, msg: GroupMessage, nowSec: number, random: RandomBytes, replyTo?: string): CommunityEvent {
  if (!GROUP_RE.test(g.group)) throw new Error('Not a group.');
  if (!msg.text.trim() && msg.images.length === 0) throw new Error('Write something first.');
  if (msg.images.length > MAX_IMAGES) throw new Error(`Up to ${MAX_IMAGES} photos per message.`);
  const nonce = random(24);
  const body = msg.images.length ? { text: msg.text.trim(), images: msg.images } : { text: msg.text.trim() };
  const ct = xchacha20poly1305(b64urlDecode(g.key), nonce, groupAad(g.group, g.epoch, id.pubkey, nowSec)).encrypt(utf8ToBytes(JSON.stringify(body)));
  const content = JSON.stringify({ v: 1, epoch: g.epoch, nonce: b64urlEncode(nonce), ciphertext: b64urlEncode(ct) });
  if (content.length > 16 << 10) throw new Error('That message is too long.');
  return signEvent(id, { kind: 'gmsg', created_at: nowSec, channel: g.group, reply_to: replyTo, content });
}

/** Decrypts a group message with the keys we hold for each epoch. */
export function openGroupMessage(e: CommunityEvent, keys: Map<number, string>): GroupMessage | null {
  if (e.kind !== 'gmsg' || !e.channel) return null;
  try {
    const env = JSON.parse(e.content) as { v: number; epoch: number; nonce: string; ciphertext: string };
    const key = keys.get(env.epoch);
    if (env.v !== 1 || !key) return null;
    const pt = xchacha20poly1305(b64urlDecode(key), b64urlDecode(env.nonce), groupAad(e.channel, env.epoch, e.pubkey, e.created_at))
      .decrypt(b64urlDecode(env.ciphertext));
    const m = JSON.parse(new TextDecoder().decode(pt)) as { text?: unknown; images?: unknown };
    if (typeof m.text !== 'string') return null;
    return { text: m.text, images: Array.isArray(m.images) ? (m.images as DmImage[]).slice(0, MAX_IMAGES) : [] };
  } catch {
    return null;
  }
}

/** A new key for the group without `removed` (everyone else gets it by DM). */
export function rekeyGroup(g: GroupInvite, removed: string[], random: RandomBytes): GroupInvite {
  return { ...g, key: b64urlEncode(random(32)), epoch: g.epoch + 1, members: g.members.filter((m) => !removed.includes(m)) };
}

// ---------------------------------------------------------------- Discover matches

/** People who liked you back: a match needs a like in each direction. */
export function matches(sentLikes: Iterable<string>, receivedLikes: Iterable<string>): string[] {
  const got = new Set(receivedLikes);
  return [...new Set(sentLikes)].filter((k) => got.has(k));
}
