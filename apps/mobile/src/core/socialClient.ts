// Social client: home timeline, explore and hashtags, likes and reposts,
// stories, profile grids, encrypted groups and Discover matches, over a
// pool of relays (relays.ts). Platform-free; everything read is verified.
//
// Group keys and Discover likes travel inside end-to-end encrypted DMs, so
// this phone keeps no extra secrets: the state is rebuilt from the inbox
// (including the DMs this phone sent, which it can also decrypt), and a
// restored key backup brings groups and matches back.
import {
  CHANNEL_RE, CommunityEvent, CommunityIdentity, Discover, DmImage, GroupInvite, Profile, RandomBytes, decryptBlob, decryptDmPayload, deleteEvent,
  dmPeer, encryptBlob, parsePost, parseProfile, postContent, postEvent, profileEvent, sealDm,
} from './community';
import { RelayPool } from './relays';
import { DeviceState, DeviceStore, PrekeyTarget, isDmV2, liveTargets, newDevice, openDmV2, prekeyEvent, rotate, sealDmV2 } from './forwardSecrecy';
import { Listing, MarketCategory, MarketItem, listingEvent, parseListing } from './market';
import { Board, Outcome, Prediction, PredictCategory, Side, betEvent, buildBoard, buyEvent, predictionEvent, resolveEvent, seasonOf, sellEvent } from './predict';
import {
  GroupMessage, followEvent, groupMessageEvent, matches, newGroup, openGroupMessage, reactionEvent, rekeyGroup, repostEvent, storyEvent, storyLive,
} from './social';

export interface Author { pubkey: string; profile: Profile | null }

export interface Stats { reactions: Record<string, number>; reposts: number; replies: number; my_reaction?: string; my_repost?: string }

export interface FeedItem {
  event: CommunityEvent;
  author: Author;
  /** For a repost: the post it shares (when a relay still has it). */
  original?: { event: CommunityEvent; author: Author };
  mine: boolean;
}

export interface StoryGroup { author: Author; stories: CommunityEvent[] }

export interface Group { invite: GroupInvite; keys: Map<number, string>; creator: string }

export interface GroupChatMessage { id: string; from: Author; at: number; text: string | null; images: DmImage[]; mine: boolean }

export interface DiscoverCard { author: Author; card: Discover }

/**
 * fs: sent forward secret (v2). locked: a v2 message this device can't open
 * (sent before it was added, or after it deleted the key), text is empty.
 */
export interface ChatMessage { id: string; at: number; text: string; images: DmImage[]; mine: boolean; fs: boolean; locked?: boolean }

/** One of this account's devices, from its published prekey. */
export interface Device { device: string; event: string; since: number; thisDevice: boolean }

export interface Conversation { peer: Author; messages: ChatMessage[]; lastAt: number }

const nowSec = () => Math.floor(Date.now() / 1000);
const EMPTY_STATS: Stats = { reactions: {}, reposts: 0, replies: 0 };
const q = encodeURIComponent;

const extrasOf = (p: Profile | null | undefined) => ({ interests: p?.interests, bot: p?.bot, wallet: p?.wallet, wallet_base: p?.wallet_base });

export class SocialClient {
  private profiles = new Map<string, Profile | null>();
  private inboxEvents = new Map<string, CommunityEvent>();
  private following: string[] | null = null;
  private passed = new Set<string>();
  blocked = new Set<string>();

  private deviceState: DeviceState | null = null;
  private devicePublished = false;

  /** device: where this device keeps its message keys; without one, messages are sent the older (v1) way. */
  constructor(readonly pool: RelayPool, private identity: () => CommunityIdentity, private random: RandomBytes, private device?: DeviceStore) {}

  // -------------------------------------------------------------- this device's message keys

  /** Loads this device's prekeys, makes the day's new one if due, and publishes it. */
  async ensureDevice(): Promise<DeviceState | null> {
    if (!this.device) return null;
    const st = this.deviceState ?? this.device.load() ?? newDevice(this.random);
    this.deviceState = st;
    const k = rotate(st, nowSec(), this.random);
    this.device.save(st);
    if (k && !this.devicePublished) {
      this.devicePublished = true;
      try {
        const ev = prekeyEvent(this.identity(), st.device, k);
        await this.pool.publish(ev);
        k.event = ev.id;
        this.device.save(st);
      } finally {
        this.devicePublished = false;
      }
    }
    return st;
  }

