// Community client: identity setup, channels, posts, end-to-end encrypted
// direct messages and blocking, on top of the coordinator's relay API.
// Platform-free: the identity store and randomness are injected.
//
// Everything shown is verified here (see community.ts): events with a bad
// id or signature are dropped, whatever relay served them.
import { ApiClient } from './api';
import { ApiError } from './api';
import {
  CommunityEvent, CommunityIdentity, DmImage, MAX_IMAGES, Profile, RandomBytes, bindProof, blobHash, decryptBlob, decryptDmPayload,
  deleteEvent, dmPeer, encryptBlob, encryptDm, makeBackup, newIdentity, openBackup, parseProfile, postContent, postEvent,
  profileEvent, verifyEvent,
} from './community';
import { b64urlEncode } from './mobileWorker';
import { b64urlDecode } from './verify';

export interface IdentityStore {
  load(): Promise<CommunityIdentity | null>;
  save(id: CommunityIdentity): Promise<void>;
}

export interface Person { pubkey: string; profile: Profile | null }

export interface Post {
  event: CommunityEvent;
  author: Person;
  mine: boolean;
}

export interface DirectMessage { id: string; from: string; to: string; at: number; text: string | null; images: DmImage[]; mine: boolean }

export interface Conversation { peer: Person; messages: DirectMessage[]; lastAt: number }

const nowSec = () => Math.floor(Date.now() / 1000);

export class CommunityClient {
  identity: CommunityIdentity | null = null;
  private profiles = new Map<string, Profile | null>();
  private dms = new Map<string, CommunityEvent>();
  // Arrival order on this phone, to order messages sent within the same second.
  private arrival = new Map<string, number>();
  private dmCursor = 0;
  private blobs = new Map<string, Promise<Uint8Array>>();
  blocked = new Set<string>();

  constructor(private api: ApiClient, private store: IdentityStore, private random: RandomBytes) {}

  /**
   * Loads or creates this phone's community identity, links it to the
   * signed-in account on the coordinator, and publishes the profile when
   * the network doesn't have it yet (or the name changed).
   */
  async ensureReady(userId: string, displayName: string): Promise<CommunityIdentity> {
    let id = await this.store.load();
    if (!id) {
      id = newIdentity(this.random);
      await this.store.save(id);
    }
    const bound = (await this.api.communityKeys()).data;
    if (!bound.includes(id.pubkey)) await this.api.bindCommunityKey(id.pubkey, bindProof(id, userId));
    this.identity = id;
    const mine = await this.loadProfiles([id.pubkey], true);
    const name = displayName.trim() || 'Member';
    if (!mine.get(id.pubkey) || mine.get(id.pubkey)!.name !== name) await this.setProfile(name, mine.get(id.pubkey)?.about ?? '');
    return id;
  }

  private need(): CommunityIdentity {
    if (!this.identity) throw new Error('Community identity not set up yet.');
    return this.identity;
  }

  async setProfile(name: string, about: string): Promise<void> {
    const ev = profileEvent(this.need(), name, about, nowSec());
    await this.api.submitCommunityEvent(ev);
    this.profiles.set(ev.pubkey, parseProfile(ev));
  }

  /** Fetches and verifies profiles not cached yet (or all, when refresh). */
  async loadProfiles(pubkeys: string[], refresh = false): Promise<Map<string, Profile | null>> {
    const missing = [...new Set(pubkeys)].filter((k) => refresh || !this.profiles.has(k));
    for (let i = 0; i < missing.length; i += 100) {
      const batch = missing.slice(i, i + 100);
      const got = (await this.api.communityProfiles({ pubkeys: batch })).data;
      for (const k of batch) this.profiles.set(k, null);
      for (const e of got) {
        const p = parseProfile(e);
        if (p && batch.includes(e.pubkey)) this.profiles.set(e.pubkey, p);
      }
    }
    return this.profiles;
  }

  person(pubkey: string): Person {
    return { pubkey, profile: this.profiles.get(pubkey) ?? null };
  }

  async searchPeople(q: string): Promise<Person[]> {
    const got = (await this.api.communityProfiles({ search: q })).data;
    const out: Person[] = [];
    for (const e of got) {
      const p = parseProfile(e);
      if (!p || e.pubkey === this.identity?.pubkey || this.blocked.has(e.pubkey)) continue;
      this.profiles.set(e.pubkey, p);
      out.push({ pubkey: e.pubkey, profile: p });
    }
    return out;
  }

  channels() {
    return this.api.communityChannels().then((r) => r.data);
  }

  /** A channel's posts, newest first: verified, blocked authors hidden. */
  async posts(channel: string, before?: number): Promise<Post[]> {
    const evs = (await this.api.communityPosts(channel, before)).data
      .filter((e) => e.kind === 'post' && e.channel === channel && verifyEvent(e) && !this.blocked.has(e.pubkey));
    await this.loadProfiles(evs.map((e) => e.pubkey));
    return evs.map((e) => ({ event: e, author: this.person(e.pubkey), mine: e.pubkey === this.identity?.pubkey }));
  }

  /** Posts text and up to MAX_IMAGES photos (JPEG bytes, already resized). */
  async post(channel: string, text: string, replyTo?: string, images: Uint8Array[] = []): Promise<CommunityEvent> {
    if (images.length > MAX_IMAGES) throw new Error(`Up to ${MAX_IMAGES} photos per post.`);
    const hashes: string[] = [];
    for (const img of images) hashes.push(await this.upload(img));
    const ev = postEvent(this.need(), channel, postContent(text, hashes), nowSec(), replyTo);
    await this.api.submitCommunityEvent(ev);
    return ev;
  }

