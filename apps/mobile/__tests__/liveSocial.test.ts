// Live: the social features across a coordinator and an independent relay
// (cmd/relay: no network key, no accounts) that federate over libp2p.
// Ada has an account on the coordinator; Bo has no account anywhere and
// talks only to the independent relay, publishing with proof of work.
// Enabled when LIVE_COORDINATOR and LIVE_RELAY are set.
import { randomBytes } from 'crypto';
import { ApiClient, MemoryTokenStore } from '../src/core/api';
import { CommunityIdentity, newIdentity, profileEvent } from '../src/core/community';
import { CommunityClient, IdentityStore } from '../src/core/communityClient';
import { RelayPool } from '../src/core/relays';
import { SocialClient } from '../src/core/socialClient';

const COORD = process.env.LIVE_COORDINATOR;
const RELAY = process.env.LIVE_RELAY;
const live = COORD && RELAY ? describe : describe.skip;
const random = (n: number) => new Uint8Array(randomBytes(n));
const log = (x: unknown) => console.log(JSON.stringify(x)); // eslint-disable-line no-console

async function until<T>(what: string, f: () => Promise<T | undefined | false | null>, ms = 45_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f().catch(() => undefined);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 700));
  }
}

live('social network across a coordinator and an independent relay', () => {
  jest.setTimeout(240_000);

  it('follows, timeline, photos, likes, reposts, stories, Discover matches and encrypted groups', async () => {
    // Ada: account on the coordinator, publishing to both relays.
    const api = new ApiClient({ baseUrl: COORD!, tokens: new MemoryTokenStore() });
    await api.register(`social-ada-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.test`, 'social-live-pass', 'Ada');
    const me = await api.me();
    let adaId: CommunityIdentity | null = null;
    const store: IdentityStore = { load: async () => adaId, save: async (x) => { adaId = x; } };
    const community = new CommunityClient(api, store, random);
    await community.ensureReady(me.id, 'Ada');
    const ada = new SocialClient(new RelayPool(() => [{ url: COORD!, token: () => api.accessToken() }, { url: RELAY! }]), () => community.identity!, random);

    // Bo: no account; only the independent relay.
    const boId = newIdentity(random);
    const boPool = new RelayPool(() => [{ url: RELAY! }]);
    const bo = new SocialClient(boPool, () => boId, random);
    let t = Date.now();
    await boPool.publish(profileEvent(boId, 'Bo', 'no account anywhere', Math.floor(Date.now() / 1000)));
    log({ step: 'bo profile published with proof of work', pow_bits: (await boPool.info(RELAY!)).pow_bits, ms: Date.now() - t });

    // Bo follows Ada; Ada posts a photo with a hashtag on her timeline.
    await until('Ada visible to Bo', async () => { await bo.loadProfiles([ada.me], true); return bo.author(ada.me).profile; });
    await bo.setFollowing(ada.me, true);
    const photo = new Uint8Array(randomBytes(40_000));
    t = Date.now();
    const post = await ada.post(`Hello decentralised world #collective${Date.now() % 1000}`, [photo]);
    log({ step: 'ada posted a photo to both relays', ms: Date.now() - t });
    const tag = post.content.match(/#(\w+)/)![1];

    const onBo = await until('post in Bo\'s home timeline', async () => (await bo.home()).find((i) => i.event.id === post.id));
    expect(onBo.author.profile?.name).toBe('Ada');
    expect(await bo.image(post.content.match(/\{\{image:([0-9a-f]{64})\}\}/)![1])).toEqual(photo);
    await until('hashtag on the relay', async () => (await bo.tagged(tag)).some((i) => i.event.id === post.id));
    log({ step: 'post, photo and hashtag reached Bo through the independent relay' });

    // Likes, reposts, replies.
    await bo.like(post.id);
    await bo.repost(post.id, 'worth a look');
    const reply = await bo.post('Hi Ada!', [], post.id);
    const st = await until('Ada sees Bo\'s like, repost and reply', async () => {
      const s = (await ada.stats([post.id])).get(post.id)!;
      return s.reactions['❤️'] === 1 && s.reposts === 1 && s.replies === 1 ? s : null;
    });
    expect(st.reposts).toBe(1);
    expect((await ada.replies(post.id)).map((r) => r.event.id)).toContain(reply.id);
    const followers = await until('follower count', async () => { const f = await ada.followers(ada.me); return f.followers >= 1 ? f : null; });
    log({ step: 'likes/reposts/replies/follows counted', stats: st, followers: followers.followers });

    // Stories.
    const story = await ada.postStory('Sunset at the lake', new Uint8Array(randomBytes(20_000)));
    const groups = await until('Bo sees Ada\'s story', async () => {
      const g = await bo.stories();
      return g.find((x) => x.author.pubkey === ada.me && x.stories.some((s) => s.id === story.id));
    });
    expect(groups.author.profile?.name).toBe('Ada');
    log({ step: 'story visible for 24 hours' });

    // Discover: both opt in; a like each way is a match, visible only to the two of them.
    await ada.setDiscover({ intent: 'friends', bio: 'climbing and tea', interests: ['climbing'] });
    await bo.setDiscover({ intent: 'friends', bio: 'board games' });
    const card = await until('Bo finds Ada in Discover', async () => (await bo.discover('friends')).find((c) => c.author.pubkey === ada.me));
    expect(card.card.bio).toBe('climbing and tea');
    expect(await bo.likePerson(ada.me)).toBe(false);
    await until('Bo visible to Ada in Discover', async () => (await ada.discover('friends')).find((c) => c.author.pubkey === bo.me));
    await ada.likePerson(bo.me);
    await until('match on Ada\'s side', async () => { await ada.syncInbox(); return (await ada.matches()).some((m) => m.pubkey === bo.me); });
    await until('match on Bo\'s side', async () => { await bo.syncInbox(); return (await bo.matches()).some((m) => m.pubkey === ada.me); });
    log({ step: 'Discover match on both phones (likes sealed in encrypted DMs)' });

    // Encrypted group: key sent in DMs; relays carry ciphertext.
    const g = await ada.createGroup('Climbing crew', [bo.me]);
    await ada.sendToGroup(g, 'Saturday at 10?');
    const bosGroup = await until('Bo receives the group key', async () => { await bo.syncInbox(); return (await bo.groups()).find((x) => x.invite.group === g.invite.group); });
    expect(bosGroup.invite.name).toBe('Climbing crew');
    const msgs = await until('Bo reads the group message', async () => { const m = await bo.groupMessages(bosGroup); return m.find((x) => x.text === 'Saturday at 10?') ? m : null; });
    expect(msgs.find((x) => x.text === 'Saturday at 10?')!.from.profile?.name).toBe('Ada');
    await bo.sendToGroup(bosGroup, 'Yes! 🧗');
    await until('Ada reads Bo\'s reply', async () => (await ada.groupMessages(g)).find((x) => x.text === 'Yes! 🧗'));
    const raw = await fetch(`${COORD}/v1/relay/groups/${g.invite.group}`).then((r) => r.json() as Promise<{ data: { content: string }[] }>);
    expect(raw.data.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(raw)).not.toContain('Saturday');
    log({ step: 'encrypted group chat works both ways; relays hold ciphertext only', relay_messages: raw.data.length });
  });
});