  private async prekeysOf(pubkey: string): Promise<PrekeyTarget[]> {
    return liveTargets(await this.pool.events(`/v1/relay/prekeys/${q(pubkey)}`).catch(() => []), pubkey, nowSec());
  }

  /** This account's devices that can receive forward-secret messages. */
  async devices(): Promise<Device[]> {
    const st = await this.ensureDevice();
    return (await this.prekeysOf(this.me)).map((t) => ({ device: t.device, event: t.event, since: t.created, thisDevice: t.device === st?.device }));
  }

  /** Stops new messages going to a lost device (what it already has stays on it). */
  async removeDevice(d: Device): Promise<void> {
    if (d.thisDevice) throw new Error('Log out on this device instead.');
    await this.pool.publish(deleteEvent(this.identity(), d.event, nowSec()));
  }

  get me(): string {
    return this.identity().pubkey;
  }

  // -------------------------------------------------------------- people

  async loadProfiles(pubkeys: string[], refresh = false): Promise<void> {
    const missing = [...new Set(pubkeys)].filter((k) => refresh || !this.profiles.has(k));
    for (let i = 0; i < missing.length; i += 100) {
      const batch = missing.slice(i, i + 100);
      const evs = await this.pool.events(`/v1/relay/profiles?pubkeys=${batch.map(q).join(',')}`);
      for (const k of batch) this.profiles.set(k, null);
      // events() is newest first: keep the first valid profile per key.
      const done = new Set<string>();
      for (const e of evs) {
        if (done.has(e.pubkey) || !batch.includes(e.pubkey)) continue;
        const p = parseProfile(e);
        if (p) { this.profiles.set(e.pubkey, p); done.add(e.pubkey); }
      }
    }
  }

  author(pubkey: string): Author {
    return { pubkey, profile: this.profiles.get(pubkey) ?? null };
  }

  /** Publishes your name and about, keeping any Discover card. */
  async setProfile(name: string, about: string): Promise<void> {
    if (!name.trim()) throw new Error('Choose a name.');
    await this.loadProfiles([this.me], true);
    const cur = this.profiles.get(this.me);
    const ev = profileEvent(this.identity(), name, about, nowSec(), cur?.discover, extrasOf(cur));
    await this.pool.publish(ev);
    this.profiles.set(this.me, parseProfile(ev));
  }

  /** Publishes the profile with (or without) a Discover card. */
  async setDiscover(card: Discover | null): Promise<void> {
    await this.loadProfiles([this.me], true);
    const cur = this.profiles.get(this.me);
    const ev = profileEvent(this.identity(), cur?.name ?? 'Member', cur?.about ?? '', nowSec(), card ?? undefined, extrasOf(cur));
    await this.pool.publish(ev);
    this.profiles.set(this.me, parseProfile(ev));
  }

  /** Publishes the profile with new interests (topics for the For you feed). */
  async setInterests(interests: string[]): Promise<void> {
    await this.updateExtras({ interests });
  }

  /** Publishes (or with null removes) the Solana address people can pay. */
  async setWallet(address: string | null): Promise<void> {
    await this.updateExtras({ wallet: address ?? undefined });
  }

  /** Publishes (or with null removes) the Base address people can pay and tip in USDC or ETH. */
  async setBaseWallet(address: string | null): Promise<void> {
    await this.updateExtras({ wallet_base: address ?? undefined });
  }

  private async updateExtras(change: Partial<Pick<Profile, 'interests' | 'wallet' | 'wallet_base'>>): Promise<void> {
    await this.loadProfiles([this.me], true);
    const cur = this.profiles.get(this.me);
    const ev = profileEvent(this.identity(), cur?.name ?? 'Member', cur?.about ?? '', nowSec(), cur?.discover, { ...extrasOf(cur), ...change });
    await this.pool.publish(ev);
    this.profiles.set(this.me, parseProfile(ev));
  }

  // -------------------------------------------------------------- for you