  async deletePost(eventId: string): Promise<void> {
    await this.api.submitCommunityEvent(deleteEvent(this.need(), eventId, nowSec()));
  }

  report(eventId: string, reason: string) {
    return this.api.reportCommunityEvent(eventId, reason);
  }

  /** Pulls new direct messages (encrypted) since the last sync. */
  async syncDMs(): Promise<number> {
    let added = 0;
    for (let i = 0; i < 20; i++) {
      const r = await this.api.communityDMs(this.dmCursor);
      for (const e of r.data) {
        if (verifyEvent(e) && !this.dms.has(e.id)) {
          this.dms.set(e.id, e);
          this.arrival.set(e.id, this.arrival.size);
          added++;
        }
      }
      const moved = r.cursor !== this.dmCursor;
      this.dmCursor = r.cursor;
      if (!moved || r.data.length === 0) break;
    }
    return added;
  }

  /** Conversations, most recent first, decrypted on this phone. */
  async conversations(): Promise<Conversation[]> {
    const id = this.need();
    const peers = new Set<string>();
    for (const e of this.dms.values()) peers.add(dmPeer(id, e));
    await this.loadProfiles([...peers]);
    const byPeer = new Map<string, DirectMessage[]>();
    for (const e of this.dms.values()) {
      const peer = dmPeer(id, e);
      if (this.blocked.has(peer)) continue;
      const prof = this.profiles.get(peer);
      const payload = prof ? decryptDmPayload(id, e, prof.x25519) : null;
      // Discover likes and group keys travel as DMs; they aren't conversation messages.
      if (payload && (payload.like || payload.invite) && !payload.text) continue;
      const list = byPeer.get(peer) ?? [];
      list.push({ id: e.id, from: e.pubkey, to: e.recipient!, at: e.created_at, text: payload?.text ?? null, images: payload?.images ?? [],
        mine: e.pubkey === id.pubkey });
      byPeer.set(peer, list);
    }
    return [...byPeer.entries()]
      .map(([peer, messages]) => {
        messages.sort((a, b) => a.at - b.at || (this.arrival.get(a.id) ?? 0) - (this.arrival.get(b.id) ?? 0));
        return { peer: this.person(peer), messages, lastAt: messages[messages.length - 1].at };
      })
      .sort((a, b) => b.lastAt - a.lastAt);
  }

  /**
   * Encrypts on this phone and sends; the relay only sees ciphertext. Photos
   * are encrypted with their own keys, which go inside the message.
   */
  async sendDM(peerPubkey: string, text: string, images: Uint8Array[] = []): Promise<CommunityEvent> {
    const prof = (await this.loadProfiles([peerPubkey])).get(peerPubkey);
    if (!prof) throw new Error("This person hasn't published an encryption key yet.");
    if (images.length > MAX_IMAGES) throw new Error(`Up to ${MAX_IMAGES} photos per message.`);
    const refs: DmImage[] = [];
    for (const img of images) {
      const enc = encryptBlob(img, this.random);
      refs.push({ blob: await this.upload(enc.ciphertext), key: enc.key, nonce: enc.nonce });
    }
    const ev = encryptDm(this.need(), { pubkey: peerPubkey, x25519: prof.x25519 }, text, nowSec(), this.random, refs);
    await this.api.submitCommunityEvent(ev);
    this.dms.set(ev.id, ev);
    this.arrival.set(ev.id, this.arrival.size);
    return ev;
  }

  // -------------------------------------------------------------- images

  private async upload(data: Uint8Array): Promise<string> {
    const r = await this.api.uploadCommunityBlob(b64urlEncode(data));
    if (r.hash !== blobHash(data)) throw new Error('The relay filed the photo under the wrong hash.');
    this.blobs.set(r.hash, Promise.resolve(data));
    return r.hash;
  }

  /** Fetches a blob and checks it hashes to what the signed post or message named. */
  private blob(hash: string): Promise<Uint8Array> {
    let p = this.blobs.get(hash);
    if (!p) {
      p = this.api.communityBlob(hash).then((r) => {
        const data = b64urlDecode(r.data);
        if (blobHash(data) !== hash) throw new Error('A relay sent a photo that does not match.');
        return data;
      });
      p.catch(() => this.blobs.delete(hash));
      this.blobs.set(hash, p);
    }
    return p;
  }

  /** A channel photo as JPEG bytes. */
  postImage(hash: string): Promise<Uint8Array> {
    return this.blob(hash);
  }

  /** A DM photo, decrypted on this phone. */
  async dmImage(img: DmImage): Promise<Uint8Array> {
    return decryptBlob(await this.blob(img.blob), img);
  }

  // -------------------------------------------------------------- key backup

  /** Whether this account has a key backup on the relay. */
  async hasBackup(): Promise<boolean> {
    try {
      await this.api.communityBackup();
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return false;
      throw e;
    }
  }

  /** Encrypts this phone's keys with the passphrase and stores the backup on the relay. */
  async backUp(passphrase: string): Promise<void> {
    await this.api.saveCommunityBackup(await makeBackup(this.need(), passphrase, this.random));
  }

  /**
   * Restores keys from the relay's backup onto this phone. Call before
   * ensureReady on a phone that has no identity yet.
   */
  async restore(passphrase: string): Promise<CommunityIdentity> {
    const { backup } = await this.api.communityBackup();
    const id = await openBackup(backup, passphrase);
    await this.store.save(id);
    return id;
  }

  /** Whether this phone already has community keys. */
  async hasLocalIdentity(): Promise<boolean> {
    return (await this.store.load()) !== null;
  }
}
