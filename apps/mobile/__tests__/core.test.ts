import { ed25519 } from '@noble/curves/ed25519';
import { SSEParser, SSEEvent } from '../src/core/sse';
import { applyEvent, initialView, followJob, StreamTransport, newIdempotencyKey } from '../src/core/jobs';
import { decideRoute, RoutingInputs } from '../src/core/routing';
import { verifyManifest, StreamingSHA256 } from '../src/core/verify';
import { ApiClient, MemoryTokenStore } from '../src/core/api';

const b64url = (b: Uint8Array) => Buffer.from(b).toString('base64url');

describe('SSEParser', () => {
  it('handles events split across arbitrary chunk boundaries and keepalives', () => {
    const out: SSEEvent[] = [];
    const p = new SSEParser((e) => out.push(e));
    const raw = ': keepalive\n\nid: 1\nevent: delta\ndata: {"text":"a"}\n\nid: 2\r\nevent: status\r\ndata: {"status":"COMPLETED"}\r\n\r\n';
    for (const ch of raw) p.push(ch); // one character at a time
    expect(out).toEqual([
      { id: '1', event: 'delta', data: '{"text":"a"}' },
      { id: '2', event: 'status', data: '{"status":"COMPLETED"}' },
    ]);
  });
});

describe('job reducer', () => {
  it('accumulates deltas, ignores replayed events, and resets on retry', () => {
    let v = initialView('j');
    v = applyEvent(v, 1, 'status', { status: 'ASSIGNED', attempt: 1, worker_kind: 'gpu_server', worker_ref: 'ab', region: 'eu' });
    v = applyEvent(v, 2, 'delta', { text: 'Hel' });
    v = applyEvent(v, 2, 'delta', { text: 'Hel' }); // duplicate after reconnect
    expect(v.text).toBe('Hel');
    expect(v.source?.worker_kind).toBe('gpu_server');
    v = applyEvent(v, 3, 'status', { status: 'RETRYING', reset_output: true });
    expect(v.text).toBe('');
    expect(v.restarted).toBe(true);
    v = applyEvent(v, 4, 'delta', { text: 'Hello' });
    v = applyEvent(v, 5, 'status', { status: 'COMPLETED', finish_reason: 'stop' });
    expect(v).toMatchObject({ text: 'Hello', status: 'COMPLETED', finishReason: 'stop', lastSeq: 5 });
  });
});

describe('followJob', () => {
  it('reconnects after a dropped stream and resumes from the last sequence', async () => {
    const urls: string[] = [];
    const script = [
      'id: 1\nevent: delta\ndata: {"text":"one "}\n\n', // then the connection drops
      'id: 2\nevent: delta\ndata: {"text":"two"}\n\nid: 3\nevent: status\ndata: {"status":"COMPLETED"}\n\n',
    ];
    let call = 0;
    const transport: StreamTransport = async (url, _h, onText) => {
      urls.push(url);
      const chunk = script[call++];
      onText(chunk);
      if (call === 1) throw new TypeError('network lost');
      return { status: 200 };
    };
    const api = new ApiClient({ baseUrl: 'http://x', tokens: new MemoryTokenStore() });
    const v = await followJob({ api, transport, jobId: 'j', onUpdate: () => {}, signal: new AbortController().signal, sleep: async () => {} });
    expect(v.text).toBe('one two');
    expect(v.status).toBe('COMPLETED');
    expect(urls[0]).toContain('after=0');
    expect(urls[1]).toContain('after=1');
  });
});

describe('routing policy', () => {
  const base: RoutingInputs = { preference: 'prefer_shared', sharedConsent: true, conversationPrivacy: 'shared_allowed',
    localModelReady: true, online: true, sharedAvailable: true, thermalOk: true };
  it('never routes to shared without consent or in local-only conversations', () => {
    expect(decideRoute({ ...base, sharedConsent: false })).toMatchObject({ kind: 'run', route: 'local' });
    expect(decideRoute({ ...base, conversationPrivacy: 'local_only' })).toMatchObject({ kind: 'run', route: 'local' });
    expect(decideRoute({ ...base, preference: 'local_only', localModelReady: false })).toMatchObject({ kind: 'blocked', action: 'download_model' });
  });
  it('asks instead of silently switching when the preferred route is unavailable', () => {
    expect(decideRoute({ ...base, sharedAvailable: false })).toMatchObject({ kind: 'ask', options: ['local'] });
    expect(decideRoute({ ...base, online: false })).toMatchObject({ kind: 'ask', options: ['local'] });
    expect(decideRoute({ ...base, preference: 'prefer_local', localModelReady: false })).toMatchObject({ kind: 'ask', options: ['shared'] });
  });
  it('works offline with a local model', () => {
    expect(decideRoute({ ...base, preference: 'prefer_local', online: false })).toMatchObject({ kind: 'run', route: 'local' });
  });
});