  /** Posts tagged with the person's interests, newest first, plus posts from people they follow. */
  async forYou(): Promise<FeedItem[]> {
    await this.loadProfiles([this.me]);
    const interests = this.profiles.get(this.me)?.interests ?? [];
    if (!interests.length) return this.explore();
    const lists = await Promise.allSettled([this.home(), ...interests.slice(0, 8).map((t) => this.tagged(t))]);
    const seen = new Map<string, FeedItem>();
    for (const r of lists) if (r.status === 'fulfilled') for (const i of r.value) if (!seen.has(i.event.id)) seen.set(i.event.id, i);
    return [...seen.values()].sort((a, b) => b.event.created_at - a.event.created_at).slice(0, 100);
  }

  // -------------------------------------------------------------- spaces

  /**
   * Spaces are open topic channels: anyone can start one by posting in it,
   * and every relay lists the ones active on it. Merged across relays, the
   * busiest first. No one owns a space or can close it.
   */
  async spaces(): Promise<{ name: string; posts: number; last: number }[]> {
    const out = new Map<string, { name: string; posts: number; last: number }>();
    for (const r of await this.pool.gather<{ data: { name: string; posts_30d: number; last_post_at: number }[] }>('/v1/relay/channels')) {
      for (const c of r.data ?? []) {
        if (!c.name || !CHANNEL_RE.test(c.name)) continue;
        const cur = out.get(c.name) ?? { name: c.name, posts: 0, last: 0 };
        cur.posts = Math.max(cur.posts, c.posts_30d ?? 0); // relays share posts, so the largest count is the closest
        cur.last = Math.max(cur.last, c.last_post_at ?? 0);
        out.set(c.name, cur);
      }
    }
    return [...out.values()].sort((a, b) => b.posts - a.posts || b.last - a.last || a.name.localeCompare(b.name));
  }

  async spacePosts(name: string, before?: number): Promise<FeedItem[]> {
    const evs = await this.pool.events(`/v1/relay/channels/${q(name)}/posts${before ? `?before=${before}` : ''}`);
    return this.toItems(evs.filter((e) => e.kind === 'post' && e.channel === name && !e.reply_to));
  }

  async postToSpace(name: string, text: string, images: Uint8Array[] = []): Promise<CommunityEvent> {
    const ev = postEvent(this.identity(), name, postContent(text, await this.uploadPublic(images)), nowSec());
    await this.pool.publish(ev);
    return ev;
  }

  // --------------------------------------------------------- predictions

  /**
   * This season's predictions, bets and answers from every relay, replayed
   * into odds, balances and the leaderboard on this device (predict.ts).
   * Points only: nothing here involves money.
   */
  async predictions(seasonAt = nowSec()): Promise<Board> {
    // Questions asked late last month can still take bets this month.
    const since = seasonOf(seasonAt).start - 31 * 86400;
    const evs = await this.pool.events(`/v1/relay/predictions?since=${since}`);
    const board = buildBoard(evs, nowSec(), seasonAt);
    await this.loadProfiles([...new Set([...board.markets.map((m) => m.event.pubkey), ...board.ranking.slice(0, 50).map((p) => p.pubkey)])]);
    return board;
  }

  async ask(category: PredictCategory, p: Prediction): Promise<CommunityEvent> {
    const ev = predictionEvent(this.identity(), category, p, nowSec());
    await this.pool.publish(ev);
    return ev;
  }

  async bet(predictionId: string, side: Side, points: number): Promise<CommunityEvent> {
    const ev = betEvent(this.identity(), predictionId, side, points, nowSec());
    await this.pool.publish(ev);
    return ev;
  }

  /** Buys shares of a side for points (market-maker questions); minShares in millionths. */
  async buyShares(predictionId: string, side: Side, points: number, minShares: number): Promise<CommunityEvent> {
    const ev = buyEvent(this.identity(), predictionId, side, points, minShares, nowSec());
    await this.pool.publish(ev);
    return ev;
  }

  /** Sells shares (millionths) back for at least minPoints (millionths). */
  async sellShares(predictionId: string, side: Side, shares: number, minPoints: number): Promise<CommunityEvent> {
    const ev = sellEvent(this.identity(), predictionId, side, shares, minPoints, nowSec());
    await this.pool.publish(ev);
    return ev;
  }

  /** Answers one of this account's own questions (after it closes). */
  async answer(predictionId: string, outcome: Outcome, evidence: string): Promise<CommunityEvent> {
    const ev = resolveEvent(this.identity(), predictionId, outcome, evidence, nowSec());
    await this.pool.publish(ev);
    return ev;
  }

