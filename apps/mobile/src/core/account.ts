// Username + password accounts with no server that can read them.
//
// Sign-up creates the usual community keys on the device, then publishes a
// signed `account` event to the relays. Its content holds the keys
// encrypted twice, on the device:
//   - under a key derived from the password (scrypt, 64 MiB per guess);
//   - under a key derived from a random 160-bit recovery code (HKDF).
// Relays copy the event to each other like any other event. They can't
// open it, and nobody can reset the password: "forgot password" works only
// with the recovery code shown once at sign-up.
//
// The event is public, so anyone can download it and try to guess the
// password offline. That is why passwords must be long and why the scrypt
// cost is high. The recovery code is random and can't be guessed.
//
// Usernames are first come, first served on each relay. Two relays could
// each accept a different key for the same name before they sync, so log-in
// tries every account a relay returns for the name; only the one the
// password opens is used.
import { hkdf } from '@noble/hashes/hkdf';
import { scryptAsync } from '@noble/hashes/scrypt';
import { sha256 } from '@noble/hashes/sha256';
import { utf8ToBytes } from '@noble/hashes/utils';
import { xchacha20poly1305 } from '@noble/ciphers/chacha';
import type { CommunityEvent, CommunityIdentity, RandomBytes } from './community';
import { identityFromSecrets, signEvent } from './community';
import { b64urlEncode } from './mobileWorker';
import { b64urlDecode } from './verify';

export const HANDLE_RE = /^[a-z0-9_]{3,24}$/;
const RESERVED = new Set(['admin', 'administrator', 'collective', 'support', 'help', 'root', 'system', 'moderator', 'mod', 'official', 'security', 'staff', 'relay', 'api', 'null']);
export const MIN_PASSWORD = 10;
/** scrypt cost for the password copy: 2^16 × 8 × 128 B = 64 MiB per guess. Relays refuse less than 2^15. */
export const ACCOUNT_SCRYPT = { N: 1 << 16, r: 8, p: 1 };

export interface SealedKeys { kdf: 'scrypt' | 'hkdf-sha256'; N?: number; r?: number; p?: number; salt: string; nonce: string; ct: string }
export interface AccountContent { v: 1; password: SealedKeys; recovery: SealedKeys }

/** Lowercases and trims what someone typed as a username ("@Nova" → "nova"). */
export const normaliseHandle = (s: string) => s.trim().replace(/^@/, '').toLowerCase();

/** Why a username can't be used, or null. */
export function handleProblem(h: string): string | null {
  if (h.length < 3 || h.length > 24) return 'Usernames are 3 to 24 characters.';
  if (!HANDLE_RE.test(h)) return 'Use lowercase letters, numbers and _ only.';
  if (RESERVED.has(h)) return 'That username is reserved.';
  return null;
}

const COMMON = ['password', '1234567890', '0123456789', 'qwertyuiop', 'iloveyou', 'letmein', 'welcome', 'abc123', 'password1', 'collective'];

/** Why a password is too weak, or null. Keeps out the guesses tried first. */
export function passwordProblem(pw: string, handle = ''): string | null {
  if (pw.length < MIN_PASSWORD) return `Use at least ${MIN_PASSWORD} characters. A short sentence works well.`;
  const low = pw.toLowerCase();
  if (new Set(pw).size < 5) return 'Use more different characters.';
  if (COMMON.some((c) => low.includes(c))) return 'That password is too common.';
  if (handle && low.includes(handle)) return 'Don’t put your username in your password.';
  return null;
}

// ---------------------------------------------------------------- recovery code

const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford: no I, L, O, U

/** A new recovery code: 160 random bits as 8 groups of 4 characters. */
export function newRecoveryCode(random: RandomBytes): string {
  const bytes = random(20);
  let bits = 0, val = 0, out = '';
  for (const b of bytes) {
    val = (val << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; }
  }
  return out.match(/.{4}/g)!.join('-');
}

/** Cleans a typed recovery code; tolerant of case, spaces, dashes and O/I/L look-alikes. Null when it isn't 32 characters. */
export function normaliseRecoveryCode(s: string): string | null {
  const c = s.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (c.length !== 32 || [...c].some((ch) => !B32.includes(ch))) return null;
  return c;
}

// ---------------------------------------------------------------- sealing

const aad = (handle: string) => utf8ToBytes(`collective-account-v1\n${handle}`);
const secrets = (id: CommunityIdentity) => utf8ToBytes(JSON.stringify({ seed: id.seed, x25519Priv: id.x25519Priv }));

