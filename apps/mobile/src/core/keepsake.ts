// A device's own copy of the public events its person signed, so they can
// be put back on a relay that lost its data.
//
// Relays on free hosting can restart with an empty database (Render's free
// tier, for one). Every event is signed by its author, so any copy is as
// good as the original: a device keeps its person's account, profile,
// follows, live prekeys and newest posts and listings, and republishes the
// ones a relay no longer has. Nothing here is secret (the account event
// holds keys encrypted with the password and the recovery code, as the
// relays already store it). Photos are not kept, so a wiped relay loses them.
import { CommunityEvent, verifyEvent } from './community';

/** The most posts and listings kept (newest first). */
export const KEEP_POSTS = 50;
/** The most events put back in one run, under the relays' 30 a minute per key. */
export const RESEED_BATCH = 20;
const LATEST_ONLY = new Set(['account', 'profile', 'follow']);
const ORDER: Record<string, number> = { account: 0, profile: 1, prekey: 2, follow: 3 };

export interface Keepsake {
  record(ev: CommunityEvent): void;
  events(): CommunityEvent[];
  clear(): void;
}

/** Adds an event to a kept list, following each kind's rule. Returns the new list. */
export function keep(list: CommunityEvent[], ev: CommunityEvent): CommunityEvent[] {
  if (!verifyEvent(ev) || list.some((e) => e.id === ev.id)) return list;
  if (ev.kind === 'delete') return list.filter((e) => !(e.id === ev.content && e.pubkey === ev.pubkey));
  if (LATEST_ONLY.has(ev.kind)) {
    const cur = list.find((e) => e.kind === ev.kind && e.pubkey === ev.pubkey);
    if (cur && cur.created_at > ev.created_at) return list;
    return [...list.filter((e) => e !== cur), ev];
  }
  if (ev.kind === 'prekey') {
    const cur = list.find((e) => e.kind === 'prekey' && e.pubkey === ev.pubkey && e.channel === ev.channel);
    if (cur && cur.created_at > ev.created_at) return list;
    return [...list.filter((e) => e !== cur), ev];
  }
  if (ev.kind === 'post' || ev.kind === 'listing') {
    const posts = [...list.filter((e) => e.kind === 'post' || e.kind === 'listing'), ev].sort((a, b) => b.created_at - a.created_at).slice(0, KEEP_POSTS);
    return [...list.filter((e) => e.kind !== 'post' && e.kind !== 'listing'), ...posts];
  }
  return list; // messages, reactions, stories and the rest are not kept
}

const expired = (e: CommunityEvent, nowSec: number) => {
  if (e.kind !== 'prekey') return false;
  try { return !((JSON.parse(e.content) as { expires: number }).expires > nowSec); } catch { return true; }
};

/** The kept events to put back, account first, then oldest posts first. */
export function reseedOrder(list: CommunityEvent[], nowSec: number): CommunityEvent[] {
  return list.filter((e) => !expired(e, nowSec))
    .sort((a, b) => (ORDER[a.kind] ?? 9) - (ORDER[b.kind] ?? 9) || a.created_at - b.created_at);
}

/** What reseed needs from a relay pool. */
export interface ReseedPool {
  gather<T>(path: string): Promise<T[]>;
  publish(ev: CommunityEvent): Promise<unknown>;
}

/**
 * Asks every relay which kept events it has and republishes those any relay
 * is missing (at most RESEED_BATCH a run; the next run continues). Returns
 * how many were put back.
 */
export async function reseed(pool: ReseedPool, k: Keepsake, nowSec: number): Promise<number> {
  const todo = reseedOrder(k.events(), nowSec);
  if (!todo.length) return 0;
  const missing: CommunityEvent[] = [];
  for (let i = 0; i < todo.length; i += 100) {
    const chunk = todo.slice(i, i + 100);
    const answers = await pool.gather<{ data: CommunityEvent[] | null }>(`/v1/relay/events?ids=${chunk.map((e) => e.id).join(',')}`);
    if (!answers.length) return 0;
    for (const e of chunk) if (answers.some((a) => !(a.data ?? []).some((x) => x.id === e.id))) missing.push(e);
  }
  let n = 0;
  for (const e of missing.slice(0, RESEED_BATCH)) {
    try { await pool.publish(e); n++; } catch { /* rejected (rate limit, or replaced by a newer event): try next run */ }
  }
  return n;
}

/**
 * Copies the person's own events from the relays into the keepsake, so a
 * device that logged in after they were made (or after another device
 * changed them) can put them back too.
 */
export async function harvest(pool: { events(path: string): Promise<CommunityEvent[]> }, k: Keepsake, pubkey: string): Promise<void> {
  const pk = encodeURIComponent(pubkey);
  const paths = [`/v1/relay/accounts?pubkey=${pk}`, `/v1/relay/profiles?pubkeys=${pk}`, `/v1/relay/follows/${pk}/list`,
    `/v1/relay/prekeys/${pk}`, `/v1/relay/feed?authors=${pk}&limit=${KEEP_POSTS}`];
  const got = await Promise.allSettled(paths.map((p) => pool.events(p)));
  for (const r of got) if (r.status === 'fulfilled') for (const e of r.value) if (e.pubkey === pubkey) k.record(e);
}

/** A Keepsake over a string key-value store (localStorage, or a Map in tests). */
export function kvKeepsake(kv: { get(k: string): string | null; set(k: string, v: string): void; del(k: string): void }, pubkey: string): Keepsake {
  const K = `collective.keepsake.v1.${pubkey}`;
  const load = (): CommunityEvent[] => { try { return JSON.parse(kv.get(K) ?? '[]') as CommunityEvent[]; } catch { return []; } };
  return {
    record(ev) {
      if (ev.pubkey !== pubkey) return;
      const before = load();
      const after = keep(before, ev);
      if (after !== before) kv.set(K, JSON.stringify(after));
    },
    events: load,
    clear() { kv.del(K); },
  };
}