  // -------------------------------------------------------------- market

  /** Listings across relays, optionally in one category or matching text. */
  async market(category?: MarketCategory, search?: string, before?: number): Promise<(MarketItem & { seller: Author })[]> {
    const params = new URLSearchParams();
    if (category) params.set('category', category);
    if (search?.trim()) params.set('q', search.trim().slice(0, 100));
    if (before) params.set('before', String(before));
    const qs = params.toString();
    const items = (await this.pool.events(`/v1/relay/market${qs ? `?${qs}` : ''}`)).map(parseListing).filter((x): x is MarketItem => !!x);
    await this.loadProfiles([...new Set(items.map((i) => i.event.pubkey))]);
    return items.map((i) => ({ ...i, seller: this.author(i.event.pubkey) }));
  }

  /** Lists something for sale, uploading its photos first. */
  async sell(category: MarketCategory, listing: Omit<Listing, 'images'>, photos: Uint8Array[] = []): Promise<CommunityEvent> {
    const images = await this.uploadPublic(photos.slice(0, 4));
    const ev = listingEvent(this.identity(), category, { ...listing, images }, nowSec());
    await this.pool.publish(ev);
    return ev;
  }

  /** Opens an encrypted conversation with a seller about a listing. */
  async askSeller(item: MarketItem, text: string): Promise<void> {
    await this.sendMessage(item.event.pubkey, `About “${item.listing.title}”: ${text}`, []);
  }

  // -------------------------------------------------------------- follows

  /** Who this key follows: the newest signed follow list any relay has. */
  async myFollowing(refresh = false): Promise<string[]> {
    if (this.following && !refresh) return this.following;
    const evs = (await this.pool.events(`/v1/relay/follows/${q(this.me)}/list`)).filter((e) => e.kind === 'follow' && e.pubkey === this.me);
    let list: string[] = [];
    if (evs.length) {
      try { list = (JSON.parse(evs[0].content) as string[]).filter((k) => typeof k === 'string'); } catch { /* keep empty */ }
    }
    this.following = list;
    return list;
  }

  async setFollowing(pubkey: string, follow: boolean): Promise<string[]> {
    const cur = await this.myFollowing(true);
    const next = follow ? [...new Set([...cur, pubkey])] : cur.filter((k) => k !== pubkey);
    await this.pool.publish(followEvent(this.identity(), next, nowSec()));
    this.following = next;
    return next;
  }

  /** Follower count (largest any relay reports; relays only know what reached them). */
  async followers(pubkey: string): Promise<{ following: number; followers: number }> {
    const rs = await this.pool.gather<{ following: string[]; followers: number }>(`/v1/relay/follows/${q(pubkey)}`);
    return { following: Math.max(0, ...rs.map((r) => r.following.length)), followers: Math.max(0, ...rs.map((r) => r.followers)) };
  }

  // -------------------------------------------------------------- timelines

  private async toItems(evs: CommunityEvent[]): Promise<FeedItem[]> {
    evs = evs.filter((e) => (e.kind === 'post' || e.kind === 'repost') && !this.blocked.has(e.pubkey));
    const targets = [...new Set(evs.filter((e) => e.kind === 'repost' && e.reply_to).map((e) => e.reply_to!))];
    const originals = new Map<string, CommunityEvent>();
    for (let i = 0; i < targets.length; i += 100) {
      for (const e of await this.pool.events(`/v1/relay/events?ids=${targets.slice(i, i + 100).join(',')}`)) {
        if (e.kind === 'post') originals.set(e.id, e);
      }
    }
    await this.loadProfiles([...evs.map((e) => e.pubkey), ...[...originals.values()].map((e) => e.pubkey)]);
    const items: FeedItem[] = [];
    for (const e of evs) {
      const item: FeedItem = { event: e, author: this.author(e.pubkey), mine: e.pubkey === this.me };
      if (e.kind === 'repost') {
        const o = originals.get(e.reply_to!);
        if (!o || this.blocked.has(o.pubkey)) continue;
        item.original = { event: o, author: this.author(o.pubkey) };
      }
      items.push(item);
    }
    return items;
  }

