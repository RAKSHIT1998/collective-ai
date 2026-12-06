// A pool of community relays. The phone publishes each signed event to
// every relay it uses and merges what they return, so no single relay is
// needed: if one is down, censors or loses data, the others still carry it.
// Relays without accounts ask for proof of work on events (mined here) and
// for signed requests to read the inbox or upload photos.
//
// Everything read is verified (id and author signature) before use.
import { CommunityEvent, CommunityIdentity, blobHash, verifyEvent } from './community';
import { authHeaders, minePow } from './social';

export interface RelayEndpoint {
  url: string;
  /** For the coordinator's relay: an account token, which skips proof of work. */
  token?: () => Promise<string | null>;
}

export interface RelayInfo { name: string; pow_bits: number; upload_pow_bits: number; follows_network_moderation: boolean; peers: string[] }

export interface PublishResult { accepted: number; failed: { url: string; error: string }[] }

const nowSec = () => Math.floor(Date.now() / 1000);

class RelayError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export class RelayPool {
  private infos = new Map<string, Promise<RelayInfo>>();
  private inboxCursors = new Map<string, number>();
  private groupCursors = new Map<string, number>();

  /** Called with every event a relay accepted (the apps keep their person's own; see keepsake.ts). */
  onPublished?: (ev: CommunityEvent) => void;

  constructor(private endpoints: () => RelayEndpoint[], private fetchImpl: typeof fetch = (input, init) => fetch(input, init), private timeoutMs = 15000) {}

  get urls(): string[] {
    return this.endpoints().map((e) => e.url);
  }

