// Runs the phone-worker code (src/core/mobileWorker.ts) against a live
// coordinator. On a phone the runtime is llama.rn; here it is llama-server
// with the same verified GGUF, so the protocol, scheduling, lease checks,
// streaming, completion and gate handling are all exercised for real.
// Enabled only when LIVE_COORDINATOR_URL and LIVE_LLAMA_URL are set.
import { webcrypto } from 'crypto';
import { ApiClient, MemoryTokenStore } from '../src/core/api';
import { followJob, newIdempotencyKey } from '../src/core/jobs';
import { fetchTransport } from '../src/core/nodeTransport';
import { verifyManifest } from '../src/core/verify';
import { MobileWorker, registerMobileWorker, WorkerRuntime, WorkerStats } from '../src/core/mobileWorker';

const BASE = process.env.LIVE_COORDINATOR_URL;
const LLAMA = process.env.LIVE_LLAMA_URL;
const MODEL = process.env.LIVE_MODEL ?? 'qwen2.5-0.5b-instruct-q4_k_m';
const live = BASE && LLAMA ? describe : describe.skip;
const random = (n: number) => webcrypto.getRandomValues(new Uint8Array(n));
const hardware = { os: 'android', arch: 'arm64', cpu_model: 'test-harness', cpu_cores: 8, ram_total_mb: 8192 };

/** llama-server's OpenAI endpoint standing in for llama.rn. */
function llamaServerRuntime(slug: string, sha: string, delayMs = 0): WorkerRuntime {
  return {
    modelSlug: slug, modelSha256: sha,
    // llama-server here runs on the CPU, so that is what the phone reports.
    accelerators: () => ['cpu'],
    async generate(messages, params, onText, signal) {
      const res = await fetch(`${LLAMA}/v1/chat/completions`, {
        method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages, max_tokens: params.max_tokens, temperature: params.temperature ?? 0, stream: true, stream_options: { include_usage: true } }),
      });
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
          if (ch?.delta?.content) { onText(ch.delta.content); if (delayMs) await new Promise((r) => setTimeout(r, delayMs)); }
          if (ch?.finish_reason) finish = ch.finish_reason;
          if (j.usage) { pt = j.usage.prompt_tokens; ct = j.usage.completion_tokens; }
        }
      }
      return { finishReason: finish, promptTokens: pt, completionTokens: ct };
    },
  };
}

async function user(prefix: string) {
  const api = new ApiClient({ baseUrl: BASE!, tokens: new MemoryTokenStore() });
  await api.register(`${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.test`, 'mobile-worker-live-pass', prefix);
  return api;
}

