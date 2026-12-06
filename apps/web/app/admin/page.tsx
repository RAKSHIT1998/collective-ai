'use client';
// Network administration. Every number comes from the coordinator's admin
// API; request content is never shown (the API does not return it). Every
// state-changing action requires a reason and is written to the audit log.
import { useState } from 'react';
import { api, fmt } from '@/lib/api';
import { Err, Shell, Stat, Status, useLoad } from '@/lib/ui';

type Tab = 'overview' | 'workers' | 'jobs' | 'models' | 'users' | 'credits' | 'community' | 'audit';

interface Overview {
  registered_users: number; active_devices_24h: number; online_workers: number; online_gpu_workers: number; online_mobile_workers: number;
  registered_workers: number; approved_models: number; total_jobs: number; completed_jobs: number; failed_jobs: number; expired_jobs: number;
  queued_jobs: number; running_jobs: number; tokens_generated: number; tokens_generated_24h: number;
  avg_time_to_first_token_ms_24h: number | null; avg_tokens_per_sec_24h: number | null; credits_charged_total: number; platform_fees_total: number;
}
interface Worker {
  id: string; owner_user_id: string; kind: string; name: string; region: string; status: string; online: boolean; accepting: boolean;
  max_concurrency: number; active_jobs: number; thermal_state: string; last_heartbeat_at: string | null; jobs_completed: number; jobs_failed: number;
  leases_expired: number; observed_tokens_per_sec: number; observed_ttft_ms: number; reliability: number; models: string[]; credits_earned: number;
  hardware?: { runtime?: string; accelerators?: string[] | null } | null;
  verifications_passed?: number; verifications_failed?: number;
}
interface Job { id: string; status: string; model: string; user_id: string; worker_id: string | null; attempts: number; prompt_tokens: number; completion_tokens: number; credits_charged: number; error: string | null; created_at: string; duration_ms: number }
interface Model { id: string; name: string; publisher: string; license: string; status: string; size_bytes: number; price_input_per_mtok: number; price_output_per_mtok: number; online_workers: number; commercial_use: boolean }
interface UserRow { id: string; email: string; display_name: string; role: string; plan: string; status: string; created_at: string; credit_balance: number; workers: number }
interface Ledger { id: number; user_id: string | null; account_kind: string; amount: number; kind: string; job_id: string | null; balance_after: number; memo: string; created_by: string | null; created_at: string }
interface Audit { id: number; actor_user_id: string | null; actor_worker_id: string | null; action: string; target_type: string; target_id: string; ip: string; request_id: string; metadata: unknown; created_at: string }

const short = (id: string | null | undefined) => (id ? id.slice(0, 8) : '—');
const ask = (q: string) => (typeof window !== 'undefined' ? window.prompt(q)?.trim() || null : null);