  private async req(url: string, path: string, init: RequestInit = {}): Promise<Response> {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(url + path, { ...init, signal: ctl.signal });
      if (!res.ok) {
        let msg = `HTTP ${res.status}`;
        try { msg = ((await res.json()) as any)?.error?.message ?? msg; } catch { /* not JSON */ }
        throw new RelayError(res.status, msg);
      }
      return res;
    } finally {
      clearTimeout(t);
    }
  }

  private async json<T>(url: string, path: string, init?: RequestInit): Promise<T> {
    return (await (await this.req(url, path, init)).json()) as T;
  }

  info(url: string): Promise<RelayInfo> {
    let p = this.infos.get(url);
    if (!p) {
      p = this.json<RelayInfo>(url, '/v1/relay/info');
      p.catch(() => this.infos.delete(url));
      this.infos.set(url, p);
    }
    return p;
  }

  /** Sends an event to every relay; succeeds when at least one stored it. */
  async publish(ev: CommunityEvent): Promise<PublishResult> {
    const eps = this.endpoints();
    let mined: Promise<CommunityEvent> | null = null;
    const withPow = async (): Promise<CommunityEvent> => {
      if (!mined) {
        mined = (async () => {
          const bits = Math.max(0, ...(await Promise.all(eps.map((e) => this.info(e.url).then((i) => i.pow_bits, () => 0)))));
          return bits > 0 ? { ...ev, pow: await minePow(ev.id, bits) } : ev;
        })();
      }
      return mined;
    };
    const send = async (ep: RelayEndpoint) => {
      const token = ep.token ? await ep.token() : null;
      const post = (body: CommunityEvent, auth?: string) => this.req(ep.url, '/v1/relay/events', {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify(body),
      });
      if (token) {
        try {
          return await post(ev, token);
        } catch (e) {
          // Not linked to this account (or the token expired): fall back to proof of work.
          if (!(e instanceof RelayError) || (e.status !== 401 && e.status !== 403)) throw e;
        }
      }
      return post(await withPow());
    };
    const results = await Promise.allSettled(eps.map(send));
    const out: PublishResult = { accepted: 0, failed: [] };
    results.forEach((r, i) => {
      if (r.status === 'fulfilled') out.accepted++;
      else out.failed.push({ url: eps[i].url, error: r.reason instanceof Error ? r.reason.message : String(r.reason) });
    });
    if (out.accepted === 0) throw new Error(out.failed[0]?.error ?? 'No relay is configured.');
    try { this.onPublished?.(ev); } catch { /* keeping a copy is best effort */ }
    return out;
  }

  /** GETs a path from every relay and returns the answers that arrived. */
  async gather<T>(path: string): Promise<T[]> {
    const rs = await Promise.allSettled(this.urls.map((u) => this.json<T>(u, path)));
    const ok = rs.filter((r): r is PromiseFulfilledResult<Awaited<T>> => r.status === 'fulfilled').map((r) => r.value as T);
    if (ok.length === 0 && rs.length > 0) throw (rs[0] as PromiseRejectedResult).reason;
    return ok;
  }

  /** Events from every relay, verified and deduplicated, newest first. */
  async events(path: string): Promise<CommunityEvent[]> {
    const seen = new Map<string, CommunityEvent>();
    for (const r of await this.gather<{ data: CommunityEvent[] }>(path)) {
      for (const e of r.data ?? []) if (!seen.has(e.id) && verifyEvent(e)) seen.set(e.id, e);
    }
    return [...seen.values()].sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1));
  }

  /** New DMs to or from this key on every relay (each request signed). */
  async inbox(id: CommunityIdentity): Promise<CommunityEvent[]> {
    const path = '/v1/relay/inbox';
    const got = await Promise.allSettled(this.urls.map(async (u) => {
      const out: CommunityEvent[] = [];
      for (let i = 0; i < 20; i++) {
        const after = this.inboxCursors.get(u) ?? 0;
        const r = await this.json<{ data: CommunityEvent[]; cursor: number }>(u, `${path}?after=${after}`,
          { headers: authHeaders(id, 'GET', path, nowSec()) });
        out.push(...r.data.filter(verifyEvent));
        this.inboxCursors.set(u, r.cursor);
        if (r.cursor === after || r.data.length === 0) break;
      }
      return out;
    }));
    return got.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
  }

  /** New encrypted messages of a group from every relay. */
  async groupMessages(group: string): Promise<CommunityEvent[]> {
    const got = await Promise.allSettled(this.urls.map(async (u) => {
      const key = `${u} ${group}`;
      const after = this.groupCursors.get(key) ?? 0;
      const r = await this.json<{ data: CommunityEvent[]; cursor: number }>(u, `/v1/relay/groups/${group}?after=${after}`);
      this.groupCursors.set(key, r.cursor);
      return r.data.filter((e) => e.kind === 'gmsg' && e.channel === group && verifyEvent(e));
    }));
    return got.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
  }

  /** Uploads a blob to every relay (signed, with proof of work over its hash). */
  async upload(id: CommunityIdentity, data: Uint8Array): Promise<string> {
    const hash = blobHash(data);
    const path = `/v1/relay/blobs/${hash}`;
    const eps = this.endpoints();
    let mined: Promise<string> | null = null;
    // Mined at most once, for the highest requirement among relays.
    const pow = () => (mined ??= Promise.all(eps.map((e) => this.info(e.url).then((i) => i.upload_pow_bits, () => 0)))
      .then((bits) => minePow(hash, Math.max(0, ...bits))));
    const results = await Promise.allSettled(eps.map(async (ep) => {
      const base = { ...authHeaders(id, 'PUT', path, nowSec()), 'Content-Type': 'application/octet-stream' };
      const token = ep.token ? await ep.token() : null;
      if (token) {
        try {
          await this.req(ep.url, path, { method: 'PUT', headers: { ...base, Authorization: `Bearer ${token}` }, body: data as any });
          return;
        } catch (e) {
          if (!(e instanceof RelayError) || (e.status !== 401 && e.status !== 403)) throw e;
        }
      }
      await this.req(ep.url, path, { method: 'PUT', headers: { ...base, 'X-Collective-Pow': await pow() }, body: data as any });
    }));
    if (!results.some((r) => r.status === 'fulfilled')) {
      throw (results[0] as PromiseRejectedResult | undefined)?.reason ?? new Error('No relay is configured.');
    }
    return hash;
  }

  /** A blob by hash from the first relay that has it, checked against the hash. */
  async blob(hash: string): Promise<Uint8Array> {
    for (const u of this.urls) {
      try {
        const data = new Uint8Array(await (await this.req(u, `/v1/relay/blobs/${hash}`)).arrayBuffer());
        if (blobHash(data) === hash) return data;
      } catch { /* try the next relay */ }
    }
    throw new Error('No relay has this photo.');
  }
}
