// Phone-as-worker: the same protocol the Go worker speaks (docs/protocol.md),
// written platform-free so it runs on device and, for tests, in Node.
//
// What it does: registers with a single-use enrollment token and its own
// Ed25519 key, heartbeats with the model it has loaded, long-polls for
// assignments, verifies each signed lease against the pinned coordinator key,
// streams output back in batches, honours cancellation and completes or fails
// the attempt.
//
// What it deliberately does not do: run in the background. The app drives it
// only while the Contribute screen is open, and every heartbeat and job start
// re-checks the gate (charging, Wi-Fi, battery level, user switch). When the
// gate closes mid-job the attempt is failed as retryable so the coordinator
// reassigns it at once instead of waiting for the lease to expire.
import { ed25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { b64urlDecode } from './verify';

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64urlEncode(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

/** Canonical request string; byte-identical to protocol.RequestSigningString. */
export function requestSigningString(method: string, path: string, ts: number, nonce: string, body: Uint8Array): Uint8Array {
  return enc.encode(`collective-request-v1\n${method}\n${path}\n${ts}\n${nonce}\n${bytesToHex(sha256(body))}`);
}

export interface Lease {
  job_id: string;
  worker_id: string;
  fencing_token: number;
  model_slug: string;
  model_sha256: string;
  issued_at: string;
  expires_at: string;
}
export interface SignedLease { lease: Lease; payload: string; signature: string }
export interface WorkerChatMessage { role: string; content: string }
export interface GenerationParams { max_tokens: number; temperature?: number; top_p?: number; stop?: string[]; seed?: number }
export interface Assignment { lease: SignedLease; messages: WorkerChatMessage[]; params: GenerationParams }

/**
 * Verifies a lease exactly like protocol.VerifyLease and returns the *signed*
 * lease (never the unsigned copy sent alongside it).
 */
export function verifyLease(pinnedKeyB64: string, sl: SignedLease, workerId: string, nowMs: number): Lease {
  const payload = b64urlDecode(sl.payload);
  const sig = b64urlDecode(sl.signature);
  const pub = b64urlDecode(pinnedKeyB64);
  if (sig.length !== 64 || pub.length !== 32 || !ed25519.verify(sig, concat(enc.encode('collective-lease-v1\n'), payload), pub)) {
    throw new Error('lease signature invalid');
  }
  const l = JSON.parse(dec.decode(payload)) as Lease;
  if (l.worker_id !== workerId) throw new Error('lease issued to another worker');
  if (!(nowMs < Date.parse(l.expires_at))) throw new Error('lease expired');
  return l;
}

/** Persisted identity. The private key stays on the phone (SecureStore on device). */
export interface WorkerIdentity {
  workerId: string;
  privateKey: string; // b64url 32-byte seed
  coordinatorKey: string; // pinned at registration
  baseUrl: string;
}

export interface MobileHardware {
  os: string;
  arch: string;
  cpu_model: string;
  cpu_cores: number;
  ram_total_mb: number;
}

export type RandomBytes = (n: number) => Uint8Array;

/** Registers this phone as a `mobile` worker. Needs a token from the owner's account. */
export async function registerMobileWorker(opts: {
  baseUrl: string;
  enrollmentToken: string;
  name: string;
  region?: string;
  hardware: MobileHardware;
  random: RandomBytes;
  fetchImpl?: typeof fetch;
}): Promise<WorkerIdentity> {
  const f = opts.fetchImpl ?? fetch;
  const seed = opts.random(32);
  if (seed.length !== 32) throw new Error('random source returned the wrong length');
  const pub = ed25519.getPublicKey(seed);
  const pubB64 = b64urlEncode(pub);
  const proof = b64urlEncode(ed25519.sign(enc.encode(`collective-register-v1\n${opts.enrollmentToken}\n${pubB64}`), seed));
  // Pin the coordinator key before registering so registration can't be
  // answered by an impostor that returns a different key.
  const infoRes = await f(`${opts.baseUrl}/v1/network/info`);
  if (!infoRes.ok) throw new Error(`network info: HTTP ${infoRes.status}`);
  const info = (await infoRes.json()) as { coordinator_public_key: string };
  const res = await f(`${opts.baseUrl}/v1/worker/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      enrollment_token: opts.enrollmentToken, public_key: pubB64, proof, name: opts.name, kind: 'mobile',
      region: opts.region ?? '', max_concurrency: 1,
      hardware: { ...opts.hardware, ram_free_mb: 0, gpus: [], runtime: 'llama.rn', runtime_build: '', accelerators: [] },
    }),
  });
  const body = (await res.json().catch(() => ({}))) as { worker_id?: string; coordinator_public_key?: string; error?: { message?: string } };
  if (!res.ok || !body.worker_id) throw new Error(body.error?.message ?? `register: HTTP ${res.status}`);
  if (body.coordinator_public_key !== info.coordinator_public_key) throw new Error('coordinator key changed during registration');
  return { workerId: body.worker_id, privateKey: b64urlEncode(seed), coordinatorKey: info.coordinator_public_key, baseUrl: opts.baseUrl };
}

/** UTF-8 byte length, matching the coordinator's octet_length. */
export function utf8Length(s: string): number {
  return enc.encode(s).length;
}

export class SignedClient {
  private seed: Uint8Array;
  constructor(private id: WorkerIdentity, private random: RandomBytes, private fetchImpl: typeof fetch = fetch) {
    this.seed = b64urlDecode(id.privateKey);
  }

  async post<T>(path: string, payload: unknown, signal?: AbortSignal): Promise<{ status: number; data: T | null }> {
    const base = new URL(this.id.baseUrl);
    const fullPath = base.pathname.replace(/\/$/, '') + path; // the coordinator verifies the full URL path
    const bodyText = JSON.stringify(payload ?? {});
    const body = enc.encode(bodyText);
    const ts = Math.floor(Date.now() / 1000);
    const nonce = b64urlEncode(this.random(16));
    const sig = b64urlEncode(ed25519.sign(requestSigningString('POST', fullPath, ts, nonce, body), this.seed));
    const res = await this.fetchImpl(base.origin + fullPath, {
      method: 'POST', signal, body: bodyText,
      headers: {
        'Content-Type': 'application/json',
        'X-Collective-Worker': this.id.workerId,
        'X-Collective-Timestamp': String(ts),
        'X-Collective-Nonce': nonce,
        'X-Collective-Signature': sig,
      },
    });
    if (res.status === 204) return { status: 204, data: null };
    const text = await res.text();
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try { msg = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? msg; } catch { /* keep status */ }
      throw new WorkerHttpError(res.status, msg);
    }
    return { status: res.status, data: text ? (JSON.parse(text) as T) : null };
  }
}

export class WorkerHttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** The on-device model. On a phone this wraps llama.rn; in tests, llama-server. */
export interface WorkerRuntime {
  modelSlug: string;
  modelSha256: string;
  generate(messages: WorkerChatMessage[], params: GenerationParams, onText: (s: string) => void, signal: AbortSignal):
    Promise<{ finishReason: string; promptTokens: number; completionTokens: number; tokensPerSecond?: number | null }>;
  /** Accelerator tags for heartbeats (display only; see core/acceleration). */
  accelerators?: () => string[];
}

export interface GateResult { ok: boolean; reason?: string }
/** Re-evaluated before every heartbeat and job, and polled during jobs. */
export type ContributionGate = () => Promise<GateResult>;

export interface WorkerStats {
  state: 'starting' | 'idle' | 'paused' | 'working' | 'stopped' | 'error';
  detail: string;
  jobsCompleted: number;
  jobsFailed: number;
  tokensGenerated: number;
  lastJobAt: number | null;
  /** Generation speed of the last answer, as measured by the runtime. */
  lastTokensPerSecond: number | null;
}

export interface MobileWorkerOptions {
  identity: WorkerIdentity;
  runtime: WorkerRuntime;
  gate: ContributionGate;
  random: RandomBytes;
  hardware: MobileHardware;
  thermalState?: () => string; // phones usually can't read it; 'unknown'
  fetchImpl?: typeof fetch;
  onStats?: (s: WorkerStats) => void;
  heartbeatMs?: number;
  gateCheckMs?: number;
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) return resolve();
  const t = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
});

export class MobileWorker {
  private client: SignedClient;
  private stopper = new AbortController();
  private stats: WorkerStats = { state: 'starting', detail: '', jobsCompleted: 0, jobsFailed: 0, tokensGenerated: 0, lastJobAt: null, lastTokensPerSecond: null };
  private gate: GateResult = { ok: false, reason: 'not checked yet' };
  private busy = false;
  private loops: Promise<void>[] = [];

  constructor(private o: MobileWorkerOptions) {
    this.client = new SignedClient(o.identity, o.random, o.fetchImpl);
  }

  get snapshot(): WorkerStats { return { ...this.stats }; }

  private set(p: Partial<WorkerStats>) {
    this.stats = { ...this.stats, ...p };
    this.o.onStats?.(this.snapshot);
  }

  start(): void {
    this.loops = [this.heartbeatLoop(), this.pollLoop()];
  }

  /** Stops polling, aborts a running generation (failed as retryable) and sends a final non-accepting heartbeat. */
  async stop(): Promise<void> {
    if (this.stopper.signal.aborted) return;
    this.stopper.abort();
    await Promise.allSettled(this.loops);
    await this.heartbeat(false).catch(() => undefined);
    this.set({ state: 'stopped', detail: 'Stopped' });
  }

  private async heartbeat(accepting: boolean): Promise<void> {
    const r = this.o.runtime;
    await this.client.post('/v1/worker/heartbeat', {
      hardware: { ...this.o.hardware, ram_free_mb: 0, gpus: [], runtime: 'llama.rn', runtime_build: '', accelerators: r.accelerators?.() ?? [], loaded_models: [r.modelSlug] },
      models: [{ slug: r.modelSlug, sha256: r.modelSha256 }],
      active_jobs: this.busy ? 1 : 0,
      thermal_state: this.o.thermalState?.() ?? 'unknown',
      accepting,
    });
  }

  private async heartbeatLoop(): Promise<void> {
    const s = this.stopper.signal;
    while (!s.aborted) {
      this.gate = await this.o.gate().catch((e) => ({ ok: false, reason: String(e) }));
      try {
        await this.heartbeat(this.gate.ok && !s.aborted);
        if (!this.busy) this.set(this.gate.ok ? { state: 'idle', detail: 'Waiting for a request' } : { state: 'paused', detail: this.gate.reason ?? 'Paused' });
      } catch (e) {
        if (e instanceof WorkerHttpError && (e.status === 401 || e.status === 403)) {
          this.set({ state: 'error', detail: `Coordinator refused this worker: ${e.message}` });
          this.stopper.abort();
          return;
        }
        this.set({ state: 'error', detail: `Heartbeat failed: ${(e as Error).message}` });
      }
      await sleep(this.o.heartbeatMs ?? 10_000, s);
    }
  }

  private async pollLoop(): Promise<void> {
    const s = this.stopper.signal;
    let backoff = 1000;
    while (!s.aborted) {
      if (!this.gate.ok) { await sleep(1000, s); continue; }
      let asg: Assignment | null;
      try {
        asg = (await this.client.post<Assignment>('/v1/worker/assignments/poll', {}, s)).data;
        backoff = 1000;
      } catch (e) {
        if (s.aborted) return;
        await sleep(backoff, s);
        backoff = Math.min(backoff * 2, 30_000);
        continue;
      }
      if (asg) await this.handle(asg);
    }
  }

  private async handle(asg: Assignment): Promise<void> {
    const { identity, runtime } = this.o;
    let lease: Lease;
    try {
      lease = verifyLease(identity.coordinatorKey, asg.lease, identity.workerId, Date.now());
    } catch {
      return; // forged, misdirected or expired: never run it
    }
    const base = `/v1/worker/jobs/${lease.job_id}`;
    const fencing_token = lease.fencing_token;
    if (lease.model_slug !== runtime.modelSlug || lease.model_sha256.toLowerCase() !== runtime.modelSha256.toLowerCase()) {
      await this.client.post(`${base}/reject`, { fencing_token, reason: 'model not loaded or hash mismatch' }).catch(() => undefined);
      return;
    }
    const g = await this.o.gate().catch(() => ({ ok: false, reason: 'gate error' }));
    if (!g.ok || this.stopper.signal.aborted) {
      await this.client.post(`${base}/reject`, { fencing_token, reason: `device not eligible: ${g.reason ?? 'stopping'}` }).catch(() => undefined);
      // Tell the coordinator now rather than at the next heartbeat, so it stops offering work.
      this.gate = g;
      await this.heartbeat(false).catch(() => undefined);
      return;
    }
    // Accept is idempotent on the coordinator: retry a lost response (each try
    // signed afresh) rather than abandoning the job until its lease expires.
    // A 4xx refusal (lease gone or superseded) is final.
    let accepted = false;
    for (let attempt = 0; attempt < 4 && !accepted; attempt++) {
      try {
        await this.client.post(`${base}/accept`, { fencing_token });
        accepted = true;
      } catch (e) {
        if (e instanceof WorkerHttpError && e.status < 500) return;
        await new Promise((r) => setTimeout(r, 200 * 2 ** attempt));
      }
    }
    if (!accepted) return;
    this.busy = true;
    this.set({ state: 'working', detail: 'Answering a request' });
    const start = Date.now();
    const gen = new AbortController();
    let failReason: string | null = null;
    let cancelled = false;
    let lostLease = false;
    const onStop = () => { failReason = 'contribution stopped on device'; gen.abort(); };
    this.stopper.signal.addEventListener('abort', onStop, { once: true });
    const gateTimer = setInterval(async () => {
      const r = await this.o.gate().catch(() => ({ ok: false, reason: 'gate error' }));
      if (!r.ok && !gen.signal.aborted) { failReason = `device became ineligible: ${r.reason}`; this.gate = r; gen.abort(); }
    }, this.o.gateCheckMs ?? 2000);

    let buf = '';
    let bufToks = 0;
    let last = Date.now();
    let sentBytes = 0; // UTF-8 bytes acknowledged so far: makes resends idempotent
    let sending: Promise<void> = Promise.resolve();
    const flush = (force: boolean) => {
      if (!buf || (!force && Date.now() - last < 80 && bufToks < 24)) return;
      const delta = buf;
      const tokens = bufToks;
      buf = '';
      bufToks = 0;
      last = Date.now();
      // Batches are sent in order: each waits for the previous one. A lost
      // request or response is retried with the same offset; the
      // coordinator ignores a batch it already has.
      sending = sending.then(async () => {
        if (lostLease || cancelled) return;
        const batch = { fencing_token, delta, tokens, offset: sentBytes };
        for (let attempt = 0; ; attempt++) {
          try {
            const r = await this.client.post<{ cancel: boolean }>(`${base}/events`, batch);
            sentBytes += utf8Length(delta);
            if (r.data?.cancel) { cancelled = true; gen.abort(); }
            return;
          } catch (e) {
            const permanent = e instanceof WorkerHttpError && e.status < 500;
            if (permanent || attempt >= 5 || this.stopper.signal.aborted) { lostLease = true; gen.abort(); return; }
            await sleep(250 * 2 ** attempt, this.stopper.signal);
          }
        }
      });
    };
    const ticker = setInterval(() => flush(false), 100);
    let result: Awaited<ReturnType<WorkerRuntime['generate']>> | null = null;
    let genErr: unknown = null;
    try {
      result = await runtime.generate(asg.messages, asg.params, (t) => { buf += t; bufToks++; this.stats.tokensGenerated++; flush(false); }, gen.signal);
    } catch (e) {
      genErr = e;
    } finally {
      clearInterval(ticker);
      clearInterval(gateTimer);
      this.stopper.signal.removeEventListener('abort', onStop);
    }
    flush(true);
    await sending;
    this.busy = false;
    if (!this.gate.ok) await this.heartbeat(false).catch(() => undefined);
    try {
      if (cancelled || lostLease) {
        // Cancelled by the requester, or the lease was lost: the coordinator already knows.
      } else if (failReason || genErr) {
        await this.client.post(`${base}/fail`, { fencing_token, reason: failReason ?? `runtime error: ${String(genErr).slice(0, 200)}`, retryable: true });
        this.set({ jobsFailed: this.stats.jobsFailed + 1 });
      } else if (result) {
        await this.client.post(`${base}/complete`, {
          fencing_token, finish_reason: result.finishReason, prompt_tokens: result.promptTokens,
          completion_tokens: result.completionTokens, runtime_ms: Date.now() - start,
        });
        this.set({ jobsCompleted: this.stats.jobsCompleted + 1, lastJobAt: Date.now(), lastTokensPerSecond: result.tokensPerSecond ?? this.stats.lastTokensPerSecond });
      }
    } catch {
      // The reaper reassigns the job when the lease expires.
    }
    if (!this.stopper.signal.aborted) this.set({ state: this.gate.ok ? 'idle' : 'paused', detail: this.gate.ok ? 'Waiting for a request' : this.gate.reason ?? 'Paused' });
  }
}
