import { randomBytes } from 'crypto';
import { newIdentity } from '../src/core/community';
import { LINK_TTL, linkCleanup, linkCode, linkMessage, linkUrl, newLinkKey, parseLink, receiveLink } from '../src/core/deviceLink';

const random = (n: number) => new Uint8Array(randomBytes(n));
const T0 = 1_800_000_000;

describe('linking a device with a QR code', () => {
  test('the new device receives the account; nobody else can open it', () => {
    const account = newIdentity(random);
    const fresh = newLinkKey(random);
    const url = linkUrl('https://app.example/community/link', fresh);
    const offer = parseLink(new URL(url).hash)!;
    expect(offer).toEqual({ pubkey: fresh.pubkey, x25519: fresh.x25519Pub });
    expect(linkCode(offer)).toMatch(/^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
    const msg = linkMessage(account, offer, 'nova', T0, random);
    expect(msg.content).not.toContain(account.seed);
    const got = receiveLink(fresh, [msg], T0 + 5)!;
    expect(got.identity.pubkey).toBe(account.pubkey);
    expect(got.identity.seed).toBe(account.seed);
    expect(got.handle).toBe('nova');
    expect(linkCleanup(got.identity, got.message, T0 + 6).content).toBe(msg.id);
    // Another one-time key, or the message after it has expired, gets nothing.
    expect(receiveLink(newLinkKey(random), [msg], T0 + 5)).toBeNull();
    expect(receiveLink(fresh, [msg], T0 + LINK_TTL + 1)).toBeNull();
  });

  test('keys that are not the sender\'s own are refused', () => {
    const mallory = newIdentity(random);
    const victimKeys = newIdentity(random);
    const fresh = newLinkKey(random);
    const evil = linkMessage(mallory, { pubkey: fresh.pubkey, x25519: fresh.x25519Pub }, null, T0, random);
    // Re-sealed with someone else's keys inside: the sender doesn't match.
    const swapped = linkMessage({ ...mallory, seed: victimKeys.seed, x25519Priv: victimKeys.x25519Priv }, { pubkey: fresh.pubkey, x25519: fresh.x25519Pub }, null, T0, random);
    expect(receiveLink(fresh, [evil], T0)?.identity.pubkey).toBe(mallory.pubkey);
    expect(receiveLink(fresh, [swapped], T0)).toBeNull();
  });

  test('bad links are rejected', () => {
    expect(parseLink('#abc.def')).toBeNull();
    expect(parseLink('')).toBeNull();
    const k = newLinkKey(random);
    expect(parseLink(`${k.pubkey}.${k.x25519Pub}.x`)).toBeNull();
    expect(() => linkMessage(k, { pubkey: k.pubkey, x25519: k.x25519Pub }, null, T0, random)).toThrow();
  });
});
