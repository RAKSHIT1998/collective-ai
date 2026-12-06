'use client';
import { useState } from 'react';
import { fmt } from '@/lib/api';
import { Err, Shell, Stat, Status, useLoad } from '@/lib/ui';

interface Row { key: string; label?: string; kind?: string; status?: string; credits: number; jobs: number; tokens: number }
interface Earnings { days: number; credits: number; jobs: number; tokens: number; by_day: Row[]; by_worker: Row[]; by_model: Row[] }

/** One entry per UTC day in the range, zero where nothing was earned. */
function series(e: Earnings): Row[] {
  const have = new Map(e.by_day.map((r) => [r.key, r]));
  const now = new Date();
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Array.from({ length: e.days }, (_, i) => {
    const key = new Date(end - (e.days - 1 - i) * 86_400_000).toISOString().slice(0, 10);
    return have.get(key) ?? { key, credits: 0, jobs: 0, tokens: 0 };
  });
}

const kindLabel = (k?: string) => (k === 'gpu_server' ? 'Server' : k === 'mobile' ? 'Phone' : k ?? '');

function EarningsView() {
  const [days, setDays] = useState(30);
  const e = useLoad<Earnings>(`/v1/credits/earnings?days=${days}`, [days]);
  const s = e.data ? series(e.data) : [];
  const peak = Math.max(1, ...s.map((d) => d.credits));
  return (
    <>
      <h2>Earnings</h2>
      <p className="sub">Credits your contributed devices earned for completed jobs. Days are in UTC.</p>
      <div className="row" style={{ marginBottom: 12 }}>
        {[7, 30, 90].map((d) => (
          <button key={d} className={d === days ? '' : 'secondary'} onClick={() => setDays(d)}>{d} days</button>
        ))}
      </div>
      <Err e={e.error} />
      <div className="grid">
        <Stat k="Credits earned" v={e.data ? fmt.n(e.data.credits) : '—'} />
        <Stat k="Jobs completed" v={e.data ? fmt.n(e.data.jobs) : '—'} />
        <Stat k="Tokens generated" v={e.data ? fmt.n(e.data.tokens) : '—'} />
        <Stat k="Devices that earned" v={e.data ? fmt.n(e.data.by_worker.filter((w) => w.credits > 0).length) : '—'} />
      </div>

      <h3>Per day</h3>
      <div className="card">
        <svg viewBox={`0 0 ${Math.max(s.length, 1) * 10} 100`} preserveAspectRatio="none" style={{ width: '100%', height: 120 }}
          role="img" aria-label={`Credits earned per day over the last ${days} days`}>
          {s.map((d, i) => {
            const h = Math.max(1, (d.credits / peak) * 96);
            return (
              <rect key={d.key} x={i * 10 + 1} y={100 - h} width={8} height={h} rx={1}
                fill={d.credits > 0 ? 'var(--accent, #7C9CFF)' : 'var(--border, #232B3A)'}>
                <title>{`${d.key}: ${d.credits} credits, ${d.jobs} jobs`}</title>
              </rect>
            );
          })}
        </svg>
        <div className="row faint" style={{ justifyContent: 'space-between', fontSize: 12 }}>
          <span>{s[0]?.key}</span><span>{e.data && e.data.credits > 0 ? `best day ${fmt.n(peak)}` : ''}</span><span>today</span>
        </div>
      </div>

      <h3>By device</h3>
      <div className="card" style={{ padding: 0 }}>
        <table>
          <thead><tr><th>Device</th><th>Type</th><th>Status</th><th>Jobs</th><th>Tokens</th><th>Credits</th></tr></thead>
          <tbody>
            {(e.data?.by_worker ?? []).map((w) => (
              <tr key={w.key}>
                <td>{w.label}</td><td>{kindLabel(w.kind)}</td><td><Status value={w.status ?? ''} /></td>
                <td>{fmt.n(w.jobs)}</td><td>{fmt.n(w.tokens)}</td><td>{fmt.n(w.credits)}</td>
              </tr>
            ))}
            {e.data && e.data.by_worker.length === 0 ? <tr><td colSpan={6} className="faint">No completed jobs in this period.</td></tr> : null}
          </tbody>
        </table>
      </div>

      <h3>By model</h3>
      <div className="card" style={{ padding: 0 }}>
        <table>
          <thead><tr><th>Model</th><th>Jobs</th><th>Tokens</th><th>Credits</th></tr></thead>
          <tbody>
            {(e.data?.by_model ?? []).map((m) => (
              <tr key={m.key}><td>{m.label} <span className="faint mono">{m.key}</span></td><td>{fmt.n(m.jobs)}</td><td>{fmt.n(m.tokens)}</td><td>{fmt.n(m.credits)}</td></tr>
            ))}
            {e.data && e.data.by_model.length === 0 ? <tr><td colSpan={4} className="faint">No completed jobs in this period.</td></tr> : null}
          </tbody>
        </table>
      </div>
      <p className="faint" style={{ fontSize: 12 }}>Jobs your own devices ran for you count here but earn nothing.</p>
    </>
  );
}

export default function Page() {
  return <Shell>{() => <EarningsView />}</Shell>;
}
