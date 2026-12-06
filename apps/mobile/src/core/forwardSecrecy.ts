// Forward-secret direct messages (DM v2).
//
// Each device of an account keeps short-lived X25519 "prekeys". It makes a
// new one every day, publishes the public half as a signed `prekey` event
// (valid for two days) and deletes the private half a week after it
// expires. A sender encrypts each message once with a random message key
// and wraps that key for every live prekey of the recipient's devices and
// of the sender's own devices, using a fresh ephemeral key per message.
//
// What this protects: relays keep the ciphertext. Once a device has
// deleted a prekey, nobody can open the messages sent to it, not even
// someone who later steals the account's long-term keys (the password,
// the recovery code or a key backup) and downloads everything from the
// relays. Messages already opened stay readable on the device that opened
// them, because it keeps the decrypted copy (as any chat app does).
//
// What it doesn't: someone holding the device itself can read what that
// device has stored, and the current week of prekeys. A device added later
// can't read messages sent before it existed. If the recipient has no live
// prekey (an older app), the message falls back to v1, which is end-to-end
// encrypted but not forward secret; the apps label which is which.
import { x25519 } from '@noble/curves/ed25519';
import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { xchacha20poly1305 } from '@noble/ciphers/chacha';
import { CommunityEvent, CommunityIdentity, DmPayload, RandomBytes, dmBody, parseDmBody, signEvent, verifyEvent } from './community';
import { b64urlEncode } from './mobileWorker';
import { b64urlDecode } from './verify';

const DAY = 24 * 60 * 60;
/** A device makes a new prekey this often. */
export const PREKEY_ROTATE = DAY;
/** How long senders may use a published prekey. */
export const PREKEY_LIFE = 2 * DAY;
/** How long a device keeps a prekey's private half after it expires (to open messages fetched late). */
export const PREKEY_KEEP = 7 * DAY;
/** The most devices a message is encrypted to on each side (relays allow 16). */
export const MAX_DEVICES = 8;
const MAX_CACHE = 3000;

export interface DeviceKey { pub: string; priv: string; created: number; expires: number; event?: string }
export interface DeviceState { device: string; keys: DeviceKey[] }

/** Where a device keeps its prekeys and the messages it has opened. Implemented per platform. */
export interface DeviceStore {
  load(): DeviceState | null;
  save(s: DeviceState): void;
  cached(eventId: string): DmPayload | null;
  cache(eventId: string, p: DmPayload): void;
  /** Forgets everything (log out). */
  clear(): void;
}

/** A recipient device a sender can encrypt to (from a verified prekey event). */
export interface PrekeyTarget { device: string; x25519: string; event: string; created: number }

export const newDevice = (random: RandomBytes): DeviceState => ({ device: bytesToHex(random(8)), keys: [] });

/**
 * Makes a new prekey when the newest is a day old, and drops private halves
 * past their keep date. Returns the key to publish, if any. Mutates state.
 */
export function rotate(state: DeviceState, nowSec: number, random: RandomBytes): DeviceKey | null {
  state.keys = state.keys.filter((k) => k.expires + PREKEY_KEEP > nowSec);
  const newest = state.keys.reduce<DeviceKey | null>((a, k) => (!a || k.created > a.created ? k : a), null);
  if (newest && newest.created + PREKEY_ROTATE > nowSec && newest.event) return null;
  if (newest && newest.created + PREKEY_ROTATE > nowSec) return newest; // made but not yet published
  const priv = random(32);
  const k: DeviceKey = { pub: b64urlEncode(x25519.getPublicKey(priv)), priv: b64urlEncode(priv), created: nowSec, expires: nowSec + PREKEY_LIFE };
  state.keys.push(k);
  return k;
}

export function prekeyEvent(id: CommunityIdentity, device: string, k: DeviceKey): CommunityEvent {
  return signEvent(id, { kind: 'prekey', channel: device, created_at: k.created, content: JSON.stringify({ v: 1, x25519: k.pub, expires: k.expires }) });
}

/** The live prekeys in a list of events, signed by pubkey: the newest per device, newest devices first. */
export function liveTargets(evs: CommunityEvent[], pubkey: string, nowSec: number): PrekeyTarget[] {
  const byDevice = new Map<string, PrekeyTarget>();
  for (const e of evs) {
    if (e.kind !== 'prekey' || e.pubkey !== pubkey || !e.channel || !/^[0-9a-f]{16}$/.test(e.channel) || !verifyEvent(e)) continue;
    try {
      const p = JSON.parse(e.content) as { v: number; x25519: string; expires: number };
      if (p.v !== 1 || !(p.expires > nowSec) || p.expires > e.created_at + 30 * DAY || b64urlDecode(p.x25519).length !== 32) continue;
      const cur = byDevice.get(e.channel);
      if (!cur || e.created_at > cur.created) byDevice.set(e.channel, { device: e.channel, x25519: p.x25519, event: e.id, created: e.created_at });
    } catch { /* not a prekey */ }
  }
  return [...byDevice.values()].sort((a, b) => b.created - a.created).slice(0, MAX_DEVICES);
}