async function passwordKey(pw: string, salt: Uint8Array, p: { N: number; r: number; p: number }) {
  return scryptAsync(utf8ToBytes(pw.normalize('NFKC')), salt, { ...p, dkLen: 32 });
}
const recoveryKey = (code: string, salt: Uint8Array) => hkdf(sha256, utf8ToBytes(code), salt, 'collective-account-recovery-v1', 32);

export async function sealWithPassword(id: CommunityIdentity, handle: string, pw: string, random: RandomBytes, cost = ACCOUNT_SCRYPT): Promise<SealedKeys> {
  const salt = random(16), nonce = random(24);
  const key = await passwordKey(pw, salt, cost);
  return { kdf: 'scrypt', ...cost, salt: b64urlEncode(salt), nonce: b64urlEncode(nonce), ct: b64urlEncode(xchacha20poly1305(key, nonce, aad(handle)).encrypt(secrets(id))) };
}

export function sealWithRecovery(id: CommunityIdentity, handle: string, code: string, random: RandomBytes): SealedKeys {
  const c = normaliseRecoveryCode(code);
  if (!c) throw new Error('That recovery code isn’t complete.');
  const salt = random(16), nonce = random(24);
  return { kdf: 'hkdf-sha256', salt: b64urlEncode(salt), nonce: b64urlEncode(nonce), ct: b64urlEncode(xchacha20poly1305(recoveryKey(c, salt), nonce, aad(handle)).encrypt(secrets(id))) };
}

function openWithKey(key: Uint8Array, s: SealedKeys, handle: string): CommunityIdentity | null {
  try {
    const pt = xchacha20poly1305(key, b64urlDecode(s.nonce), aad(handle)).decrypt(b64urlDecode(s.ct));
    const { seed, x25519Priv } = JSON.parse(new TextDecoder().decode(pt)) as { seed: string; x25519Priv: string };
    return identityFromSecrets(seed, x25519Priv);
  } catch {
    return null;
  }
}

export function parseAccount(e: CommunityEvent): AccountContent | null {
  if (e.kind !== 'account' || !e.channel) return null;
  try {
    const a = JSON.parse(e.content) as AccountContent;
    const s = a.password;
    if (a.v !== 1 || s?.kdf !== 'scrypt' || a.recovery?.kdf !== 'hkdf-sha256') return null;
    if (!s.N || s.N < 1 << 15 || s.N > 1 << 20 || !s.r || s.r > 32 || !s.p || s.p > 4) return null;
    return a;
  } catch {
    return null;
  }
}

/** Opens an account event with the password. Null when the password is wrong. */
export async function openWithPassword(e: CommunityEvent, pw: string): Promise<CommunityIdentity | null> {
  const a = parseAccount(e);
  if (!a) return null;
  const s = a.password;
  const id = openWithKey(await passwordKey(pw, b64urlDecode(s.salt), { N: s.N!, r: s.r!, p: s.p! }), s, e.channel!);
  return id && id.pubkey === e.pubkey ? id : null;
}

/** Opens an account event with the recovery code. Null when the code is wrong. */
export function openWithRecovery(e: CommunityEvent, code: string): CommunityIdentity | null {
  const a = parseAccount(e);
  const c = normaliseRecoveryCode(code);
  if (!a || !c) return null;
  const id = openWithKey(recoveryKey(c, b64urlDecode(a.recovery.salt)), a.recovery, e.channel!);
  return id && id.pubkey === e.pubkey ? id : null;
}

export function accountEvent(id: CommunityIdentity, handle: string, content: AccountContent, nowSec: number): CommunityEvent {
  return signEvent(id, { kind: 'account', channel: handle, content: JSON.stringify(content), created_at: nowSec });
}

// ---------------------------------------------------------------- flows over the relays

/** The relay calls the account flows need (a RelayPool fits). */
export interface AccountRelays {
  events(path: string): Promise<CommunityEvent[]>;
  publish(ev: CommunityEvent): Promise<{ accepted: number; failed: { url: string; error: string }[] }>;
}

const nowSec = () => Math.floor(Date.now() / 1000);

/** Verified account events for a username across the relays (at most 5). */
export async function lookupAccounts(relays: AccountRelays, handle: string): Promise<CommunityEvent[]> {
  const evs = await relays.events(`/v1/relay/accounts/${encodeURIComponent(handle)}`);
  return evs.filter((e) => e.kind === 'account' && e.channel === handle).slice(0, 5);
}