  /** Posts and reposts from the people you follow, and yours. */
  async home(before?: number): Promise<FeedItem[]> {
    const authors = [this.me, ...(await this.myFollowing())];
    return this.toItems(await this.pool.events(`/v1/relay/feed?authors=${authors.map(q).join(',')}${before ? `&before=${before}` : ''}`));
  }

  /** The newest public posts from everyone the relays know. */
  async explore(before?: number): Promise<FeedItem[]> {
    return this.toItems(await this.pool.events(`/v1/relay/explore${before ? `?before=${before}` : ''}`));
  }

  async tagged(tag: string, before?: number): Promise<FeedItem[]> {
    return this.toItems(await this.pool.events(`/v1/relay/tags/${q(tag.toLowerCase().replace(/^#/, ''))}${before ? `?before=${before}` : ''}`));
  }

  /** Hashtags most used in the last day, merged across relays. */
  async trending(): Promise<{ tag: string; posts: number }[]> {
    const best = new Map<string, number>();
    for (const r of await this.pool.gather<{ data: { tag: string; posts: number }[] }>('/v1/relay/tags')) {
      for (const t of r.data ?? []) best.set(t.tag, Math.max(best.get(t.tag) ?? 0, t.posts));
    }
    return [...best.entries()].map(([tag, posts]) => ({ tag, posts })).sort((a, b) => b.posts - a.posts).slice(0, 20);
  }

  /** Someone's posts (for their profile grid and timeline). */
  async postsBy(pubkey: string, before?: number): Promise<FeedItem[]> {
    return this.toItems(await this.pool.events(`/v1/relay/feed?authors=${q(pubkey)}${before ? `&before=${before}` : ''}`));
  }

  /** One post by id (a repost resolves to its original), or null if no relay has it. */
  async postById(eventId: string): Promise<FeedItem | null> {
    if (!/^[0-9a-f]{64}$/.test(eventId)) return null;
    const evs = (await this.pool.events(`/v1/relay/events?ids=${eventId}`)).filter((e) => e.id === eventId);
    return (await this.toItems(evs))[0] ?? null;
  }

  async replies(eventId: string): Promise<FeedItem[]> {
    const evs = (await this.pool.events(`/v1/relay/events/${eventId}/replies`)).filter((e) => e.reply_to === eventId);
    return (await this.toItems(evs)).reverse();
  }

  /**
   * Counts per event. Relays only count what reached them, so for each
   * event the most complete answer (largest total) is used.
   */
  async stats(ids: string[]): Promise<Map<string, Stats>> {
    const out = new Map<string, Stats>();
    if (!ids.length) return out;
    const total = (s: Stats) => s.reposts + s.replies + Object.values(s.reactions).reduce((a, b) => a + b, 0);
    for (let i = 0; i < ids.length; i += 100) {
      const rs = await this.pool.gather<{ data: Record<string, Stats> }>(`/v1/relay/stats?ids=${ids.slice(i, i + 100).join(',')}&viewer=${q(this.me)}`);
      for (const r of rs) {
        for (const [id, s] of Object.entries(r.data ?? {})) {
          const cur = out.get(id);
          const mine = { my_reaction: s.my_reaction ?? cur?.my_reaction, my_repost: s.my_repost ?? cur?.my_repost };
          out.set(id, !cur || total(s) > total(cur) ? { ...s, ...mine } : { ...cur, ...mine });
        }
      }
    }
    for (const id of ids) if (!out.has(id)) out.set(id, { ...EMPTY_STATS, reactions: {} });
    return out;
  }

  // -------------------------------------------------------------- posting

  private async uploadPublic(images: Uint8Array[]): Promise<string[]> {
    const hashes: string[] = [];
    for (const img of images) hashes.push(await this.pool.upload(this.identity(), img));
    return hashes;
  }

  /** A post on your own timeline (or a reply to any post). */
  async post(text: string, images: Uint8Array[] = [], replyTo?: string): Promise<CommunityEvent> {
    const ev = postEvent(this.identity(), '', postContent(text, await this.uploadPublic(images)), nowSec(), replyTo);
    await this.pool.publish(ev);
    return ev;
  }

  async like(eventId: string, emoji = '❤️'): Promise<CommunityEvent> {
    const ev = reactionEvent(this.identity(), eventId, emoji, nowSec());
    await this.pool.publish(ev);
    return ev;
  }

