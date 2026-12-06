import { randomBytes } from 'crypto';
import {
  CommunityIdentity, computeId, decryptDm, deleteEvent, encryptDm, fingerprint, newIdentity, parseProfile, postEvent,
  profileEvent, signEvent, verifyEvent,
} from '../src/core/community';
import { b64urlEncode } from '../src/core/mobileWorker';
import { ed25519 } from '@noble/curves/ed25519';

const random = (n: number) => new Uint8Array(randomBytes(n));

describe('community protocol', () => {
  it('matches the Go relay byte for byte (shared vector)', () => {
    const seed = new Uint8Array(32).map((_, i) => i + 1);
    const id: CommunityIdentity = { seed: b64urlEncode(seed), x25519Priv: '', pubkey: b64urlEncode(ed25519.getPublicKey(seed)), x25519Pub: '' };
    const e = signEvent(id, { kind: 'post', created_at: 1765000000, channel: 'general', content: 'héllo 👋 <b>&"x"\nline2' });
    expect(e.pubkey).toBe('ebVWLo_mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ');
    expect(e.id).toBe('50ad1a47d36857aae163486b058e0cdbeae3258fef8955d00042c52d540ff86c');
    expect(e.sig).toBe('m3rCCFVKGWvBzh6_tDIuGDvmFGhNmNleTUPxr7-H-sdW-EJ9rJtqCw3XTrEdgkFAAg6HNJnW5pLYkA320Kl3DA');
    expect(verifyEvent(e)).toBe(true);
  });

  it('rejects anything a relay could tamper with', () => {
    const a = newIdentity(random);
    const p = postEvent(a, 'general', 'hello', 1765000000);
    expect(verifyEvent(p)).toBe(true);
    expect(verifyEvent({ ...p, content: 'hell0' })).toBe(false);
    expect(verifyEvent({ ...p, channel: 'help' })).toBe(false);
    const forged = { ...p, content: 'forged' };
    expect(verifyEvent({ ...forged, id: computeId(forged) })).toBe(false); // re-hashed, signature no longer matches
    const other = newIdentity(random);
    expect(verifyEvent({ ...p, pubkey: other.pubkey })).toBe(false);
  });

  it('profiles carry a signed encryption key', () => {
    const a = newIdentity(random);
    const prof = parseProfile(profileEvent(a, '  Ada  ', 'hi', 1765000000));
    expect(prof).toEqual({ name: 'Ada', about: 'hi', x25519: a.x25519Pub });
    const tampered = profileEvent(a, 'Ada', '', 1765000000);
    expect(parseProfile({ ...tampered, content: tampered.content.replace(a.x25519Pub, newIdentity(random).x25519Pub) })).toBeNull();
  });

  it('direct messages are readable by sender and recipient only', () => {
    const alice = newIdentity(random);
    const bob = newIdentity(random);
    const eve = newIdentity(random);
    const dm = encryptDm(alice, { pubkey: bob.pubkey, x25519: bob.x25519Pub }, 'meet at 6 👋', 1765000000, random);
    expect(dm.content).not.toContain('meet');
    expect(decryptDm(bob, dm, alice.x25519Pub)).toBe('meet at 6 👋');
    expect(decryptDm(alice, dm, bob.x25519Pub)).toBe('meet at 6 👋'); // sender can read their sent message
    expect(decryptDm(eve, dm, alice.x25519Pub)).toBeNull();
    // A relay can't redirect, re-time or alter the ciphertext undetected.
    expect(decryptDm(bob, { ...dm, created_at: dm.created_at + 1 }, alice.x25519Pub)).toBeNull();
    const env = JSON.parse(dm.content);
    env.ciphertext = env.ciphertext.slice(0, -2) + (env.ciphertext.endsWith('A') ? 'BB' : 'AA');
    const altered = signEvent(alice, { kind: 'dm', created_at: dm.created_at, recipient: bob.pubkey, content: JSON.stringify(env) });
    expect(decryptDm(bob, altered, alice.x25519Pub)).toBeNull();
    expect(() => encryptDm(alice, { pubkey: alice.pubkey, x25519: alice.x25519Pub }, 'me', 1, random)).toThrow();
  });

  it('validates posts before signing', () => {
    const a = newIdentity(random);
    expect(() => postEvent(a, 'General!', 'x', 1)).toThrow();
    expect(() => postEvent(a, 'general', '   ', 1)).toThrow();
    expect(() => postEvent(a, 'general', 'x'.repeat(4001), 1)).toThrow();
    expect(verifyEvent(deleteEvent(a, 'ab'.repeat(32), 1))).toBe(true);
    expect(fingerprint(a.pubkey)).toMatch(/^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
  });
});

describe('images and key backup', () => {
  const { randomBytes } = require('crypto');
  const rnd = (n: number) => new Uint8Array(randomBytes(n));
  const c = require('../src/core/community');

  test('post content round-trips text and image tokens', () => {
    const h = 'ab'.repeat(32);
    const content = c.postContent(' my cat ', [h]);
    expect(content).toBe(`my cat\n{{image:${h}}}`);
    expect(c.parsePost(content)).toEqual({ text: 'my cat', images: [h] });
    expect(c.parsePost(c.postContent('', [h])).text).toBe('');
    expect(() => c.postContent('x', Array(5).fill(h))).toThrow();
  });

  test('DM images: key travels inside the encrypted message, blob is ciphertext', () => {
    const a = c.newIdentity(rnd), b = c.newIdentity(rnd), eve = c.newIdentity(rnd);
    const photo = new TextEncoder().encode('JPEG bytes of a private photo');
    const enc = c.encryptBlob(photo, rnd);
    expect(Buffer.from(enc.ciphertext).includes(Buffer.from('private photo'))).toBe(false);
    const img = { blob: c.blobHash(enc.ciphertext), key: enc.key, nonce: enc.nonce };
    const ev = c.encryptDm(a, { pubkey: b.pubkey, x25519: b.x25519Pub }, '', 1765000000, rnd, [img]);
    expect(ev.content.includes(enc.key)).toBe(false);
    const got = c.decryptDmPayload(b, ev, a.x25519Pub);
    expect(got.images).toEqual([img]);
    expect(new TextDecoder().decode(c.decryptBlob(enc.ciphertext, got.images[0]))).toBe('JPEG bytes of a private photo');
    expect(c.decryptDmPayload(eve, ev, a.x25519Pub)).toBeNull();
    const tampered = enc.ciphertext.slice(); tampered[0] ^= 1;
    expect(() => c.decryptBlob(tampered, img)).toThrow();
    // Old text-only messages still decrypt.
    expect(c.decryptDm(b, c.encryptDm(a, { pubkey: b.pubkey, x25519: b.x25519Pub }, 'hi', 1765000000, rnd), a.x25519Pub)).toBe('hi');
  });

  test('backup restores the same identity; wrong passphrase fails', async () => {
    const id = c.newIdentity(rnd);
    await expect(c.makeBackup(id, 'short', rnd)).rejects.toThrow();
    const backup = await c.makeBackup(id, 'correct horse battery staple', rnd);
    expect(backup.includes(id.seed)).toBe(false);
    expect(await c.openBackup(backup, 'correct horse battery staple')).toEqual(id);
    await expect(c.openBackup(backup, 'correct horse battery stapler')).rejects.toThrow('Wrong passphrase.');
  });
});