function OverviewTab() {
  const o = useLoad<{ overview: Overview; system_health: string; generated_at: string }>('/v1/admin/overview');
  const d = o.data?.overview;
  return (
    <>
      <Err e={o.error} />
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <span className="muted">{o.data ? <>System <Status value={o.data.system_health} /> · as of {fmt.date(o.data.generated_at)}</> : null}</span>
        <button className="secondary" onClick={o.reload}>Refresh</button>
      </div>
      <h3>Capacity</h3>
      <div className="grid">
        <Stat k="Online workers" v={fmt.n(d?.online_workers)} />
        <Stat k="GPU / server" v={fmt.n(d?.online_gpu_workers)} />
        <Stat k="Mobile" v={fmt.n(d?.online_mobile_workers)} />
        <Stat k="Registered workers" v={fmt.n(d?.registered_workers)} />
        <Stat k="Approved models" v={fmt.n(d?.approved_models)} />
      </div>
      <h3>Jobs</h3>
      <div className="grid">
        <Stat k="Queued" v={fmt.n(d?.queued_jobs)} />
        <Stat k="Running" v={fmt.n(d?.running_jobs)} />
        <Stat k="Completed" v={fmt.n(d?.completed_jobs)} />
        <Stat k="Failed" v={fmt.n(d?.failed_jobs)} />
        <Stat k="Expired (no capacity)" v={fmt.n(d?.expired_jobs)} />
        <Stat k="Success rate" v={d && d.total_jobs ? `${((d.completed_jobs / d.total_jobs) * 100).toFixed(1)}%` : '—'} />
      </div>
      <h3>Performance (24h, measured)</h3>
      <div className="grid">
        <Stat k="Tokens generated" v={fmt.n(d?.tokens_generated_24h)} />
        <Stat k="Avg time to first token" v={d?.avg_time_to_first_token_ms_24h != null ? `${Math.round(d.avg_time_to_first_token_ms_24h)} ms` : '—'} />
        <Stat k="Avg tokens / sec" v={d?.avg_tokens_per_sec_24h != null ? d.avg_tokens_per_sec_24h.toFixed(1) : '—'} />
      </div>
      <h3>Users & credits</h3>
      <div className="grid">
        <Stat k="Registered users" v={fmt.n(d?.registered_users)} />
        <Stat k="Active devices (24h)" v={fmt.n(d?.active_devices_24h)} />
        <Stat k="Credits charged (all time)" v={fmt.n(d?.credits_charged_total)} />
        <Stat k="Platform fees (credits)" v={fmt.n(d?.platform_fees_total)} />
      </div>
      <p className="faint" style={{ fontSize: 13, marginTop: 16 }}>Credits are internal units. No payment processing is connected, so there is no revenue to report.</p>
    </>
  );
}

function WorkersTab() {
  const w = useLoad<{ data: Worker[] }>('/v1/admin/workers');
  const [err, setErr] = useState<string | null>(null);
  const set = async (x: Worker, status: string) => {
    const reason = ask(`Reason for setting ${x.name} to ${status} (audit log):`);
    if (!reason) return;
    try { await api('POST', `/v1/admin/workers/${x.id}/status`, { status, reason }); void w.reload(); } catch (e) { setErr((e as Error).message); }
  };
  return (
    <>
      <Err e={err ?? w.error} />
      <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
        <table>
          <thead><tr><th>Worker</th><th>Status</th><th>Load</th><th>Thermal</th><th>Done / failed / expired</th><th>Reliability</th><th title="Spot checks by other owners' workers: passed / failed">Checks</th><th>tok/s</th><th>TTFT</th><th>Heartbeat</th><th /></tr></thead>
          <tbody>
            {(w.data?.data ?? []).map((x) => (
              <tr key={x.id}>
                <td><strong>{x.name}</strong><div className="faint mono">{short(x.id)} · {x.kind}{x.region ? ` · ${x.region}` : ''}{x.hardware?.accelerators?.length ? ` · ${x.hardware.accelerators.join('/')}` : ''}</div><div className="faint">{x.models.join(', ')}</div></td>
                <td><Status value={x.status} /> {x.online ? <span className="badge ok">online</span> : <span className="badge muted">offline</span>}</td>
                <td>{x.active_jobs}/{x.max_concurrency}</td>
                <td><Status value={x.thermal_state || 'unknown'} /></td>
                <td>{x.jobs_completed} / {x.jobs_failed} / {x.leases_expired}</td>
                <td>{(x.reliability * 100).toFixed(0)}%</td>
                <td>{x.verifications_passed ?? 0} / {x.verifications_failed ? <span className="badge bad">{x.verifications_failed}</span> : 0}</td>
                <td>{x.observed_tokens_per_sec ? x.observed_tokens_per_sec.toFixed(1) : '—'}</td>
                <td>{x.observed_ttft_ms ? `${Math.round(x.observed_ttft_ms)} ms` : '—'}</td>
                <td>{fmt.ago(x.last_heartbeat_at)}</td>
                <td className="row">
                  {x.status === 'active' ? <button className="danger" onClick={() => set(x, 'suspended')}>Suspend</button> : null}
                  {x.status === 'suspended' ? <button className="secondary" onClick={() => set(x, 'active')}>Reactivate</button> : null}
                  {x.status !== 'revoked' ? <button className="danger" onClick={() => set(x, 'revoked')}>Revoke</button> : null}
                </td>
              </tr>
            ))}
            {w.data && w.data.data.length === 0 ? <tr><td colSpan={11} className="faint">No workers registered.</td></tr> : null}
          </tbody>
        </table>
      </div>
    </>
  );
}

