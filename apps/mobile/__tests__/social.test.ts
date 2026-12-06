import { randomBytes } from 'crypto';
import { ed25519 } from '@noble/curves/ed25519';
import { CommunityIdentity, decryptDmPayload, newIdentity, parseProfile, postEvent, profileEvent, sealDm, verifyEvent } from '../src/core/community';
import { b64urlEncode } from '../src/core/mobileWorker';
import { b64urlDecode } from '../src/core/verify';
import {
  authHeaders, followEvent, groupMessageEvent, hashtags, matches, minePow, newGroup, openGroupMessage, powBits, reactionEvent, rekeyGroup,
  repostEvent, storyEvent, storyLive,
} from '../src/core/social';
import { RelayPool } from '../src/core/relays';

const random = (n: number) => new Uint8Array(randomBytes(n));

describe('social protocol', () => {
  it('mines and checks proof of work exactly like the Go relay (shared vectors)', async () => {
    const id = 'ab'.repeat(32);
    expect(powBits(id, '0')).toBe(3);
    const n = await minePow(id, 12, 0);
    expect(n).toBe('5861');
    expect(powBits(id, n)).toBeGreaterThanOrEqual(12);
  });

  it('signs relay requests exactly like the Go relay verifies them (shared vector)', () => {
    const seed = new Uint8Array(32).map((_, i) => i + 1);
    const id: CommunityIdentity = { seed: b64urlEncode(seed), x25519Priv: '', pubkey: b64urlEncode(ed25519.getPublicKey(seed)), x25519Pub: '' };
    const h = authHeaders(id, 'GET', '/v1/relay/inbox', 1765000000);
    expect(h['X-Collective-Pubkey']).toBe('ebVWLo_mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ');
    expect(h['X-Collective-Sig']).toBe('IkWUpo8-0wZpNakSMvPBvjlJBKBacQpBkU73-RRf9uqDT00P5J94dUHtQGu_v3A63szaM28ID1FPTc9ilPKmCg');
  });

  it('builds valid signed events for every social kind', () => {
    const a = newIdentity(random);
    const b = newIdentity(random);
    const now = 1765000000;
    const timeline = postEvent(a, '', 'on my own timeline #Hello', now);
    expect(timeline.channel).toBeUndefined();
    const evs = [
      timeline,
      followEvent(a, [b.pubkey, b.pubkey, a.pubkey], now),
      reactionEvent(b, timeline.id, '🔥', now),
      repostEvent(b, timeline.id, 'look', now),
      storyEvent(a, 'sunset', null, now),
    ];
    for (const e of evs) expect(verifyEvent(e)).toBe(true);
    expect(JSON.parse(evs[1].content)).toEqual([b.pubkey]); // deduplicated, never yourself
    expect(() => reactionEvent(b, timeline.id, 'two words', now)).toThrow();
    expect(() => repostEvent(b, timeline.id, 'x'.repeat(281), now)).toThrow();
    expect(() => storyEvent(a, '', null, now)).toThrow();
    expect(storyLive(evs[4], now + 3600)).toBe(true);
    expect(storyLive(evs[4], now + 25 * 3600)).toBe(false);
  });

  it('finds hashtags the same way the relay indexes them', () => {
    expect(hashtags('Hi #Decentralised and #p2p, #p2p again; email a#b no; #日本語 #x_1')).toEqual(['decentralised', 'p2p', '日本語', 'x_1']);
  });

  it('keeps Discover cards inside the signed profile', () => {
    const a = newIdentity(random);
    const p = parseProfile(profileEvent(a, 'Ada', '', 1765000000, { intent: 'dating', bio: ' tea ', interests: ['hiking', ' ', 'x'.repeat(40)], area: 'Berlin' }));
    expect(p?.discover).toEqual({ intent: 'dating', bio: 'tea', interests: ['hiking', 'x'.repeat(30)], area: 'Berlin' });
  });

  it('seals Discover likes and group invites in DMs only the two people can open', () => {
    const a = newIdentity(random);
    const b = newIdentity(random);
    const c = newIdentity(random);
    const g = newGroup('Climbers', [a.pubkey, b.pubkey], random);
    const like = sealDm(a, { pubkey: b.pubkey, x25519: b.x25519Pub }, { text: '', images: [], like: true }, 1765000000, random);
    const invite = sealDm(a, { pubkey: b.pubkey, x25519: b.x25519Pub }, { text: '', images: [], invite: g }, 1765000000, random);
    expect(like.content).not.toContain('like');
    expect(decryptDmPayload(b, like, a.x25519Pub)?.like).toBe(true);
    expect(decryptDmPayload(a, like, b.x25519Pub)?.like).toBe(true); // the sender can re-read it on a restored phone
    expect(decryptDmPayload(b, invite, a.x25519Pub)?.invite).toEqual(g);
    expect(decryptDmPayload(c, invite, a.x25519Pub)).toBeNull();
    expect(matches([b.pubkey, c.pubkey], [b.pubkey])).toEqual([b.pubkey]);
    expect(matches([c.pubkey], [b.pubkey])).toEqual([]);
  });

  it('encrypts group messages so only key holders read them, and re-keys on removal', () => {
    const a = newIdentity(random);
    const b = newIdentity(random);
    const g = newGroup('Book club', [a.pubkey, b.pubkey], random);
    expect(g.group).toMatch(/^g[0-9a-f]{30}$/);
    const m = groupMessageEvent(a, g, { text: 'chapter 3 tonight', images: [] }, 1765000000, random);
    expect(verifyEvent(m)).toBe(true);
    expect(m.content).not.toContain('chapter');
    expect(openGroupMessage(m, new Map([[0, g.key]]))?.text).toBe('chapter 3 tonight');
    expect(openGroupMessage(m, new Map([[0, b64urlEncode(random(32))]]))).toBeNull();
    // A relay can't move a message to another group or pin it on someone else.
    expect(openGroupMessage({ ...m, channel: 'g' + '0'.repeat(30) }, new Map([[0, g.key]]))).toBeNull();
    expect(openGroupMessage({ ...m, pubkey: b.pubkey }, new Map([[0, g.key]]))).toBeNull();
    const next = rekeyGroup(g, [b.pubkey], random);
    expect(next.epoch).toBe(1);
    expect(next.members).toEqual([a.pubkey]);
    const later = groupMessageEvent(a, next, { text: 'b is gone', images: [] }, 1765000100, random);
    expect(openGroupMessage(later, new Map([[0, g.key]]))).toBeNull(); // old key holders can't read new messages
    expect(openGroupMessage(later, new Map([[0, g.key], [1, next.key]]))?.text).toBe('b is gone');
    expect(b64urlDecode(next.key)).toHaveLength(32);
  });
});