  async repost(eventId: string, quote = ''): Promise<CommunityEvent> {
    const ev = repostEvent(this.identity(), eventId, quote, nowSec());
    await this.pool.publish(ev);
    return ev;
  }

  /** Deletes one of your events (a post, a like, a repost, a story). */
  async remove(eventId: string): Promise<void> {
    await this.pool.publish(deleteEvent(this.identity(), eventId, nowSec()));
  }

  /** Uploads a public photo (for a Discover card) and returns its hash. */
  uploadPhoto(bytes: Uint8Array): Promise<string> {
    return this.pool.upload(this.identity(), bytes);
  }

  image(hash: string): Promise<Uint8Array> {
    return this.pool.blob(hash);
  }

  // -------------------------------------------------------------- stories

  async postStory(text: string, image: Uint8Array | null): Promise<CommunityEvent> {
    const hash = image ? (await this.uploadPublic([image]))[0] : null;
    const ev = storyEvent(this.identity(), text, hash, nowSec());
    await this.pool.publish(ev);
    return ev;
  }

  /** Live stories from you and the people you follow, grouped by person (yours first). */
  async stories(): Promise<StoryGroup[]> {
    const authors = [this.me, ...(await this.myFollowing())];
    const now = nowSec();
    const evs = (await this.pool.events(`/v1/relay/stories?authors=${authors.map(q).join(',')}`))
      .filter((e) => storyLive(e, now) && !this.blocked.has(e.pubkey));
    await this.loadProfiles(evs.map((e) => e.pubkey));
    const by = new Map<string, CommunityEvent[]>();
    for (const e of [...evs].reverse()) by.set(e.pubkey, [...(by.get(e.pubkey) ?? []), e]);
    return [...by.entries()]
      .map(([k, stories]) => ({ author: this.author(k), stories }))
      .sort((a, b) => (a.author.pubkey === this.me ? -1 : b.author.pubkey === this.me ? 1 : b.stories[b.stories.length - 1].created_at - a.stories[a.stories.length - 1].created_at));
  }

  static storyParts(e: CommunityEvent) {
    return parsePost(e.content);
  }

  // -------------------------------------------------------------- inbox (likes and group keys)

  /** Pulls new DMs from every relay. */
  async syncInbox(): Promise<void> {
    for (const e of await this.pool.inbox(this.identity())) this.inboxEvents.set(e.id, e);
  }

  /** Inbox DMs with their decrypted payloads (p is null for a v2 message this device can't open). */
  private async payloads() {
    const id = this.identity();
    const evs = [...this.inboxEvents.values()];
    await this.loadProfiles(evs.map((e) => dmPeer(id, e)));
    const st = await this.ensureDevice().catch(() => this.deviceState);
    const out: { e: CommunityEvent; p: ReturnType<typeof decryptDmPayload>; peer: string; mine: boolean; fs: boolean }[] = [];
    for (const e of evs) {
      const fs = isDmV2(e);
      let p = null;
      if (fs) {
        p = this.device?.cached(e.id) ?? (st ? openDmV2(id, e, st) : null);
        if (p && this.device && !this.device.cached(e.id)) this.device.cache(e.id, p);
      } else {
        const peer = this.profiles.get(dmPeer(id, e));
        p = peer ? decryptDmPayload(id, e, peer.x25519) : null;
      }
      if (p || fs) out.push({ e, p, peer: dmPeer(id, e), mine: e.pubkey === id.pubkey, fs });
    }
    return out.sort((a, b) => a.e.created_at - b.e.created_at);
  }

  /** A chat message: forward secret when the person has a device with a live prekey and this device keeps keys. */
  private async sendChat(peer: string, payload: Parameters<typeof sealDm>[2]): Promise<CommunityEvent> {
    const st = await this.ensureDevice().catch(() => this.deviceState);
    const theirs = st ? await this.prekeysOf(peer) : [];
    if (!st || !theirs.length) return this.sendPayload(peer, payload);
    const cur = st.keys.reduce((a, k) => (k.created > a.created ? k : a));
    const mine = (await this.prekeysOf(this.me)).filter((t) => t.device !== st.device);
    mine.unshift({ device: st.device, x25519: cur.pub, event: cur.event ?? '', created: cur.created });
    const ev = sealDmV2(this.identity(), peer, theirs, mine, payload, nowSec(), this.random);
    await this.pool.publish(ev);
    this.device!.cache(ev.id, payload);
    this.inboxEvents.set(ev.id, ev);
    return ev;
  }