function JobsTab() {
  const [status, setStatus] = useState('');
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const j = useLoad<{ data: Job[] }>(`/v1/admin/jobs?limit=100&status=${encodeURIComponent(status)}&q=${encodeURIComponent(query)}`);
  const [err, setErr] = useState<string | null>(null);
  return (
    <>
      <form className="row" onSubmit={(e) => { e.preventDefault(); setQuery(q.trim()); }}>
        <select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status filter">
          <option value="">All statuses</option>
          {['QUEUED', 'ASSIGNED', 'ACCEPTED', 'RUNNING', 'RETRYING', 'COMPLETED', 'FAILED', 'EXPIRED', 'CANCELLED'].map((s) => <option key={s}>{s}</option>)}
        </select>
        <input placeholder="Job, user or worker id" value={q} onChange={(e) => setQ(e.target.value)} />
        <button type="submit" className="secondary">Search</button>
      </form>
      <p className="faint" style={{ fontSize: 13 }}>Prompts and outputs are not available to administrators.</p>
      <Err e={err ?? j.error} />
      <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
        <table>
          <thead><tr><th>Created</th><th>Job</th><th>Model</th><th>Status</th><th>Attempts</th><th>User</th><th>Worker</th><th>Tokens</th><th>Credits</th><th>Duration</th><th /></tr></thead>
          <tbody>
            {(j.data?.data ?? []).map((x) => (
              <tr key={x.id}>
                <td>{fmt.date(x.created_at)}</td><td className="mono">{short(x.id)}</td><td className="mono">{x.model}</td>
                <td><Status value={x.status} />{x.error ? <div className="faint">{x.error}</div> : null}</td>
                <td>{x.attempts}</td><td className="mono">{short(x.user_id)}</td><td className="mono">{short(x.worker_id)}</td>
                <td>{x.prompt_tokens}/{x.completion_tokens}</td><td>{x.credits_charged}</td><td>{x.duration_ms ? `${(x.duration_ms / 1000).toFixed(1)} s` : '—'}</td>
                <td>{['QUEUED', 'ASSIGNED', 'ACCEPTED', 'RUNNING', 'RETRYING'].includes(x.status) ? (
                  <button className="danger" onClick={async () => {
                    if (!confirm('Cancel this job? Reserved credits are released.')) return;
                    try { await api('POST', `/v1/admin/jobs/${x.id}/cancel`); void j.reload(); } catch (e) { setErr((e as Error).message); }
                  }}>Cancel</button>
                ) : null}</td>
              </tr>
            ))}
            {j.data && j.data.data.length === 0 ? <tr><td colSpan={11} className="faint">No jobs match.</td></tr> : null}
          </tbody>
        </table>
      </div>
    </>
  );
}