live('phone as a worker (mobile worker code → coordinator → requester)', () => {
  jest.setTimeout(180_000);
  let worker: MobileWorker | undefined;
  afterEach(async () => { await worker?.stop(); worker = undefined; });

  async function enroll(gate: () => Promise<{ ok: boolean; reason?: string }>, delayMs = 0) {
    const owner = await user('phone-owner');
    const { current_policy_version } = await owner.consents();
    await owner.recordConsent('compute_contribution', true, current_policy_version, 'live-test');
    const { token } = await owner.enrollmentToken('live-phone');
    const info = await owner.networkInfo();
    const m = verifyManifest(info.coordinator_public_key, await owner.manifest(MODEL));
    const identity = await registerMobileWorker({ baseUrl: BASE!, enrollmentToken: token, name: 'live-test-phone', hardware, random });
    const states: WorkerStats[] = [];
    worker = new MobileWorker({ identity, runtime: llamaServerRuntime(m.slug, m.sha256, delayMs), gate, random, hardware,
      heartbeatMs: 1000, gateCheckMs: 200, onStats: (s) => states.push(s) });
    worker.start();
    // Wait until the coordinator counts a mobile worker online.
    for (let i = 0; i < 30; i++) {
      const st = await owner.networkStatus();
      if (st.mobile_workers > 0) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    return { owner, identity, states };
  }

  async function requester() {
    const api = await user('phone-requester');
    const { current_policy_version } = await api.consents();
    await api.recordConsent('shared_inference', true, current_policy_version, 'live-test');
    return api;
  }

  it('is preferred over servers, streams a real answer and is paid', async () => {
    const { owner, identity } = await enroll(async () => ({ ok: true }));
    const api = await requester();
    const net = await api.networkStatus();
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ online_before_submit: { gpu_workers: net.gpu_workers, mobile_workers: net.mobile_workers } }));
    const job = await api.submitJob({ model: MODEL, idempotencyKey: newIdempotencyKey(), max_tokens: 48, temperature: 0,
      messages: [{ role: 'user', content: 'Name three colours of the rainbow.' }] });
    const final = await followJob({ api, transport: fetchTransport, jobId: job.id, signal: new AbortController().signal, onUpdate: () => undefined });
    const server = await api.job(job.id);
    const mine = (await owner.myWorkers()).data as Array<{ id: string; jobs_completed: number; credits_earned: number; kind: string }>;
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ status: final.status, text: final.text, source: server.source, usage: final.usage, worker: mine[0], stats: worker!.snapshot }));
    expect(final.status).toBe('COMPLETED');
    expect(final.text.length).toBeGreaterThan(0);
    expect(server.output).toBe(final.text);
    expect(server.source?.worker_kind).toBe('mobile');
    expect(mine[0].id).toBe(identity.workerId);
    expect(mine[0].jobs_completed).toBeGreaterThanOrEqual(1);
    expect(mine[0].credits_earned).toBeGreaterThan(0);
  });

  it('fails the attempt as retryable when the phone stops being eligible mid-answer', async () => {
    let eligible = true;
    const { states } = await enroll(async () => (eligible ? { ok: true } : { ok: false, reason: 'unplugged from charger' }), 150);
    const api = await requester();
    const job = await api.submitJob({ model: MODEL, idempotencyKey: newIdempotencyKey(), max_tokens: 200, temperature: 0,
      messages: [{ role: 'user', content: 'Write a long paragraph about rivers.' }] });
    for (let i = 0; i < 100 && !states.some((s) => s.state === 'working'); i++) await new Promise((r) => setTimeout(r, 100));
    expect(states.some((s) => s.state === 'working')).toBe(true);
    eligible = false;
    for (let i = 0; i < 50 && worker!.snapshot.jobsFailed === 0; i++) await new Promise((r) => setTimeout(r, 100));
    expect(worker!.snapshot.jobsFailed).toBe(1);
    const j = await api.job(job.id);
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ after_gate_closed: { status: j.status, attempts: j.attempts, error: j.error } }));
    // Handed back for another worker (re-queued, or already re-assigned if a
    // server is online) instead of failing for the user.
    expect(j.status).not.toMatch(/FAILED|CANCELLED|EXPIRED/);
    expect(j.error).toBeNull();
    await api.cancelJob(job.id).catch(() => undefined); // release the hold if still running
  });

  // Only with SCHEDULER_MOBILE_ONLY=true on the coordinator and a server worker online.
  (process.env.LIVE_MOBILE_ONLY === '1' ? it : it.skip)('on a phones-only network, jobs wait for a phone instead of using a server', async () => {
    const api = await requester();
    const net = await api.networkStatus();
    expect(net.gpu_workers).toBeGreaterThan(0); // a server is online and could take it
    const job = await api.submitJob({ model: MODEL, idempotencyKey: newIdempotencyKey(), max_tokens: 32, temperature: 0,
      messages: [{ role: 'user', content: 'Name two planets.' }] });
    await new Promise((r) => setTimeout(r, 4000));
    const waiting = await api.job(job.id);
    expect(waiting.status).toBe('QUEUED');
    const { owner, identity } = await enroll(async () => ({ ok: true }));
    const final = await followJob({ api, transport: fetchTransport, jobId: job.id, signal: new AbortController().signal, onUpdate: () => undefined });
    const done = await api.job(job.id);
    const mine = (await owner.myWorkers()).data as Array<{ id: string; hardware?: { accelerators?: string[] } }>;
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ mobile_only: { status_without_phone: waiting.status, final: final.status, text: final.text, worker_kind: done.source?.worker_kind, accelerators: mine[0]?.hardware?.accelerators } }));
    expect(final.status).toBe('COMPLETED');
    expect(done.source?.worker_kind).toBe('mobile');
    expect(mine[0].id).toBe(identity.workerId);
    expect(mine[0].hardware?.accelerators).toEqual(['cpu']);
  });

  it('stops when its owner revokes it', async () => {
    const { owner, identity, states } = await enroll(async () => ({ ok: true }));
    await owner.revokeWorker(identity.workerId);
    for (let i = 0; i < 50 && worker!.snapshot.state !== 'error'; i++) await new Promise((r) => setTimeout(r, 100));
    expect(worker!.snapshot.state).toBe('error');
    expect(worker!.snapshot.detail).toMatch(/refused/);
    const st = await owner.networkStatus();
    expect(states.length).toBeGreaterThan(0);
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ after_revoke: { detail: worker!.snapshot.detail, mobile_workers: st.mobile_workers } }));
  });
});
