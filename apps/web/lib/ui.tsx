'use client';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, logout, session, User } from './api';

/** Gate: requires a signed-in user (and admin role when asked). */
export function Shell({ admin, children }: { admin?: boolean; children: (u: User) => React.ReactNode }) {
  const router = useRouter();
  const path = usePathname();
  const [user, setUser] = useState<User | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (!session.get()) { router.replace('/console'); return; }
    api<User>('GET', '/v1/me').then(setUser).catch((e: ApiError) => {
      if (e.status === 401) { session.set(null); router.replace('/console'); } else setErr(e.message);
    });
  }, [router]);

  if (err) return <div className="center"><div className="error">{err}</div></div>;
  if (!user) return <div className="center faint">Loading…</div>;
  const isAdmin = user.role === 'admin';
  return (
    <div className="shell">
      <aside className="side">
        <h1><Link href="/" style={{ color: 'inherit' }}>Collective AI</Link></h1>
        <nav>
          <Link href="/developer" className={path === '/developer' ? 'on' : ''}>Developer</Link>
          <Link href="/earnings" className={path === '/earnings' ? 'on' : ''}>Earnings</Link>
          <Link href="/community">Community</Link>
          {isAdmin ? <Link href="/admin" className={path === '/admin' ? 'on' : ''}>Admin</Link> : null}
        </nav>
        <div className="who">{user.email}<br />{user.role}</div>
        <div style={{ marginTop: 12 }}>
          <button className="secondary" onClick={async () => { await logout(); router.replace('/console'); }}>Sign out</button>
        </div>
      </aside>
      <main>
        {admin && !isAdmin ? <div className="error">This area requires an administrator account.</div> : children(user)}
      </main>
    </div>
  );
}

/** Loads data with explicit loading/error states; never shows placeholder numbers. */
export function useLoad<T>(path: string | null, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const reload = useCallback(async () => {
    if (!path) return;
    setLoading(true);
    try {
      setData(await api<T>('GET', path));
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [path]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { void reload(); }, [reload, ...deps]); // eslint-disable-line react-hooks/exhaustive-deps
  return { data, error, loading, reload };
}

export function Status({ value }: { value: string }) {
  const tone = ['COMPLETED', 'healthy', 'active', 'approved', 'online', 'nominal'].includes(value) ? 'ok'
    : ['FAILED', 'EXPIRED', 'suspended', 'revoked', 'rejected', 'critical', 'serious'].includes(value) ? 'bad'
    : ['QUEUED', 'degraded', 'RETRYING', 'pending', 'deprecated', 'fair', 'CANCELLED'].includes(value) ? 'warn' : 'muted';
  return <span className={`badge ${tone}`}>{value}</span>;
}

export function Stat({ k, v }: { k: string; v: React.ReactNode }) {
  return <div className="card stat"><div className="k">{k}</div><div className="v">{v}</div></div>;
}

export function Err({ e }: { e: string | null }) {
  return e ? <div className="error" role="alert">{e}</div> : null;
}
