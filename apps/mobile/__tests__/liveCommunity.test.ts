// Live: the app's community code against two coordinators that share
// nothing but the network key (separate databases), linked only by libp2p.
// Enabled when LIVE_COMMUNITY_A and LIVE_COMMUNITY_B are set.
import { randomBytes } from 'crypto';
import { ApiClient, MemoryTokenStore } from '../src/core/api';
import { CommunityIdentity, parsePost } from '../src/core/community';
import { CommunityClient, IdentityStore } from '../src/core/communityClient';

const A = process.env.LIVE_COMMUNITY_A;
const B = process.env.LIVE_COMMUNITY_B;
const live = A && B ? describe : describe.skip;
const random = (n: number) => new Uint8Array(randomBytes(n));

function memoryStore(): IdentityStore {
  let id: CommunityIdentity | null = null;
  return { load: async () => id, save: async (x) => { id = x; } };
}

async function member(base: string, name: string) {
  const api = new ApiClient({ baseUrl: base, tokens: new MemoryTokenStore() });
  await api.register(`community-${name.toLowerCase()}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.test`, 'community-live-pass', name);
  const me = await api.me();
  const client = new CommunityClient(api, memoryStore(), random);
  await client.ensureReady(me.id, name);
  return { api, client, me };
}

async function until<T>(what: string, f: () => Promise<T | undefined | false>, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

live('community across two independent coordinators', () => {
  jest.setTimeout(120_000);

  it('posts, replies, encrypted DMs and deletions travel between relays', async () => {
    const sa = await new ApiClient({ baseUrl: A!, tokens: new MemoryTokenStore() }).networkInfo();
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ relays: { a: A, b: B, network_key: sa.coordinator_public_key.slice(0, 12) } }));
    const ada = await member(A!, 'Ada');   // account exists only on A
    const bo = await member(B!, 'Bo');     // account exists only on B
    const channel = `live-${Date.now().toString(36)}`;

    // A post made on A appears on B.
    const hello = await ada.client.post(channel, 'Hello from relay A 👋');
    const seenOnB = await until('post on B', async () => (await bo.client.posts(channel)).find((p) => p.event.id === hello.id));
    expect(seenOnB.author.profile?.name).toBe('Ada');

    // A reply made on B appears on A, threaded.
    const reply = await bo.client.post(channel, 'Hi Ada, this is Bo on relay B', hello.id);
    const replyOnA = await until('reply on A', async () => (await ada.client.posts(channel)).find((p) => p.event.id === reply.id));
    expect(replyOnA.event.reply_to).toBe(hello.id);

    // Bo finds Ada (profile replicated) and sends an encrypted DM from B.
    const people = await until('Ada visible on B', async () => { const r = await bo.client.searchPeople('Ada'); return r.find((p) => p.pubkey === ada.client.identity!.pubkey); });
    await bo.client.sendDM(people.pubkey, 'Private: the meetup is at 6pm');
    const conv = await until('DM on A', async () => {
      await ada.client.syncDMs();
      return (await ada.client.conversations()).find((x) => x.peer.pubkey === bo.client.identity!.pubkey);
    });
    expect(conv.messages[0].text).toBe('Private: the meetup is at 6pm');
    // Ada answers from A; Bo reads it on B.
    await ada.client.sendDM(bo.client.identity!.pubkey, 'See you there');
    const back = await until('reply DM on B', async () => {
      await bo.client.syncDMs();
      const x = (await bo.client.conversations()).find((c) => c.peer.pubkey === ada.client.identity!.pubkey);
      return x && x.messages.length === 2 ? x : undefined;
    });
    expect(back.messages.map((m) => [m.mine, m.text])).toEqual([[true, 'Private: the meetup is at 6pm'], [false, 'See you there']]);

    // Relays hold only ciphertext.
    const raw = await bo.api.communityDMs(0);
    expect(raw.data.every((e) => !e.content.includes('meetup') && !e.content.includes('See you'))).toBe(true);

    // Ada deletes her post on A; it disappears on B.
    await ada.client.deletePost(hello.id);
    await until('deletion on B', async () => !(await bo.client.posts(channel)).some((p) => p.event.id === hello.id));

    // A photo posted on A is shown on B: B's relay fetches it from A by hash.
    const photo = new Uint8Array(randomBytes(200_000)); // stands in for a JPEG
    const pic = await ada.client.post(channel, 'A photo from relay A', undefined, [photo]);
    const picOnB = await until('photo post on B', async () => (await bo.client.posts(channel)).find((p) => p.event.id === pic.id));
    const hash = parsePost(picOnB.event.content).images[0];
    const fetched = await until('photo bytes on B', async () => { try { return await bo.client.postImage(hash); } catch { return undefined; } });
    expect(Buffer.from(fetched).equals(Buffer.from(photo))).toBe(true);

    // A photo in a DM from B: the relays only ever hold ciphertext.
    const secret = new TextEncoder().encode('PRIVATE-PHOTO-BYTES '.repeat(500));
    await bo.client.sendDM(ada.client.identity!.pubkey, 'photo for you', [secret]);
    const withPhoto = await until('DM photo on A', async () => {
      await ada.client.syncDMs();
      const x = (await ada.client.conversations()).find((c) => c.peer.pubkey === bo.client.identity!.pubkey);
      return x?.messages.find((m) => m.images.length === 1);
    });
    const blobOnRelay = await bo.api.communityBlob(withPhoto.images[0].blob);
    expect(Buffer.from(blobOnRelay.data, 'base64url').includes(Buffer.from('PRIVATE-PHOTO'))).toBe(false);
    const opened = await until('DM photo decrypted on A', async () => { try { return await ada.client.dmImage(withPhoto.images[0]); } catch { return undefined; } });
    expect(new TextDecoder().decode(opened)).toBe(new TextDecoder().decode(secret));

    // Ada backs up her keys, then "moves to a new phone" (empty key store)
    // and restores them: the same identity, able to read the old DM.
    await ada.client.backUp('ada correct horse battery staple');
    const newPhone = new CommunityClient(ada.api, memoryStore(), random);
    await expect(newPhone.restore('wrong passphrase here')).rejects.toThrow('Wrong passphrase.');
    const restored = await newPhone.restore('ada correct horse battery staple');
    expect(restored.pubkey).toBe(ada.client.identity!.pubkey);
    await newPhone.ensureReady(ada.me.id, 'Ada');
    await newPhone.syncDMs();
    const again = (await newPhone.conversations()).find((c) => c.peer.pubkey === bo.client.identity!.pubkey);
    expect(again?.messages.some((m) => m.text === 'Private: the meetup is at 6pm')).toBe(true);

    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ live_media: { photo_bytes_on_b: fetched.length, dm_photo_relay_ciphertext_only: true, restored_same_key: true } }));
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ live_community: { channel, post_on_b: seenOnB.event.content, reply_on_a: replyOnA.event.content,
      dm_on_a: conv.messages[0].text, dm_on_b: back.messages[1].text, deletion_reached_b: true } }));
  });
});
