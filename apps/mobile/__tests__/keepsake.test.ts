import { randomBytes } from 'crypto';
import { CommunityEvent, deleteEvent, newIdentity, signEvent } from '../src/core/community';
import { KEEP_POSTS, RESEED_BATCH, harvest, keep, kvKeepsake, reseed, reseedOrder } from '../src/core/keepsake';

const random = (n: number) => new Uint8Array(randomBytes(n));
const T0 = 1_800_000_000;
const me = newIdentity(random);
const ev = (kind: CommunityEvent['kind'], at: number, extra: Partial<CommunityEvent> = {}, who = me) =>
  signEvent(who, { kind, created_at: at, content: `test ${kind} ${at}`, ...extra } as any);
const mem = () => { const m = new Map<string, string>(); return { get: (k: string) => m.get(k) ?? null, set: (k: string, v: string) => void m.set(k, v), del: (k: string) => void m.delete(k) }; };

/** A fake relay that stores events by id (test only). */
function fakeRelays(n = 1) {
  const stores = Array.from({ length: n }, () => new Map<string, CommunityEvent>());
  return {
    stores,
    published: [] as CommunityEvent[],
    async gather<T>(path: string): Promise<T[]> {
      const ids = new URL(`http://x${path}`).searchParams.get('ids')!.split(',');
      return stores.map((s) => ({ data: ids.filter((i) => s.has(i)).map((i) => s.get(i)!) })) as T[];
    },
    async publish(e: CommunityEvent) { this.published.push(e); for (const s of stores) s.set(e.id, e); },
  };
}

describe('keepsake: putting back a person\'s own events on a relay that lost them', () => {
  test('keeps the newest account, profile and follow list, the newest posts, and drops deleted ones', () => {
    let l: CommunityEvent[] = [];
    const p1 = ev('profile', T0), p2 = ev('profile', T0 + 5);
    l = keep(keep(keep(l, p2), p1), ev('account', T0, { channel: 'tester' }));
    expect(l.filter((e) => e.kind === 'profile')).toEqual([p2]);
    const posts = Array.from({ length: KEEP_POSTS + 3 }, (_, i) => ev('post', T0 + i));
    for (const p of posts) l = keep(l, p);
    expect(l.filter((e) => e.kind === 'post')).toHaveLength(KEEP_POSTS);
    expect(l.some((e) => e.id === posts[0].id)).toBe(false); // oldest fell off
    const last = posts[posts.length - 1];
    l = keep(l, deleteEvent(me, last.id, T0 + 999));
    expect(l.some((e) => e.id === last.id)).toBe(false);
    expect(keep(l, ev('dm', T0, { recipient: newIdentity(random).pubkey }))).toBe(l); // messages aren't kept
    expect(keep(l, { ...p2, content: 'forged' })).toBe(l); // bad signature
  });

  test('the store only keeps its own person\'s events and forgets them on log out', () => {
    const kv = mem();
    const k = kvKeepsake(kv, me.pubkey);
    k.record(ev('post', T0));
    k.record(ev('post', T0, {}, newIdentity(random)));
    expect(kvKeepsake(kv, me.pubkey).events()).toHaveLength(1);
    k.clear();
    expect(k.events()).toHaveLength(0);
  });

  test('a wiped relay gets the account first, then the rest, in batches', async () => {
    const k = kvKeepsake(mem(), me.pubkey);
    const posts = Array.from({ length: 25 }, (_, i) => ev('post', T0 + 10 + i));
    for (const p of posts) k.record(p);
    const acct = ev('account', T0 + 100, { channel: 'tester' });
    k.record(acct);
    k.record(ev('prekey', T0, { channel: '00000000000000aa', content: JSON.stringify({ v: 1, x25519: 'x', expires: T0 + 10 }) })); // expired by then
    const relay = fakeRelays(2);
    for (const p of posts.slice(0, 5)) relay.stores[0].set(p.id, p); // relay 0 still had a few; relay 1 lost everything
    expect(await reseed(relay, k, T0 + 1000)).toBe(RESEED_BATCH);
    expect(relay.published[0].id).toBe(acct.id);
    expect(relay.published.some((e) => e.kind === 'prekey')).toBe(false);
    expect(await reseed(relay, k, T0 + 1000)).toBe(26 - RESEED_BATCH);
    expect(await reseed(relay, k, T0 + 1000)).toBe(0); // all back
    expect(relay.stores[1].size).toBe(26);
    expect(reseedOrder(k.events(), T0 + 1000)[0].kind).toBe('account');
  });

  test('harvest copies the person\'s events from the relays and ignores other people\'s', async () => {
    const k = kvKeepsake(mem(), me.pubkey);
    const mine = ev('post', T0), theirs = ev('post', T0, {}, newIdentity(random));
    await harvest({ events: async (p) => (p.startsWith('/v1/relay/feed') ? [mine, theirs] : []) }, k, me.pubkey);
    expect(k.events().map((e) => e.id)).toEqual([mine.id]);
  });
});