const aadV2 = (sender: string, recipient: string, createdAt: number) => utf8ToBytes(`collective-dm-aad-v2\n${sender}\n${recipient}\n${createdAt}`);
const WRAP_AAD = utf8ToBytes('collective-dm-v2-wrap');
const wrapKey = (shared: Uint8Array, sender: string, recipient: string, prekey: string, eph: string) =>
  hkdf(sha256, shared, undefined, utf8ToBytes(`collective-dm-v2\n${sender}\n${recipient}\n${prekey}\n${eph}`), 32);

/**
 * Encrypts a DM for the recipient's devices and the sender's own devices.
 * targets: the recipient's live prekeys; mine: the sender's (this device's
 * current one included, so the sender can read it back from the relays).
 */
export function sealDmV2(id: CommunityIdentity, recipient: string, targets: PrekeyTarget[], mine: PrekeyTarget[], payload: DmPayload, nowSec: number, random: RandomBytes): CommunityEvent {
  if (recipient === id.pubkey) throw new Error("You can't message yourself.");
  if (!targets.length) throw new Error('This person has no device that can receive forward-secret messages.');
  const msgKey = random(32), nonce = random(24), ephPriv = random(32);
  const eph = b64urlEncode(x25519.getPublicKey(ephPriv));
  const seen = new Set<string>();
  const keys = [...targets.slice(0, MAX_DEVICES), ...mine.slice(0, MAX_DEVICES)].filter((t) => !seen.has(t.x25519) && seen.add(t.x25519)).map((t) => {
    const n = random(24);
    const wk = wrapKey(x25519.getSharedSecret(ephPriv, b64urlDecode(t.x25519)), id.pubkey, recipient, t.x25519, eph);
    return { d: t.device, p: t.x25519, n: b64urlEncode(n), w: b64urlEncode(xchacha20poly1305(wk, n, WRAP_AAD).encrypt(msgKey)) };
  });
  const ct = xchacha20poly1305(msgKey, nonce, aadV2(id.pubkey, recipient, nowSec)).encrypt(utf8ToBytes(JSON.stringify(dmBody(payload))));
  const content = JSON.stringify({ v: 2, eph, nonce: b64urlEncode(nonce), ciphertext: b64urlEncode(ct), keys });
  if (content.length > 16 << 10) throw new Error('That message is too long.');
  return signEvent(id, { kind: 'dm', created_at: nowSec, recipient, content });
}

export const isDmV2 = (e: CommunityEvent) => {
  try { return e.kind === 'dm' && (JSON.parse(e.content) as { v?: number }).v === 2; } catch { return false; }
};

/** Opens a v2 DM with this device's prekeys. Null when it wasn't sent to this device (or its prekey is gone). */
export function openDmV2(id: CommunityIdentity, e: CommunityEvent, state: DeviceState): DmPayload | null {
  if (e.kind !== 'dm' || !e.recipient || !verifyEvent(e)) return null;
  if (e.pubkey !== id.pubkey && e.recipient !== id.pubkey) return null;
  try {
    const env = JSON.parse(e.content) as { v: number; eph: string; nonce: string; ciphertext: string; keys: { d: string; p: string; n: string; w: string }[] };
    if (env.v !== 2 || !Array.isArray(env.keys)) return null;
    for (const k of env.keys) {
      const mine = state.keys.find((s) => s.pub === k.p);
      if (!mine) continue;
      const wk = wrapKey(x25519.getSharedSecret(b64urlDecode(mine.priv), b64urlDecode(env.eph)), e.pubkey, e.recipient, k.p, env.eph);
      const msgKey = xchacha20poly1305(wk, b64urlDecode(k.n), WRAP_AAD).decrypt(b64urlDecode(k.w));
      return parseDmBody(xchacha20poly1305(msgKey, b64urlDecode(env.nonce), aadV2(e.pubkey, e.recipient, e.created_at)).decrypt(b64urlDecode(env.ciphertext)));
    }
  } catch { /* forged or damaged */ }
  return null;
}

/** A DeviceStore over a string key-value store (localStorage, AsyncStorage mirror, or a Map in tests). */
export function kvDeviceStore(kv: { get(k: string): string | null; set(k: string, v: string): void; del(k: string): void }, pubkey: string): DeviceStore {
  const SK = `collective.device.v1.${pubkey}`, CK = `collective.dmcache.v1.${pubkey}`;
  let cache: Record<string, DmPayload> | null = null;
  const loadCache = () => (cache ??= (() => { try { return JSON.parse(kv.get(CK) ?? '{}') as Record<string, DmPayload>; } catch { return {}; } })());
  return {
    load() { try { const r = kv.get(SK); return r ? (JSON.parse(r) as DeviceState) : null; } catch { return null; } },
    save(s) { kv.set(SK, JSON.stringify(s)); },
    cached(id) { return loadCache()[id] ?? null; },
    cache(id, p) {
      const c = loadCache();
      c[id] = p;
      const ids = Object.keys(c);
      for (const old of ids.slice(0, Math.max(0, ids.length - MAX_CACHE))) delete c[old];
      kv.set(CK, JSON.stringify(c));
    },
    clear() { kv.del(SK); kv.del(CK); cache = null; },
  };
}
