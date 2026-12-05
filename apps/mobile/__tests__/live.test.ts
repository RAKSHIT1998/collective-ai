// Runs the app's real networking code against a live coordinator + worker.
// Enabled only when LIVE_COORDINATOR_URL is set (see scripts/e2e.sh).
import { ApiClient, MemoryTokenStore } from '../src/core/api';
import { followJob, newIdempotencyKey, JobView } from '../src/core/jobs';
import { fetchTransport } from '../src/core/nodeTransport';
import { verifyManifest } from '../src/core/verify';

const BASE = process.env.LIVE_COORDINATOR_URL;
const MODEL = process.env.LIVE_MODEL ?? 'qwen2.5-0.5b-instruct-q4_k_m';
const live = BASE ? describe : describe.skip;

live('live shared inference (app client → coordinator → worker)', () => {
  jest.setTimeout(120_000);
  it('streams a real answer, survives a mid-stream disconnect, and reports the source honestly', async () => {
    const api = new ApiClient({ baseUrl: BASE!, tokens: new MemoryTokenStore() });
    await api.register(`app-${Date.now()}@example.test`, 'app-live-test-password', 'App test');
    const info = await api.networkInfo();
    const m = verifyManifest(info.coordinator_public_key, await api.manifest(MODEL));
    expect(m.slug).toBe(MODEL);
    const { current_policy_version } = await api.consents();
    await api.recordConsent('shared_inference', true, current_policy_version, 'live-test');

    const job = await api.submitJob({ model: MODEL, idempotencyKey: newIdempotencyKey(), max_tokens: 64, temperature: 0,
      messages: [{ role: 'user', content: 'Explain in one sentence what a GPU does.' }] });

    // First connection: abort after the first text arrives (simulates the
    // phone losing signal / the app being backgrounded).
    const ac1 = new AbortController();
    let partial: JobView | undefined;
    await followJob({ api, transport: fetchTransport, jobId: job.id, signal: ac1.signal,
      onUpdate: (v) => { if (v.text && !partial) { partial = v; ac1.abort(); } } }).catch(() => undefined);

    // Reconnect from the last applied sequence number.
    const updates: JobView[] = [];
    const final = await followJob({ api, transport: fetchTransport, jobId: job.id, fromSeq: partial?.lastSeq ?? 0,
      signal: new AbortController().signal, onUpdate: (v) => updates.push(v) });
    const server = await api.job(job.id);
    const resumedText = (partial?.text ?? '') + final.text;
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ status: final.status, text: resumedText, source: server.source, usage: final.usage,
      resumed_from_seq: partial?.lastSeq }, null, 2));
    expect(final.status).toBe('COMPLETED');
    expect(resumedText).toBe(server.output); // nothing lost, nothing duplicated
    expect(server.source?.execution).toBe('shared');
    expect(server.completion_tokens).toBeGreaterThan(0);
  });
});
