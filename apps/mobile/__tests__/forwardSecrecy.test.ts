import { randomBytes } from 'crypto';
import { decryptDmPayload, newIdentity, sealDm, signEvent } from '../src/core/community';
import {
  DeviceState, PREKEY_KEEP, PREKEY_LIFE, PREKEY_ROTATE, isDmV2, kvDeviceStore, liveTargets, newDevice, openDmV2, prekeyEvent, rotate, sealDmV2,
} from '../src/core/forwardSecrecy';

const random = (n: number) => new Uint8Array(randomBytes(n));
const T0 = 1_800_000_000;

function device(id = newIdentity(random), at = T0) {
  const state: DeviceState = newDevice(random);
  const k = rotate(state, at, random)!;
  const ev = prekeyEvent(id, state.device, k);
  k.event = ev.id;
  return { id, state, ev };
}

describe('forward-secret DMs', () => {
  test('every device of both people opens it; others and the long-term keys alone do not', () => {
    const alice = device();
    const bobPhone = device();
    const bobLaptop = device(bobPhone.id);
    const eve = device();
    const targets = liveTargets([bobPhone.ev, bobLaptop.ev], bobPhone.id.pubkey, T0 + 10);
    expect(targets).toHaveLength(2);
    const mine = liveTargets([alice.ev], alice.id.pubkey, T0 + 10);
    const e = sealDmV2(alice.id, bobPhone.id.pubkey, targets, mine, { text: 'meet at 6', images: [] }, T0 + 10, random);
    expect(isDmV2(e)).toBe(true);
    expect(openDmV2(bobPhone.id, e, bobPhone.state)?.text).toBe('meet at 6');
    expect(openDmV2(bobLaptop.id, e, bobLaptop.state)?.text).toBe('meet at 6');
    expect(openDmV2(alice.id, e, alice.state)?.text).toBe('meet at 6'); // the sender reads it back
    expect(openDmV2(eve.id, e, eve.state)).toBeNull();
    // Someone with Bob's account keys (password, recovery code or backup) but not a device can't open it.
    expect(decryptDmPayload(bobPhone.id, e, alice.id.x25519Pub)).toBeNull();
    expect(openDmV2(bobPhone.id, e, newDevice(random))).toBeNull();
  });

  test('after the prekey is deleted, the message stays closed even with the full account keys', () => {
    const alice = device();
    const bob = device();
    const e = sealDmV2(alice.id, bob.id.pubkey, liveTargets([bob.ev], bob.id.pubkey, T0), [], { text: 'old secret', images: [] }, T0, random);
    // A week of rotations later the device has dropped the key the message used.
    let t = T0;
    while (t < T0 + PREKEY_LIFE + PREKEY_KEEP + PREKEY_ROTATE) { t += PREKEY_ROTATE; const k = rotate(bob.state, t, random); if (k) k.event = 'x'; }
    expect(bob.state.keys.some((k) => k.pub === bob.state.keys[0].pub && k.created === T0)).toBe(false);
    // A thief now has the long-term identity and this device's current keys: still nothing.
    expect(openDmV2(bob.id, e, bob.state)).toBeNull();
    expect(decryptDmPayload(bob.id, e, alice.id.x25519Pub)).toBeNull();
  });

  test('rotation: one new key a day, published once, kept for a week after it expires', () => {
    const s = newDevice(random);
    const k1 = rotate(s, T0, random)!;
    expect(rotate(s, T0 + 60, random)).toBe(k1); // not published yet: offered again
    k1.event = 'e1';
    expect(rotate(s, T0 + 60, random)).toBeNull();
    const k2 = rotate(s, T0 + PREKEY_ROTATE, random)!;
    expect(k2.pub).not.toBe(k1.pub);
    expect(k2.expires - k2.created).toBe(PREKEY_LIFE);
    k2.event = 'e2';
    rotate(s, k1.expires + PREKEY_KEEP + 1, random);
    expect(s.keys.find((k) => k.pub === k1.pub)).toBeUndefined();
  });

  test('prekeys must be signed by the person, live, and newest per device', () => {
    const bob = device();
    const mallory = newIdentity(random);
    const forged = prekeyEvent(mallory, bob.state.device, { pub: bob.state.keys[0].pub, priv: '', created: T0, expires: T0 + PREKEY_LIFE });
    expect(liveTargets([forged], bob.id.pubkey, T0)).toHaveLength(0);
    expect(liveTargets([bob.ev], bob.id.pubkey, T0 + PREKEY_LIFE)).toHaveLength(0); // expired
    const newer = rotate(bob.state, T0 + PREKEY_ROTATE, random)!;
    const ev2 = prekeyEvent(bob.id, bob.state.device, newer);
    const t = liveTargets([bob.ev, ev2], bob.id.pubkey, T0 + PREKEY_ROTATE);
    expect(t).toHaveLength(1);
    expect(t[0].x25519).toBe(newer.pub);
    const tampered = { ...ev2, content: ev2.content.replace(newer.pub, bob.state.keys[0].pub) };
    expect(liveTargets([tampered], bob.id.pubkey, T0)).toHaveLength(0);
  });

  test('tampering is detected and v1 messages still work', () => {
    const alice = device();
    const bob = device();
    const e = sealDmV2(alice.id, bob.id.pubkey, liveTargets([bob.ev], bob.id.pubkey, T0), [], { text: 'hi', images: [] }, T0, random);
    const env = JSON.parse(e.content);
    env.ciphertext = env.ciphertext.slice(0, -2) + (env.ciphertext.endsWith('A') ? 'BB' : 'AA');
    const resigned = signEvent(alice.id, { kind: 'dm', recipient: e.recipient, created_at: e.created_at, content: JSON.stringify(env) });
    expect(openDmV2(bob.id, resigned, bob.state)).toBeNull();
    expect(openDmV2(bob.id, { ...e, content: e.content.replace('"v":2', '"v":2 ') }, bob.state)).toBeNull(); // id no longer matches
    const v1 = sealDm(alice.id, { pubkey: bob.id.pubkey, x25519: bob.id.x25519Pub }, { text: 'legacy', images: [] }, T0, random);
    expect(isDmV2(v1)).toBe(false);
    expect(decryptDmPayload(bob.id, v1, alice.id.x25519Pub)?.text).toBe('legacy');
  });

  test('the store keeps state and opened messages per account, and forgets them on log out', () => {
    const m = new Map<string, string>();
    const kv = { get: (k: string) => m.get(k) ?? null, set: (k: string, v: string) => void m.set(k, v), del: (k: string) => void m.delete(k) };
    const s = kvDeviceStore(kv, 'pk1');
    const st = newDevice(random);
    s.save(st);
    s.cache('ev1', { text: 'kept', images: [] });
    const again = kvDeviceStore(kv, 'pk1');
    expect(again.load()?.device).toBe(st.device);
    expect(again.cached('ev1')?.text).toBe('kept');
    expect(kvDeviceStore(kv, 'pk2').load()).toBeNull();
    again.clear();
    expect(kvDeviceStore(kv, 'pk1').load()).toBeNull();
    expect(kvDeviceStore(kv, 'pk1').cached('ev1')).toBeNull();
  });
});
