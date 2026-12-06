// Typed client for the Collective AI coordinator. Platform-free: storage and
// streaming transport are injected so the same code runs on device and in Node.

import type { Earnings } from './earnings';
import type { CommunityEvent } from './community';
import type { SignedCoordinatorRecord } from './verify';

export interface Tokens {
  access_token: string;
  refresh_token: string;
  access_token_expires_at: string;
  user: User;
}
export interface User {
  id: string;
  email: string;
  display_name: string;
  role: string;
  plan: string;
  created_at: string;
}
export interface Model {
  id: string; // slug
  name: string;
  publisher: string;
  description: string;
  license: string;
  license_url: string;
  commercial_use: boolean;
  parameter_count: number;
  format: string;
  quantization: string;
  size_bytes: number;
  sha256: string;
  download_url: string;
  context_length: number;
  required_ram_mb: number;
  platforms: string[];
  status: string;
  price_input_per_mtok: number;
  price_output_per_mtok: number;
  online_workers: number;
}
export interface NetworkStatus {
  online_workers: number;
  gpu_workers: number;
  mobile_workers: number;
  queued_jobs: number;
  running_jobs: number;
  shared_available: boolean;
}
export interface Balance {
  balance: number;
  reserved: number;
  available: number;
}
export interface JobSource {
  execution: 'shared';
  worker_kind: string;
  worker_ref: string;
  region: string;
}
export interface Job {
  id: string;
  status: string;
  model: string;
  conversation_id: string | null;
  attempts: number;
  queue_position?: number;
  source: JobSource | null;
  output: string;
  finish_reason: string | null;
  prompt_tokens: number;
  completion_tokens: number;
  credits_reserved: number;
  credits_charged: number;
  error: string | null;
  last_event_seq: number;
}
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}
export interface Consent {
  consent_type: string;
  granted: boolean;
  policy_version: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
    readonly requestId?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
  /** True when the request never reached the server (offline, DNS, TLS). */
  get isNetwork(): boolean {
    return this.status === 0;
  }
}

export interface TokenStore {
  load(): Promise<Tokens | null>;
  save(t: Tokens | null): Promise<void>;
}

export class MemoryTokenStore implements TokenStore {
  private t: Tokens | null = null;
  async load() {
    return this.t;
  }
  async save(t: Tokens | null) {
    this.t = t;
  }
}

export interface ApiOptions {
  baseUrl: string;
  tokens: TokenStore;
  fetchImpl?: typeof fetch;
  onSignedOut?: () => void;
}

export class ApiClient {
  /** The configured coordinator. */
  readonly primaryUrl: string;
  private urls: string[];
  private cur = 0;
  /** The coordinator currently in use (changes on failover). */
  get baseUrl(): string {
    return this.urls[this.cur];
  }
  /** Every coordinator this client may use, current first. */
  get coordinators(): string[] {
    return [this.urls[this.cur], ...this.urls.filter((_, i) => i !== this.cur)];
  }
  /** Replaces the alternates (already verified) behind the configured coordinator. */
  setAlternates(urls: string[]): void {
    const current = this.baseUrl;
    this.urls = [this.primaryUrl, ...urls.map((u) => u.replace(/\/+$/, '')).filter((u) => u !== this.primaryUrl)];
    this.cur = Math.max(0, this.urls.indexOf(current));
  }
  /** Moves to the next coordinator; returns false when there is no other. */
  failover(from: string): boolean {
    if (this.urls.length < 2 || this.baseUrl !== from) return this.urls.length > 1;
    this.cur = (this.cur + 1) % this.urls.length;
    return true;
  }
  private tokens: TokenStore;
  private fetchImpl: typeof fetch;
  private refreshing: Promise<Tokens | null> | null = null;
  private onSignedOut?: () => void;

  constructor(o: ApiOptions) {
    this.primaryUrl = o.baseUrl.replace(/\/+$/, '');
    this.urls = [this.primaryUrl];
    this.tokens = o.tokens;
    this.fetchImpl = o.fetchImpl ?? fetch;
    this.onSignedOut = o.onSignedOut;
  }

  async accessToken(): Promise<string | null> {
    return (await this.tokens.load())?.access_token ?? null;
  }