/** The newest account event of a key, if it has claimed a username. */
export async function accountOf(relays: AccountRelays, pubkey: string): Promise<CommunityEvent | null> {
  const evs = await relays.events(`/v1/relay/accounts?pubkey=${encodeURIComponent(pubkey)}`);
  return evs.find((e) => e.kind === 'account' && e.pubkey === pubkey) ?? null;
}

export async function isHandleFree(relays: AccountRelays, handle: string, mine?: string): Promise<boolean> {
  return (await lookupAccounts(relays, handle)).every((e) => e.pubkey === mine);
}

async function publishAccount(relays: AccountRelays, ev: CommunityEvent) {
  const r = await relays.publish(ev);
  const taken = r.failed.find((f) => /taken/i.test(f.error));
  // Some relays may have accepted it: retry with the same key, so the new
  // name replaces this one there.
  if (taken) throw new Error('That username was just taken on one of your relays. Pick another.');
}

/**
 * Gives a key a username and password, with a new recovery code. Used at
 * sign-up (with a fresh key) and by people who started with a key only.
 * Returns the recovery code: show it once, it can't be shown again.
 */
export async function claimAccount(relays: AccountRelays, id: CommunityIdentity, handle: string, pw: string, random: RandomBytes): Promise<string> {
  const hp = handleProblem(handle) ?? passwordProblem(pw, handle);
  if (hp) throw new Error(hp);
  if (!(await isHandleFree(relays, handle, id.pubkey))) throw new Error('That username is taken.');
  const code = newRecoveryCode(random);
  const content: AccountContent = { v: 1, password: await sealWithPassword(id, handle, pw, random), recovery: sealWithRecovery(id, handle, code, random) };
  await publishAccount(relays, accountEvent(id, handle, content, nowSec()));
  return code;
}

/** Logs in: fetches the account for the username and opens it with the password, on this device. */
export async function logIn(relays: AccountRelays, handle: string, pw: string): Promise<CommunityIdentity> {
  const evs = await lookupAccounts(relays, handle);
  if (!evs.length) throw new Error('No account with that username on your relays.');
  for (const e of evs) {
    const id = await openWithPassword(e, pw);
    if (id) return id;
  }
  throw new Error('Wrong password.');
}

/** Forgot password: opens the account with the recovery code and sets a new password. The recovery code stays the same. */
export async function recoverAccount(relays: AccountRelays, handle: string, code: string, newPw: string, random: RandomBytes): Promise<CommunityIdentity> {
  if (!normaliseRecoveryCode(code)) throw new Error('A recovery code is 32 letters and numbers, like ABCD-EFGH-…');
  const pp = passwordProblem(newPw, handle);
  if (pp) throw new Error(pp);
  const evs = await lookupAccounts(relays, handle);
  if (!evs.length) throw new Error('No account with that username on your relays.');
  for (const e of evs) {
    const id = openWithRecovery(e, code);
    if (!id) continue;
    const content: AccountContent = { ...parseAccount(e)!, password: await sealWithPassword(id, handle, newPw, random) };
    await publishAccount(relays, accountEvent(id, handle, content, Math.max(nowSec(), e.created_at + 1)));
    return id;
  }
  throw new Error('That recovery code doesn’t open this account.');
}

async function current(relays: AccountRelays, id: CommunityIdentity) {
  const e = await accountOf(relays, id.pubkey);
  const a = e && parseAccount(e);
  if (!e || !a) throw new Error('This key has no username yet.');
  return { e, a, handle: e.channel! };
}

/** Changes the password of the signed-in account (the recovery code stays the same). */
export async function changePassword(relays: AccountRelays, id: CommunityIdentity, newPw: string, random: RandomBytes): Promise<void> {
  const { e, a, handle } = await current(relays, id);
  const pp = passwordProblem(newPw, handle);
  if (pp) throw new Error(pp);
  await publishAccount(relays, accountEvent(id, handle, { ...a, password: await sealWithPassword(id, handle, newPw, random) }, Math.max(nowSec(), e.created_at + 1)));
}

/** Replaces the recovery code (the old one stops working on relays that get the update). Returns the new code. */
export async function newRecovery(relays: AccountRelays, id: CommunityIdentity, random: RandomBytes): Promise<string> {
  const { e, a, handle } = await current(relays, id);
  const code = newRecoveryCode(random);
  await publishAccount(relays, accountEvent(id, handle, { ...a, recovery: sealWithRecovery(id, handle, code, random) }, Math.max(nowSec(), e.created_at + 1)));
  return code;
}