function ModelsTab() {
  const m = useLoad<{ data: Model[] }>('/v1/admin/models');
  const [err, setErr] = useState<string | null>(null);
  const setStatus = async (x: Model, status: string) => {
    let reviewed = false;
    if (status === 'approved') {
      reviewed = confirm(`Approve ${x.name}?\n\nConfirm that you have reviewed its license (${x.license}) for this use.`);
      if (!reviewed) return;
    }
    const note = ask(`Note for setting ${x.id} to ${status} (audit log):`);
    if (!note) return;
    try { await api('POST', `/v1/admin/models/${x.id}/status`, { status, license_reviewed: reviewed, note }); void m.reload(); } catch (e) { setErr((e as Error).message); }
  };
  const setPrice = async (x: Model) => {
    const i = ask(`Input price (credits per 1M tokens) for ${x.id}:`);
    const o = i ? ask('Output price (credits per 1M tokens):') : null;
    if (!i || !o || !/^\d+$/.test(i) || !/^\d+$/.test(o)) return;
    try { await api('POST', `/v1/admin/models/${x.id}/pricing`, { price_input_per_mtok: Number(i), price_output_per_mtok: Number(o) }); void m.reload(); } catch (e) { setErr((e as Error).message); }
  };
  return (
    <>
      <Err e={err ?? m.error} />
      <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
        <table>
          <thead><tr><th>Model</th><th>License</th><th>Size</th><th>Status</th><th>Workers</th><th>Price in/out</th><th /></tr></thead>
          <tbody>
            {(m.data?.data ?? []).map((x) => (
              <tr key={x.id}>
                <td><span className="mono">{x.id}</span><div className="faint">{x.name} · {x.publisher}</div></td>
                <td>{x.license}{x.commercial_use ? '' : <div className="warn">non-commercial</div>}</td>
                <td>{(x.size_bytes / 1e9).toFixed(2)} GB</td><td><Status value={x.status} /></td><td>{x.online_workers}</td>
                <td>{x.price_input_per_mtok} / {x.price_output_per_mtok}</td>
                <td className="row">
                  {x.status !== 'approved' ? <button className="secondary" onClick={() => setStatus(x, 'approved')}>Approve</button> : null}
                  {x.status === 'approved' ? <button className="danger" onClick={() => setStatus(x, 'deprecated')}>Deprecate</button> : null}
                  {x.status !== 'rejected' ? <button className="danger" onClick={() => setStatus(x, 'rejected')}>Reject</button> : null}
                  <button className="secondary" onClick={() => setPrice(x)}>Pricing</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function UsersTab() {
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const u = useLoad<{ data: UserRow[] }>(`/v1/admin/users?q=${encodeURIComponent(query)}`);
  const [err, setErr] = useState<string | null>(null);
  const setStatus = async (x: UserRow, status: string) => {
    const reason = ask(`Reason for setting ${x.email} to ${status} (audit log):`);
    if (!reason) return;
    try { await api('POST', `/v1/admin/users/${x.id}/status`, { status, reason }); void u.reload(); } catch (e) { setErr((e as Error).message); }
  };
  return (
    <>
      <form className="row" onSubmit={(e) => { e.preventDefault(); setQuery(q.trim()); }}>
        <input placeholder="Email or user id" value={q} onChange={(e) => setQ(e.target.value)} />
        <button type="submit" className="secondary">Search</button>
      </form>
      <Err e={err ?? u.error} />
      <div className="card" style={{ padding: 0, marginTop: 12 }}>
        <table>
          <thead><tr><th>User</th><th>Role</th><th>Plan</th><th>Status</th><th>Credits</th><th>Workers</th><th>Joined</th><th /></tr></thead>
          <tbody>
            {(u.data?.data ?? []).map((x) => (
              <tr key={x.id}>
                <td>{x.email}<div className="faint mono">{short(x.id)}</div></td><td>{x.role}</td><td>{x.plan}</td><td><Status value={x.status} /></td>
                <td>{fmt.n(x.credit_balance)}</td><td>{x.workers}</td><td>{fmt.date(x.created_at)}</td>
                <td>{x.role !== 'admin' ? (x.status === 'active'
                  ? <button className="danger" onClick={() => setStatus(x, 'suspended')}>Suspend</button>
                  : <button className="secondary" onClick={() => setStatus(x, 'active')}>Reactivate</button>) : null}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function CreditsTab() {
  const [userId, setUserId] = useState('');
  const l = useLoad<{ data: Ledger[] }>(`/v1/admin/credits/ledger?limit=200&user_id=${encodeURIComponent(userId)}`);
  const [form, setForm] = useState({ user_id: '', amount: '', kind: 'adjustment', reason: '' });
  const [err, setErr] = useState<string | null>(null);
  const [okMsg, setOk] = useState<string | null>(null);
  return (
    <>
      <div className="card">
        <strong>Adjust credits</strong>
        <p className="faint" style={{ fontSize: 13, margin: '4px 0 0' }}>Posts an append-only ledger entry. Audited; safe to retry (idempotent per submission).</p>
        <form onSubmit={async (e) => {
          e.preventDefault(); setErr(null); setOk(null);
          const amount = Number(form.amount);
          if (!Number.isInteger(amount) || amount === 0) return setErr('Amount must be a non-zero whole number.');
          if (!form.reason.trim()) return setErr('A reason is required.');
          try {
            await api('POST', '/v1/admin/credits/adjust', { ...form, amount, idempotency_key: `web-${Date.now()}-${Math.random().toString(36).slice(2)}` });
            setOk(`Posted ${amount} credits.`); setForm({ ...form, amount: '', reason: '' }); void l.reload();
          } catch (x) { setErr((x as Error).message); }
        }}>
          <div className="row">
            <div><label>User id</label><input value={form.user_id} onChange={(e) => setForm({ ...form, user_id: e.target.value })} style={{ width: 300 }} /></div>
            <div><label>Amount (+/-)</label><input value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} style={{ width: 120 }} /></div>
            <div><label>Kind</label><select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>{['adjustment', 'grant', 'refund', 'reversal'].map((k) => <option key={k}>{k}</option>)}</select></div>
            <div style={{ flex: 1 }}><label>Reason</label><input value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} style={{ width: '100%' }} /></div>
          </div>
          <div style={{ marginTop: 12 }}><button type="submit">Post entry</button></div>
        </form>
        {okMsg ? <p className="ok">{okMsg}</p> : null}
      </div>
      <Err e={err ?? l.error} />
      <h3>Ledger</h3>
      <div className="row" style={{ marginBottom: 8 }}><input placeholder="Filter by user id" value={userId} onChange={(e) => setUserId(e.target.value.trim())} style={{ width: 320 }} /></div>
      <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
        <table>
          <thead><tr><th>#</th><th>Time</th><th>Account</th><th>Kind</th><th>Amount</th><th>Balance after</th><th>Job</th><th>Memo</th></tr></thead>
          <tbody>
            {(l.data?.data ?? []).map((x) => (
              <tr key={x.id}>
                <td>{x.id}</td><td>{fmt.date(x.created_at)}</td><td className="mono">{x.account_kind === 'platform' ? 'platform' : short(x.user_id)}</td>
                <td>{x.kind}</td><td className={x.amount >= 0 ? 'ok' : ''}>{x.amount > 0 ? '+' : ''}{fmt.n(x.amount)}</td><td>{fmt.n(x.balance_after)}</td>
                <td className="mono">{short(x.job_id)}</td><td className="faint">{x.memo}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function AuditTab() {
  const [prefix, setPrefix] = useState('');
  const a = useLoad<{ data: Audit[] }>(`/v1/admin/audit?limit=200&action=${encodeURIComponent(prefix)}`);
  return (
    <>
      <div className="row"><input placeholder="Action prefix, e.g. worker." value={prefix} onChange={(e) => setPrefix(e.target.value.trim())} /></div>
      <Err e={a.error} />
      <div className="card" style={{ padding: 0, marginTop: 12, overflowX: 'auto' }}>
        <table>
          <thead><tr><th>Time</th><th>Action</th><th>Actor</th><th>Target</th><th>IP</th><th>Details</th></tr></thead>
          <tbody>
            {(a.data?.data ?? []).map((x) => (
              <tr key={x.id}>
                <td>{fmt.date(x.created_at)}</td><td className="mono">{x.action}</td>
                <td className="mono">{x.actor_user_id ? `user ${short(x.actor_user_id)}` : x.actor_worker_id ? `worker ${short(x.actor_worker_id)}` : 'system'}</td>
                <td className="mono">{x.target_type} {short(x.target_id)}</td><td className="mono">{x.ip || '—'}</td>
                <td className="mono faint" style={{ maxWidth: 360, wordBreak: 'break-all' }}>{x.metadata ? JSON.stringify(x.metadata) : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

interface CommunityReport {
  id: number; event_id: string; reason: string; status: string; created_at: string; reports_for_event: number;
  event: { id: string; pubkey: string; created_at: number; kind: string; channel?: string; content: string } | null;
}

// Moderation: removal is signed with the network key and applied by every
// relay. Direct-message text is never shown: relays only hold ciphertext.
function CommunityTab() {
  const [status, setStatus] = useState('open');
  const r = useLoad<{ data: CommunityReport[] }>(`/v1/admin/community/reports?status=${status}`);
  const [err, setErr] = useState<string | null>(null);
  const act = async (x: CommunityReport, action: 'remove' | 'dismiss') => {
    let body: object = {};
    if (action === 'remove') {
      const reason = ask('Reason for removing this from every relay (audit log):');
      if (!reason) return;
      body = { reason };
    }
    try { await api('POST', `/v1/admin/community/events/${x.event_id}/${action}`, body); void r.reload(); } catch (e) { setErr((e as Error).message); }
  };
  return (
    <>
      <Err e={err ?? r.error} />
      <div className="tabs" role="tablist" style={{ marginBottom: 12 }}>
        {['open', 'removed', 'dismissed'].map((s) => <button key={s} role="tab" aria-selected={status === s} className={status === s ? 'on' : ''} onClick={() => setStatus(s)}>{s}</button>)}
      </div>
      <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
        <table>
          <thead><tr><th>Reported</th><th>Reason</th><th>Content</th><th>Reports</th><th /></tr></thead>
          <tbody>
            {(r.data?.data ?? []).length === 0 ? <tr><td colSpan={5} className="faint">No {status} reports.</td></tr> : null}
            {(r.data?.data ?? []).map((x) => (
              <tr key={x.id}>
                <td>{fmt.date(x.created_at)}</td>
                <td>{x.reason}</td>
                <td style={{ maxWidth: 420 }}>
                  {x.event ? <>
                    <div className="faint mono">{x.event.kind}{x.event.channel ? ` · #${x.event.channel}` : ''} · author {x.event.pubkey.slice(0, 10)}…</div>
                    <div>{x.event.kind === 'dm' ? <span className="faint">(encrypted direct message: content not visible)</span> : x.event.content || <span className="faint">(deleted by author)</span>}</div>
                  </> : <span className="faint">(already removed)</span>}
                </td>
                <td>{x.reports_for_event}</td>
                <td style={{ whiteSpace: 'nowrap' }}>
                  {x.status === 'open' && x.event ? <>
                    <button className="danger" onClick={() => act(x, 'remove')}>Remove everywhere</button>{' '}
                    <button onClick={() => act(x, 'dismiss')}>Dismiss</button>
                  </> : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function Admin() {
  const [tab, setTab] = useState<Tab>('overview');
  const tabs: [Tab, string][] = [['overview', 'Overview'], ['workers', 'Workers'], ['jobs', 'Jobs'], ['models', 'Models'], ['users', 'Users'], ['credits', 'Credits'], ['community', 'Community'], ['audit', 'Audit log']];
  return (
    <>
      <h2>Network administration</h2>
      <div className="tabs" role="tablist">
        {tabs.map(([k, l]) => <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{l}</button>)}
      </div>
      {tab === 'overview' ? <OverviewTab /> : tab === 'workers' ? <WorkersTab /> : tab === 'jobs' ? <JobsTab /> : tab === 'models' ? <ModelsTab />
        : tab === 'users' ? <UsersTab /> : tab === 'credits' ? <CreditsTab /> : tab === 'community' ? <CommunityTab /> : <AuditTab />}
    </>
  );
}

export default function Page() {
  return <Shell admin>{() => <Admin />}</Shell>;
}