  private async sendPayload(peer: string, payload: Parameters<typeof sealDm>[2]): Promise<CommunityEvent> {
    await this.loadProfiles([peer]);
    const prof = this.profiles.get(peer);
    if (!prof) throw new Error("This person hasn't published an encryption key yet.");
    const ev = sealDm(this.identity(), { pubkey: peer, x25519: prof.x25519 }, payload, nowSec(), this.random);
    await this.pool.publish(ev);
    this.inboxEvents.set(ev.id, ev);
    return ev;
  }

  // -------------------------------------------------------------- direct messages

  /** Encrypted conversations, most recent first (likes and group keys aren't messages). */
  async conversations(): Promise<Conversation[]> {
    const by = new Map<string, ChatMessage[]>();
    for (const { e, p, peer, mine, fs } of await this.payloads()) {
      if (this.blocked.has(peer) || (p && !p.text && p.images.length === 0) || p?.link) continue;
      const m: ChatMessage = p ? { id: e.id, at: e.created_at, text: p.text, images: p.images, mine, fs } : { id: e.id, at: e.created_at, text: '', images: [], mine, fs, locked: true };
      by.set(peer, [...(by.get(peer) ?? []), m]);
    }
    return [...by.entries()]
      .map(([peer, messages]) => ({ peer: this.author(peer), messages, lastAt: messages[messages.length - 1].at }))
      .sort((a, b) => b.lastAt - a.lastAt);
  }

  /** Encrypts on this device and sends; photos get their own keys inside the message. */
  async sendMessage(peer: string, text: string, images: Uint8Array[] = []): Promise<CommunityEvent> {
    if (!text.trim() && images.length === 0) throw new Error('Write something first.');
    const refs: DmImage[] = [];
    for (const img of images) {
      const enc = encryptBlob(img, this.random);
      refs.push({ blob: await this.pool.upload(this.identity(), enc.ciphertext), key: enc.key, nonce: enc.nonce });
    }
    return this.sendChat(peer, { text: text.trim(), images: refs });
  }

  /** Finds people by name on the relays. */
  async searchPeople(q: string): Promise<Author[]> {
    const evs = await this.pool.events(`/v1/relay/profiles?q=${encodeURIComponent(q)}`);
    const out: Author[] = [];
    const seen = new Set<string>();
    for (const e of evs) {
      if (seen.has(e.pubkey) || e.pubkey === this.me || this.blocked.has(e.pubkey)) continue;
      const p = parseProfile(e);
      if (!p) continue;
      seen.add(e.pubkey);
      this.profiles.set(e.pubkey, p);
      out.push({ pubkey: e.pubkey, profile: p });
    }
    return out;
  }

  // -------------------------------------------------------------- groups

  /**
   * Your groups, from the invites in your inbox. A later epoch (a re-key
   * after someone was removed) replaces the member list; older keys are
   * kept to read older messages. Only the creator's invites count.
   */
  async groups(): Promise<Group[]> {
    const gs = new Map<string, Group>();
    for (const { e, p } of await this.payloads()) {
      const inv = p?.invite;
      if (!inv) continue;
      let g = gs.get(inv.group);
      if (!g) {
        g = { invite: inv, keys: new Map(), creator: e.pubkey };
        gs.set(inv.group, g);
      }
      if (e.pubkey !== g.creator) continue;
      g.keys.set(inv.epoch, inv.key);
      if (inv.epoch >= g.invite.epoch) g.invite = inv;
    }
    // Groups you were removed from stay readable up to the removal, but are listed only while you're a member.
    return [...gs.values()].filter((g) => g.invite.members.includes(this.me));
  }

  /** Creates a group and sends its key to each member in an encrypted DM. */
  async createGroup(name: string, members: string[]): Promise<Group> {
    const others = [...new Set(members)].filter((m) => m !== this.me);
    if (!others.length) throw new Error('Add at least one person.');
    const inv = newGroup(name, [this.me, ...others], this.random);
    for (const m of others) await this.sendPayload(m, { text: '', images: [], invite: inv });
    // A copy to someone keeps it in our own inbox too; the first DM above suffices.
    return { invite: inv, keys: new Map([[inv.epoch, inv.key]]), creator: this.me };
  }

