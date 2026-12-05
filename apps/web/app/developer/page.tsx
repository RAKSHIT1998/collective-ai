'use client';
import { useState } from 'react';
import { api, COORDINATOR, fmt } from '@/lib/api';
import { Err, Shell, Stat, Status, useLoad } from '@/lib/ui';

interface Key { id: string; name: string; prefix: string; rate_limit_per_min: number; created_at: string; last_used_at: string | null; revoked_at: string | null; secret?: string }
interface Usage {
  daily: { day: string; requests: number; prompt_tokens: number; completion_tokens: number; credits: number }[];
  recent_requests: { job_id: string; api_key_prefix: string | null; model: string; status: string; prompt_tokens: number; completion_tokens: number; credits_charged: number; latency_ms: number | null; ttft_ms: number | null; error: string | null; created_at: string }[];
}
interface Balance { balance: number; reserved: number; available: number }
interface Model { id: string; name: string; online_workers: number; price_input_per_mtok: number; price_output_per_mtok: number; context_length: number }

function Developer() {
  const keys = useLoad<{ data: Key[] }>('/v1/developer/api-keys');
  const usage = useLoad<Usage>('/v1/developer/usage');
  const bal = useLoad<Balance>('/v1/credits/balance');
  const models = useLoad<{ data: Model[] }>('/v1/models');
  const [name, setName] = useState('');
  const [created, setCreated] = useState<Key | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const totals = (usage.data?.daily ?? []).reduce((a, d) => ({ r: a.r + d.requests, t: a.t + d.prompt_tokens + d.completion_tokens, c: a.c + d.credits }), { r: 0, t: 0, c: 0 });
  const example = models.data?.data.find((m) => m.online_workers > 0)?.id ?? models.data?.data[0]?.id ?? 'MODEL_ID';

  return (
    <>
      <h2>Developer</h2>
      <p className="sub">OpenAI-compatible chat completions served by the Collective network.</p>
      <div className="grid">
        <Stat k="Available credits" v={fmt.n(bal.data?.available)} />
        <Stat k="Requests (30 days)" v={usage.data ? fmt.n(totals.r) : '—'} />
        <Stat k="Tokens (30 days)" v={usage.data ? fmt.n(totals.t) : '—'} />
        <Stat k="Credits spent (30 days)" v={usage.data ? fmt.n(totals.c) : '—'} />
      </div>
      <Err e={bal.error ?? usage.error} />

      <h3>API keys</h3>
      <Err e={err ?? keys.error} />
      {created?.secret ? (
        <div className="notice">
          <strong>Copy this key now. It won’t be shown again.</strong>
          <pre style={{ marginTop: 8 }}>{created.secret}</pre>
          <button className="secondary" onClick={() => setCreated(null)}>Done</button>
        </div>
      ) : null}
      <form className="row" style={{ marginBottom: 12 }} onSubmit={async (e) => {
        e.preventDefault(); setErr(null);
        try {
          const k = await api<Key>('POST', '/v1/developer/api-keys', { name: name.trim() || 'key' });
          setCreated(k); setName(''); void keys.reload();
        } catch (x) { setErr((x as Error).message); }
      }}>
        <input placeholder="Key name" value={name} onChange={(e) => setName(e.target.value)} aria-label="Key name" />
        <button type="submit">Create key</button>
      </form>
      <div className="card" style={{ padding: 0 }}>
        <table>
          <thead><tr><th>Name</th><th>Prefix</th><th>Rate limit</th><th>Created</th><th>Last used</th><th /></tr></thead>
          <tbody>
            {(keys.data?.data ?? []).map((k) => (
              <tr key={k.id}>
                <td>{k.name}</td><td className="mono">{k.prefix}…</td><td>{k.rate_limit_per_min}/min</td>
                <td>{fmt.date(k.created_at)}</td><td>{fmt.ago(k.last_used_at)}</td>
                <td>{k.revoked_at ? <Status value="revoked" /> : (
                  <button className="danger" onClick={async () => {
                    if (!confirm(`Revoke "${k.name}"? Requests using it will fail immediately.`)) return;
                    try { await api('DELETE', `/v1/developer/api-keys/${k.id}`); void keys.reload(); } catch (x) { setErr((x as Error).message); }
                  }}>Revoke</button>
                )}</td>
              </tr>
            ))}
            {keys.data && keys.data.data.length === 0 ? <tr><td colSpan={6} className="faint">No keys yet.</td></tr> : null}
          </tbody>
        </table>
      </div>

      <h3>Quickstart</h3>
      <pre>{`curl ${COORDINATOR}/v1/chat/completions \\
  -H "Authorization: Bearer $COLLECTIVE_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"${example}","stream":true,"messages":[{"role":"user","content":"Hello"}]}'`}</pre>
      <p className="faint" style={{ fontSize: 13 }}>
        Requests run on contributor hardware, which must read the prompt to answer it. Don’t send secrets or personal data you aren’t permitted to share.
        Supported parameters and differences from OpenAI are listed in docs/api/openai-compatibility.md.
      </p>

      <h3>Models</h3>
      <div className="card" style={{ padding: 0 }}>
        <table>
          <thead><tr><th>Model</th><th>Context</th><th>Online workers</th><th>Input / output price (credits per 1M tokens)</th></tr></thead>
          <tbody>
            {(models.data?.data ?? []).map((m) => (
              <tr key={m.id}><td><span className="mono">{m.id}</span><div className="faint">{m.name}</div></td><td>{fmt.n(m.context_length)}</td>
                <td className={m.online_workers ? 'ok' : 'faint'}>{m.online_workers}</td><td>{fmt.n(m.price_input_per_mtok)} / {fmt.n(m.price_output_per_mtok)}</td></tr>
            ))}
          </tbody>
        </table>
      </div>

      <h3>Recent requests</h3>
      <div className="card" style={{ padding: 0 }}>
        <table>
          <thead><tr><th>Time</th><th>Model</th><th>Key</th><th>Status</th><th>Tokens (in/out)</th><th>TTFT</th><th>Latency</th><th>Credits</th></tr></thead>
          <tbody>
            {(usage.data?.recent_requests ?? []).map((r) => (
              <tr key={r.job_id}>
                <td>{fmt.date(r.created_at)}</td><td className="mono">{r.model}</td><td className="mono">{r.api_key_prefix ?? 'app'}</td>
                <td><Status value={r.status} />{r.error ? <div className="faint">{r.error}</div> : null}</td>
                <td>{r.prompt_tokens} / {r.completion_tokens}</td><td>{r.ttft_ms != null ? `${r.ttft_ms} ms` : '—'}</td>
                <td>{r.latency_ms != null ? `${(r.latency_ms / 1000).toFixed(1)} s` : '—'}</td><td>{r.credits_charged}</td>
              </tr>
            ))}
            {usage.data && usage.data.recent_requests.length === 0 ? <tr><td colSpan={8} className="faint">No requests yet.</td></tr> : null}
          </tbody>
        </table>
      </div>
    </>
  );
}

export default function Page() {
  return <Shell>{() => <Developer />}</Shell>;
}
