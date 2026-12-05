'use client';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { COORDINATOR, login, session } from '@/lib/api';

export default function SignIn() {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => { if (session.get()) router.replace('/developer'); }, [router]);

  return (
    <div className="center">
      <form className="card" style={{ width: 380 }} onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true); setErr(null);
        try {
          const u = await login(email.trim(), password);
          router.replace(u.role === 'admin' ? '/admin' : '/developer');
        } catch (x) { setErr((x as Error).message); } finally { setBusy(false); }
      }}>
        <h2>Collective AI Console</h2>
        <p className="sub">Developer keys and usage; network administration for admins.</p>
        {err ? <div className="error" role="alert">{err}</div> : null}
        <label htmlFor="email">Email</label>
        <input id="email" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} style={{ width: '100%' }} />
        <label htmlFor="pw">Password</label>
        <input id="pw" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} style={{ width: '100%' }} />
        <div style={{ marginTop: 16 }}><button disabled={busy} type="submit" style={{ width: '100%' }}>{busy ? 'Signing in…' : 'Sign in'}</button></div>
        <p className="faint" style={{ fontSize: 12, marginTop: 14 }}>
          Accounts are created in the mobile app or via <code>POST /v1/auth/register</code>. Coordinator: <span className="mono">{COORDINATOR}</span>
        </p>
      </form>
    </div>
  );
}