describe('model integrity', () => {
  const priv = ed25519.utils.randomPrivateKey();
  const pub = b64url(ed25519.getPublicKey(priv));
  const sign = (m: object) => {
    const payload = Buffer.from(JSON.stringify(m));
    const msg = Buffer.concat([Buffer.from('collective-manifest-v1\n'), payload]);
    return { manifest: m as any, payload: b64url(payload), signature: b64url(ed25519.sign(msg, priv)), key_id: 'k' };
  };
  const good = { slug: 'm', sha256: 'a'.repeat(64), format: 'gguf' };
  it('accepts a correctly signed manifest', () => {
    expect(verifyManifest(pub, sign(good)).sha256).toBe('a'.repeat(64));
  });
  it('rejects tampered manifests and foreign keys', () => {
    const sm = sign(good);
    sm.payload = sign({ ...good, sha256: 'b'.repeat(64) }).payload;
    expect(() => verifyManifest(pub, sm)).toThrow(/signature/);
    const other = b64url(ed25519.getPublicKey(ed25519.utils.randomPrivateKey()));
    expect(() => verifyManifest(other, sign(good))).toThrow(/signature/);
  });
  it('computes SHA-256 incrementally', () => {
    const h = new StreamingSHA256();
    h.update(new TextEncoder().encode('ab'));
    h.update(new TextEncoder().encode('c'));
    expect(h.hex()).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

describe('ApiClient', () => {
  it('refreshes once on token expiry and retries', async () => {
    const store = new MemoryTokenStore();
    await store.save({ access_token: 'old', refresh_token: 'r1', access_token_expires_at: '', user: {} as any });
    const calls: string[] = [];
    const fetchImpl = (async (url: string, init: any) => {
      calls.push(`${init.method} ${url} ${init.headers.Authorization ?? ''}`);
      const json = (s: number, b: any) => new Response(JSON.stringify(b), { status: s });
      if (url.endsWith('/v1/auth/refresh')) return json(200, { access_token: 'new', refresh_token: 'r2', access_token_expires_at: '', user: {} });
      if (init.headers.Authorization === 'Bearer old') return json(401, { error: { code: 'token_expired', message: 'x' } });
      return json(200, { balance: 5, reserved: 0, available: 5 });
    }) as any;
    const api = new ApiClient({ baseUrl: 'http://x', tokens: store, fetchImpl });
    expect((await api.balance()).balance).toBe(5);
    expect(calls).toHaveLength(3);
    expect((await store.load())?.refresh_token).toBe('r2');
  });
  it('idempotency keys are unique', () => {
    const keys = new Set(Array.from({ length: 1000 }, () => newIdempotencyKey()));
    expect(keys.size).toBe(1000);
  });
});

import { parseBlocks } from '../src/core/markdown';

describe('markdown blocks', () => {
  it('parses fences, headings, lists and paragraphs', () => {
    const b = parseBlocks('# Title\n\nSome *text*\nmore\n\n- a\n2. b\n```ts\nconst x = 1;\n```\nend');
    expect(b.map((x) => x.kind)).toEqual(['h', 'p', 'li', 'li', 'code', 'p']);
    expect(b[4]).toEqual({ kind: 'code', lang: 'ts', text: 'const x = 1;' });
    expect(b[3]).toMatchObject({ marker: '2.' });
  });
  it('renders an unterminated fence while streaming', () => {
    expect(parseBlocks('```py\nprint(1)')).toEqual([{ kind: 'code', lang: 'py', text: 'print(1)' }]);
  });
});