  /** Removes members by making a new key and sending it to everyone else. */
  async removeFromGroup(g: Group, removed: string[]): Promise<Group> {
    if (g.creator !== this.me) throw new Error('Only the person who made the group can remove members.');
    const next = rekeyGroup(g.invite, removed, this.random);
    const others = next.members.filter((m) => m !== this.me);
    if (!others.length) throw new Error('A group needs at least one other member.');
    for (const m of others) await this.sendPayload(m, { text: '', images: [], invite: next });
    const keys = new Map(g.keys);
    keys.set(next.epoch, next.key);
    return { invite: next, keys, creator: g.creator };
  }

  private groupCache = new Map<string, Map<string, CommunityEvent>>();

  async groupMessages(g: Group): Promise<GroupChatMessage[]> {
    const cache = this.groupCache.get(g.invite.group) ?? new Map<string, CommunityEvent>();
    for (const e of await this.pool.groupMessages(g.invite.group)) cache.set(e.id, e);
    this.groupCache.set(g.invite.group, cache);
    const evs = [...cache.values()].filter((e) => !this.blocked.has(e.pubkey)).sort((a, b) => a.created_at - b.created_at);
    await this.loadProfiles(evs.map((e) => e.pubkey));
    return evs.map((e) => {
      const m: GroupMessage | null = openGroupMessage(e, g.keys);
      return { id: e.id, from: this.author(e.pubkey), at: e.created_at, text: m?.text ?? null, images: m?.images ?? [], mine: e.pubkey === this.me };
    });
  }

  async sendToGroup(g: Group, text: string, images: Uint8Array[] = []): Promise<CommunityEvent> {
    const refs: DmImage[] = [];
    for (const img of images) {
      const enc = encryptBlob(img, this.random);
      refs.push({ blob: await this.pool.upload(this.identity(), enc.ciphertext), key: enc.key, nonce: enc.nonce });
    }
    const ev = groupMessageEvent(this.identity(), g.invite, { text, images: refs }, nowSec(), this.random);
    await this.pool.publish(ev);
    const cache = this.groupCache.get(g.invite.group) ?? new Map();
    cache.set(ev.id, ev);
    this.groupCache.set(g.invite.group, cache);
    return ev;
  }

  async encryptedImage(img: DmImage): Promise<Uint8Array> {
    return decryptBlob(await this.pool.blob(img.blob), img);
  }

  // -------------------------------------------------------------- Discover

  /** Opt-in cards, minus you, people you blocked, liked or passed on. */
  async discover(intent: Discover['intent'] | ''): Promise<DiscoverCard[]> {
    const liked = new Set((await this.payloads()).filter((x) => x.mine && x.p?.like).map((x) => x.peer));
    const evs = await this.pool.events(`/v1/relay/discover${intent ? `?intent=${intent}` : ''}`);
    const seen = new Set<string>();
    const out: DiscoverCard[] = [];
    for (const e of evs) {
      if (seen.has(e.pubkey)) continue;
      seen.add(e.pubkey);
      const p = parseProfile(e);
      if (!p?.discover || e.pubkey === this.me || this.blocked.has(e.pubkey) || liked.has(e.pubkey) || this.passed.has(e.pubkey)) continue;
      if (intent && p.discover.intent !== intent) continue;
      this.profiles.set(e.pubkey, p);
      out.push({ author: { pubkey: e.pubkey, profile: p }, card: p.discover });
    }
    return out;
  }

  pass(pubkey: string) {
    this.passed.add(pubkey);
  }

  /**
   * Likes someone privately: an encrypted DM only the two of you can read.
   * Relays see that you sent them a message, not that it is a like.
   */
  async likePerson(pubkey: string): Promise<boolean> {
    await this.sendPayload(pubkey, { text: '', images: [], like: true });
    return (await this.matches()).some((m) => m.pubkey === pubkey);
  }

  /** People you liked who liked you back. */
  async matches(): Promise<Author[]> {
    const ps = await this.payloads();
    const sent = ps.filter((x) => x.mine && x.p?.like).map((x) => x.peer);
    const got = ps.filter((x) => !x.mine && x.p?.like).map((x) => x.peer);
    return matches(sent, got).filter((k) => !this.blocked.has(k)).map((k) => this.author(k));
  }
}
