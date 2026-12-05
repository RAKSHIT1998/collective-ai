// Fleet simulation: many simulated phones (the app's real worker code, each
// with its own behaviour profile and network conditions), real server
// workers, two coordinators and several requesters, with faults injected.
// It is a SIMULATION of phones: the model runs in llama-server on this
// machine, not on phone CPUs. Run with `make sim` (see scripts/sim.sh).
import { webcrypto } from 'crypto';
import { ApiClient, MemoryTokenStore } from '../src/core/api';
import { followJob, newIdempotencyKey } from '../src/core/jobs';
import { fetchTransport } from '../src/core/nodeTransport';
import { verifyManifest } from '../src/core/verify';
import { MobileWorker, registerMobileWorker, WorkerRuntime } from '../src/core/mobileWorker';

const COORDS = (process.env.SIM_COORDINATORS ?? 'http://localhost:8080,http://localhost:8081').split(',');
const LLAMA = process.env.LIVE_LLAMA_URL ?? 'http://127.0.0.1:8091';
const MODEL = process.env.LIVE_MODEL ?? 'qwen2.5-0.5b-instruct-q4_k_m';
const JOBS = Number(process.env.SIM_JOBS ?? 30);
const random = (n: number) => webcrypto.getRandomValues(new Uint8Array(n));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const log = (...a: unknown[]) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s]`, ...a); // eslint-disable-line no-console

interface Profile {
  name: string;
  coord: number;
  tokenDelayMs: number; // emulates a slower phone CPU
  gate: (elapsedS: number) => { ok: boolean; reason?: string };
  dropBefore?: number; // probability a request never reaches the coordinator
  dropAfter?: number; // probability the response is lost after the coordinator processed it
  vanishAtS?: number; // phone disappears (battery dies / app killed): no goodbye
  thermal?: string;
}
const always = () => ({ ok: true });
const PROFILES: Profile[] = [
  { name: 'pixel-steady', coord: 0, tokenDelayMs: 10, gate: always },
  { name: 'galaxy-steady', coord: 1, tokenDelayMs: 15, gate: always },
  { name: 'old-phone-slow', coord: 0, tokenDelayMs: 80, gate: always },
  { name: 'unplugs-at-25s', coord: 1, tokenDelayMs: 20, gate: (s) => (s < 25 ? { ok: true } : { ok: false, reason: 'unplugged' }) },
  { name: 'flaky-wifi', coord: 0, tokenDelayMs: 15, gate: always, dropBefore: 0.1, dropAfter: 0.05 },
  { name: 'dies-at-20s', coord: 1, tokenDelayMs: 15, gate: always, vanishAtS: 20 },
  { name: 'low-battery', coord: 0, tokenDelayMs: 10, gate: () => ({ ok: false, reason: 'battery below 50%' }) },
  { name: 'overheating', coord: 1, tokenDelayMs: 10, gate: always, thermal: 'serious' },
];

function runtime(slug: string, sha: string, delay: number): WorkerRuntime {
  return {
    modelSlug: slug, modelSha256: sha,
    async generate(messages, params, onText, signal) {
      const res = await fetch(`${LLAMA}/v1/chat/completions`, { method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages, max_tokens: params.max_tokens, temperature: params.temperature ?? 0, stream: true, stream_options: { include_usage: true } }) });
      if (!res.ok || !res.body) throw new Error(`runtime HTTP ${res.status}`);
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let rest = '', finish = 'stop', pt = 0, ct = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        rest += dec.decode(value, { stream: true });
        const lines = rest.split('\n');
        rest = lines.pop() ?? '';
        for (const l of lines) {
          if (!l.startsWith('data: ') || l === 'data: [DONE]') continue;
          const j = JSON.parse(l.slice(6));
          const ch = j.choices?.[0];
          if (ch?.delta?.content) { onText(ch.delta.content); await sleep(delay); }
          if (ch?.finish_reason) finish = ch.finish_reason;
          if (j.usage) { pt = j.usage.prompt_tokens; ct = j.usage.completion_tokens; }
        }
      }
      return { finishReason: finish, promptTokens: pt, completionTokens: ct };
    },
  };
}

/** A network that can drop requests or responses, or vanish entirely. */
function lossyFetch(p: Profile, dead: () => boolean): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (dead()) throw new Error('device gone');
    if (p.dropBefore && Math.random() < p.dropBefore) { await sleep(200); throw new Error('simulated packet loss (request)'); }
    const res = await fetch(input, init);
    if (p.dropAfter && Math.random() < p.dropAfter) { await res.text().catch(() => ''); throw new Error('simulated packet loss (response)'); }
    return res;
  }) as typeof fetch;
}

async function account(base: string, prefix: string) {
  const store = new MemoryTokenStore();
  const api = new ApiClient({ baseUrl: base, tokens: store });
  await api.register(`${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.test`, 'fleet-sim-password', prefix);
  // The same session works on every coordinator (shared state), so clients can fail over.
  const all = COORDS.map((b) => new ApiClient({ baseUrl: b, tokens: store }));
  return { api, all };
}

jest.setTimeout(20 * 60_000);
test('fleet simulation', async () => {
  const owner = await account(COORDS[0], 'fleet-owner');
  const { current_policy_version: pv } = await owner.api.consents();
  await owner.api.recordConsent('compute_contribution', true, pv, 'sim');
  const info = await owner.api.networkInfo();
  const m = verifyManifest(info.coordinator_public_key, await owner.api.manifest(MODEL));

  const phones: { p: Profile; w: MobileWorker; id: string; dead: boolean }[] = [];
  for (const p of PROFILES) {
    const { token } = await owner.api.enrollmentToken(p.name);
    const identity = await registerMobileWorker({ baseUrl: COORDS[p.coord % COORDS.length], enrollmentToken: token, name: `sim-${p.name}`, random,
      hardware: { os: 'android', arch: 'arm64', cpu_model: `sim ${p.name}`, cpu_cores: 8, ram_total_mb: 6144 } });
    const rec = { p, id: identity.workerId, dead: false, w: undefined as unknown as MobileWorker };
    rec.w = new MobileWorker({ identity, runtime: runtime(m.slug, m.sha256, p.tokenDelayMs), random, heartbeatMs: 3000, gateCheckMs: 500,
      hardware: { os: 'android', arch: 'arm64', cpu_model: `sim ${p.name}`, cpu_cores: 8, ram_total_mb: 6144 },
      thermalState: () => p.thermal ?? 'unknown',
      gate: async () => p.gate((Date.now() - t0) / 1000),
      fetchImpl: lossyFetch(p, () => rec.dead) });
    rec.w.start();
    phones.push(rec);
  }
  log(`${phones.length} simulated phones started on ${COORDS.length} coordinators`);
  for (const ph of phones) if (ph.p.vanishAtS) setTimeout(() => { ph.dead = true; log(`${ph.p.name}: vanished without notice`); }, ph.p.vanishAtS * 1000);
  await sleep(4000);

  const requesters = await Promise.all([0, 1, 2].map(async (i) => {
    const a = await account(COORDS[i % COORDS.length], `fleet-req${i}`);
    const c = await a.api.consents();
    await a.api.recordConsent('shared_inference', true, c.current_policy_version, 'sim');
    return a;
  }));

  const prompts = ['Name a planet.', 'Give one word for happy.', 'What colour is the sky?', 'Name a fruit.', 'Say hi in French.', 'Count to five.'];
  const results: Array<Record<string, unknown>> = [];
  try {
  await Promise.all(Array.from({ length: JOBS }, async (_, i) => {
    await sleep(i * 1500); // staggered arrivals
    const r = requesters[i % requesters.length];
    const submitVia = i % COORDS.length;
    // One idempotency key per user action: retrying on another coordinator can't create a duplicate job.
    const req = { model: MODEL, idempotencyKey: newIdempotencyKey(), max_tokens: 40, temperature: 0,
      messages: [{ role: 'user' as const, content: prompts[i % prompts.length] }] };
    let job: { id: string } | null = null;
    let submitFailovers = 0;
    for (let k = 0; !job && k < 10; k++) {
      try { job = await r.all[(submitVia + k) % COORDS.length].submitJob(req); } catch { submitFailovers++; await sleep(500); }
    }
    if (!job) { results.push({ i, status: 'NOT_SUBMITTED' }); return; }
    // Follow from the *other* coordinator; on errors fail over between coordinators.
    let fromSeq = 0, text = '', status = '', failovers = 0;
    for (let k = 0; k < 20 && !['COMPLETED', 'FAILED', 'CANCELLED', 'EXPIRED'].includes(status); k++) {
      const via = (submitVia + 1 + k) % COORDS.length;
      try {
        const v = await followJob({ api: r.all[via], transport: fetchTransport, jobId: job.id, fromSeq, maxReconnects: 2,
          signal: new AbortController().signal, onUpdate: () => undefined });
        text += v.text; fromSeq = v.lastSeq; status = v.status;
      } catch {
        failovers++;
        await sleep(1000);
      }
    }
    const final = await r.all[0].job(job.id).catch(() => r.all[1].job(job.id));
    results.push({ i, job: job.id, status: final.status, attempts: final.attempts, kind: final.source?.worker_kind ?? null,
      worker: final.source?.worker_ref ?? null, consistent: final.output === text, failovers, submitFailovers, chars: text.length });
    log(`job ${String(i).padStart(2)} ${final.status.padEnd(9)} attempts=${final.attempts} via=${final.source?.worker_kind ?? '-'}/${final.source?.worker_ref ?? '-'} streamed==stored:${final.output === text}`);
  }));
  } finally {
    for (const ph of phones) await ph.w.stop();
  }
  const byWorker: Record<string, unknown> = {};
  for (const ph of phones) byWorker[ph.p.name] = { ref: ph.id.slice(0, 8), ...ph.w.snapshot };
  // eslint-disable-next-line no-console
  console.log('SIM_RESULT ' + JSON.stringify({ results, phones: byWorker }));
});