  /** Refreshes once even under concurrent 401s. */
  async refresh(): Promise<Tokens | null> {
    if (!this.refreshing) {
      this.refreshing = (async () => {
        const cur = await this.tokens.load();
        if (!cur) return null;
        try {
          const t = await this.raw<Tokens>('POST', '/v1/auth/refresh', { refresh_token: cur.refresh_token }, null);
          await this.tokens.save(t);
          return t;
        } catch (e) {
          if (e instanceof ApiError && e.status === 401) {
            await this.tokens.save(null);
            this.onSignedOut?.();
          }
          throw e;
        } finally {
          this.refreshing = null;
        }
      })();
    }
    return this.refreshing;
  }

  private async raw<T>(method: string, path: string, body: unknown, token: string | null, headers: Record<string, string> = {}): Promise<T> {
    let res: Response | undefined;
    // Coordinators share state, so on a network error any other known
    // coordinator can answer. Writes carry idempotency keys where it matters.
    for (let tries = 0; !res && tries < this.urls.length; tries++) {
      const base = this.baseUrl;
      try {
        res = await this.fetchImpl(base + path, {
          method,
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...headers,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        if ((res.status === 502 || res.status === 503) && this.failover(base)) res = undefined;
      } catch (e) {
        if (!this.failover(base)) break;
      }
    }
    if (!res) throw new ApiError(0, 'network_error', 'Can’t reach Collective AI. Check your connection.');
    const rid = res.headers.get('X-Request-Id') ?? undefined;
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    let json: any = undefined;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      /* non-JSON */
    }
    if (!res.ok) {
      const err = json?.error ?? {};
      throw new ApiError(res.status, err.code ?? 'http_' + res.status, err.message ?? 'Request failed', err.details, rid);
    }
    return json as T;
  }

  /** Authenticated request with one transparent refresh on expiry. */
  async request<T>(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<T> {
    const token = await this.accessToken();
    try {
      return await this.raw<T>(method, path, body, token, headers);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401 && token && (e.code === 'token_expired' || e.code === 'unauthorized')) {
        const t = await this.refresh();
        if (t) return this.raw<T>(method, path, body, t.access_token, headers);
      }
      throw e;
    }
  }

  // ---------------------------------------------------------------- auth
  async register(email: string, password: string, displayName: string): Promise<Tokens> {
    const t = await this.raw<Tokens>('POST', '/v1/auth/register', { email, password, display_name: displayName }, null);
    await this.tokens.save(t);
    return t;
  }
  async login(email: string, password: string): Promise<Tokens> {
    const t = await this.raw<Tokens>('POST', '/v1/auth/login', { email, password }, null);
    await this.tokens.save(t);
    return t;
  }
  async logout(): Promise<void> {
    try {
      await this.request('POST', '/v1/auth/logout');
    } finally {
      await this.tokens.save(null);
    }
  }
  me = () => this.request<User>('GET', '/v1/me');
  deleteAccount = () => this.request<void>('DELETE', '/v1/me', { confirm: 'DELETE MY ACCOUNT' });
  usage = () => this.request<Record<string, number>>('GET', '/v1/me/usage');
  eraseSharedContent = () => this.request<{ erased_jobs: number }>('POST', '/v1/me/shared-content/erase');

  // ---------------------------------------------------------------- consent
  consents = () => this.request<{ data: Consent[]; current_policy_version: string }>('GET', '/v1/consents');
  recordConsent = (consent_type: string, granted: boolean, policy_version: string, source = 'app') =>
    this.request('POST', '/v1/consents', { consent_type, granted, policy_version, source });

  // ---------------------------------------------------------------- network & models
  /** Signed coordinator records from the p2p directory (verify before use). */
  coordinatorDirectory = () => this.raw<{ data: SignedCoordinatorRecord[]; p2p_enabled: boolean }>('GET', '/v1/network/coordinators', undefined, null);
  networkStatus = () => this.raw<NetworkStatus>('GET', '/v1/network/status', undefined, null);
  networkInfo = () => this.raw<{ coordinator_public_key: string; key_id: string }>('GET', '/v1/network/info', undefined, null);
  models = async () => (await this.raw<{ data: Model[] }>('GET', '/v1/models', undefined, null)).data;
  manifest = (slug: string) => this.raw<SignedManifestWire>('GET', `/v1/models/${encodeURIComponent(slug)}/manifest`, undefined, null);

  // ---------------------------------------------------------------- credits
  balance = () => this.request<Balance>('GET', '/v1/credits/balance');
  ledger = (cursor?: number) =>
    this.request<{ data: LedgerEntry[]; next_cursor: number | null }>('GET', '/v1/credits/ledger' + (cursor ? `?cursor=${cursor}` : ''));
  creditSummary = () => this.request<Record<string, number>>('GET', '/v1/credits/summary');
  earnings = (days = 30) => this.request<Earnings>('GET', `/v1/credits/earnings?days=${days}`);

  // ---------------------------------------------------------------- devices & contributors
  registerDevice = (d: { public_key: string; platform: string; name: string; app_version: string; capabilities?: object }) =>
    this.request<{ id: string }>('POST', '/v1/devices', d);
  devices = () => this.request<{ data: any[] }>('GET', '/v1/devices');
  revokeDevice = (id: string) => this.request<void>('DELETE', `/v1/devices/${id}`);
  revokeWorker = (id: string) => this.request<void>('DELETE', `/v1/workers/${id}`);
  myWorkers = () => this.request<{ data: any[] }>('GET', '/v1/workers');
  enrollmentToken = (label: string) => this.request<{ token: string; expires_at: string }>('POST', '/v1/workers/enrollment-tokens', { label });

  // ---------------------------------------------------------------- community
  communityStatus = () => this.request<{ p2p_enabled: boolean; relay_peers: string[] }>('GET', '/v1/community/status');
  communityKeys = () => this.request<{ data: string[] }>('GET', '/v1/community/keys');
  bindCommunityKey = (pubkey: string, proof: string) => this.request<{ pubkey: string }>('POST', '/v1/community/keys', { pubkey, proof });
  submitCommunityEvent = (e: CommunityEvent) => this.request<{ id: string; stored: boolean }>('POST', '/v1/community/events', e);
  communityChannels = () => this.request<{ data: { name: string; posts_30d: number; last_post_at: number }[] }>('GET', '/v1/community/channels');
  communityPosts = (channel: string, before?: number) =>
    this.request<{ data: CommunityEvent[] }>('GET', `/v1/community/channels/${encodeURIComponent(channel)}/posts${before ? `?before=${before}` : ''}`);
  communityDMs = (after: number) => this.request<{ data: CommunityEvent[]; cursor: number }>('GET', `/v1/community/dms?after=${after}`);
  communityProfiles = (q: { pubkeys?: string[]; search?: string }) =>
    this.request<{ data: CommunityEvent[] }>('GET', `/v1/community/profiles?${q.search ? `q=${encodeURIComponent(q.search)}` : `pubkeys=${(q.pubkeys ?? []).map(encodeURIComponent).join(',')}`}`);
  reportCommunityEvent = (eventId: string, reason: string) => this.request<{ ok: boolean }>('POST', '/v1/community/reports', { event_id: eventId, reason });
  /** Blobs travel as base64url in JSON. */
  uploadCommunityBlob = (data: string) => this.request<{ hash: string; size: number }>('POST', '/v1/community/blobs', { data });
  communityBlob = (hash: string) => this.request<{ hash: string; data: string }>('GET', `/v1/community/blobs/${hash}`);
  communityBackup = () => this.request<{ backup: string; updated_at: string }>('GET', '/v1/community/backup');
  saveCommunityBackup = (backup: string) => this.request<void>('PUT', '/v1/community/backup', { backup });
  deleteCommunityBackup = () => this.request<void>('DELETE', '/v1/community/backup');

  // ---------------------------------------------------------------- shared inference
  submitJob(req: {
    model: string;
    messages: ChatMessage[];
    max_tokens?: number;
    temperature?: number;
    idempotencyKey: string;
    conversationId?: string;
  }): Promise<Job> {
    return this.request<Job>('POST', '/v1/inference/jobs', {
      model: req.model,
      messages: req.messages,
      params: { max_tokens: req.max_tokens ?? 512, ...(req.temperature !== undefined ? { temperature: req.temperature } : {}) },
      idempotency_key: req.idempotencyKey,
      ...(req.conversationId ? { conversation_id: req.conversationId } : {}),
    });
  }
  job = (id: string) => this.request<Job>('GET', `/v1/inference/jobs/${id}`);
  cancelJob = (id: string) => this.request<Job>('POST', `/v1/inference/jobs/${id}/cancel`);
}

export interface LedgerEntry {
  id: number;
  amount: number;
  kind: string;
  job_id: string | null;
  balance_after: number;
  memo: string;
  created_at: string;
}

export interface SignedManifestWire {
  manifest: Record<string, unknown>;
  payload: string;
  signature: string;
  key_id: string;
}