describe('relay pool', () => {
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

  it('publishes to every relay, mining proof of work only for relays that need it', async () => {
    const a = newIdentity(random);
    const ev = postEvent(a, '', 'hello', 1765000000);
    const sent: { url: string; body: any; auth: string | null }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      if (url.endsWith('/v1/relay/info')) return ok({ pow_bits: 6, upload_pow_bits: 8 });
      const body = JSON.parse(String(init!.body));
      const auth = (init!.headers as Record<string, string>).Authorization ?? null;
      sent.push({ url, body, auth });
      if (url.startsWith('http://down')) throw new Error('connection refused');
      return new Response('{}', { status: 201 });
    }) as unknown as typeof fetch;
    const pool = new RelayPool(() => [
      { url: 'http://coord', token: async () => 'tok' },
      { url: 'http://indie' },
      { url: 'http://down' },
    ], fetchImpl);
    const r = await pool.publish(ev);
    expect(r.accepted).toBe(2);
    expect(r.failed.map((f) => f.url)).toEqual(['http://down']);
    const coord = sent.find((s) => s.url.startsWith('http://coord'))!;
    expect(coord.auth).toBe('Bearer tok');
    expect(coord.body.pow).toBeUndefined();
    const indie = sent.find((s) => s.url.startsWith('http://indie'))!;
    expect(powBits(ev.id, indie.body.pow)).toBeGreaterThanOrEqual(6);
  });

  it('merges reads from several relays, dropping forgeries and duplicates', async () => {
    const a = newIdentity(random);
    const e1 = postEvent(a, '', 'one', 1765000000);
    const e2 = postEvent(a, '', 'two', 1765000001);
    const forged = { ...e1, id: e1.id, content: 'forged' };
    const fetchImpl = (async (url: string) => ok({ data: url.startsWith('http://x') ? [e1, forged] : [e1, e2] })) as unknown as typeof fetch;
    const pool = new RelayPool(() => [{ url: 'http://x' }, { url: 'http://y' }], fetchImpl);
    const got = await pool.events('/v1/relay/explore');
    expect(got.map((e) => e.content)).toEqual(['two', 'one']);
  });
});
