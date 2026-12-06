'use client';
// The web community client: the same protocol code as the phone app
// (apps/mobile/src/core), running in the browser. The identity is created
// in this browser and kept in its local storage; it never goes to a server.
// Anyone with access to this browser profile can use it, so the page offers
// a passphrase-encrypted backup file to move or protect it.
import { CommunityIdentity, makeBackup, newIdentity, openBackup } from '@core/community';
import { RelayPool } from '@core/relays';
import { SocialClient } from '@core/socialClient';
import { DeviceStore, kvDeviceStore } from '@core/forwardSecrecy';
import { COORDINATOR } from './api';

const ID_KEY = 'collective.web.community.identity.v1';
const RELAYS_KEY = 'collective.web.community.relays.v1';

export const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));

export function loadIdentity(): CommunityIdentity | null {
  const raw = localStorage.getItem(ID_KEY);
  return raw ? (JSON.parse(raw) as CommunityIdentity) : null;
}

export function createIdentity(): CommunityIdentity {
  const id = newIdentity(random);
  localStorage.setItem(ID_KEY, JSON.stringify(id));
  return id;
}

/** Keeps a key in this browser (after log-in, sign-up or recovery). */
export function saveIdentity(id: CommunityIdentity) {
  localStorage.setItem(ID_KEY, JSON.stringify(id));
}

/**
 * This browser's message keys and the messages it has opened, kept in
 * local storage next to the identity. Forgotten on log out, after which
 * forward-secret messages sent to this browser can't be opened again.
 */
export function deviceStore(id: CommunityIdentity): DeviceStore {
  return kvDeviceStore({
    get: (k) => localStorage.getItem(k),
    set: (k, v) => localStorage.setItem(k, v),
    del: (k) => localStorage.removeItem(k),
  }, id.pubkey);
}

export function forgetIdentity() {
  const id = loadIdentity();
  if (id) deviceStore(id).clear();
  localStorage.removeItem(ID_KEY);
  localStorage.removeItem(HANDLE_KEY);
}

const HANDLE_KEY = 'collective.web.community.handle.v1';
/** The signed-in username, cached for display (the relays hold the truth). */
export const loadHandle = () => localStorage.getItem(HANDLE_KEY);
export const saveHandle = (h: string | null) => (h ? localStorage.setItem(HANDLE_KEY, h) : localStorage.removeItem(HANDLE_KEY));

/** A passphrase-encrypted backup of this browser's keys, as a file's text. */
export const exportBackup = (id: CommunityIdentity, passphrase: string) => makeBackup(id, passphrase, random);

export async function importBackup(text: string, passphrase: string): Promise<CommunityIdentity> {
  const id = await openBackup(text.trim(), passphrase);
  localStorage.setItem(ID_KEY, JSON.stringify(id));
  return id;
}

export function loadRelays(): string[] {
  try {
    return JSON.parse(localStorage.getItem(RELAYS_KEY) ?? '[]') as string[];
  } catch {
    return [];
  }
}

export function saveRelays(urls: string[]) {
  localStorage.setItem(RELAYS_KEY, JSON.stringify(urls));
}

/** Normalises a typed relay address; https only (or a local address for testing). */
export function normaliseRelay(input: string): string | null {
  let u = input.trim().replace(/\/+$/, '');
  if (!u) return null;
  if (!/^https?:\/\//i.test(u)) u = `https://${u}`;
  try {
    const p = new URL(u);
    if (p.protocol !== 'https:' && !/^(localhost|127\.)/.test(p.hostname)) return null;
    return `${p.protocol}//${p.host}${p.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

/** Relays this browser uses: the site's coordinator plus the person's own. */
export function relayUrls(): string[] {
  return [...new Set([COORDINATOR, ...loadRelays()])];
}

/** A relay pool for the account screens, before anyone is signed in. */
export const accountRelays = () => new RelayPool(() => relayUrls().map((url) => ({ url })));

export function makeClient(id: CommunityIdentity): SocialClient {
  const pool = new RelayPool(() => relayUrls().map((url) => ({ url })));
  return new SocialClient(pool, () => id, random, deviceStore(id));
}
