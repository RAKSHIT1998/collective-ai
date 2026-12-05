// Browser client for the coordinator. Tokens live in sessionStorage (cleared
// when the tab closes) and are refreshed once on expiry.
export const COORDINATOR = (process.env.NEXT_PUBLIC_COORDINATOR_URL ?? 'http://localhost:8080').replace(/\/+$/, '');

export interface User { id: string; email: string; display_name: string; role: string; plan: string }
interface Tokens { access_token: string; refresh_token: string; user: User }

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

const KEY = 'collective.web.tokens';
export const session = {
  get(): Tokens | null {
    if (typeof window === 'undefined') return null;
    const s = sessionStorage.getItem(KEY);
    return s ? (JSON.parse(s) as Tokens) : null;
  },
  set(t: Tokens | null) {
    if (t) sessionStorage.setItem(KEY, JSON.stringify(t));
    else sessionStorage.removeItem(KEY);
  },
};

async function raw<T>(method: string, path: string, body?: unknown, token?: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(COORDINATOR + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'network_error', `Can't reach the coordinator at ${COORDINATOR}.`);
  }
  if (res.status === 204) return undefined as T;
  const json = await res.json().catch(() => undefined);
  if (!res.ok) throw new ApiError(res.status, json?.error?.code ?? `http_${res.status}`, json?.error?.message ?? 'Request failed');
  return json as T;
}

let refreshing: Promise<Tokens | null> | null = null;
async function refresh(): Promise<Tokens | null> {
  const cur = session.get();
  if (!cur) return null;
  refreshing ??= raw<Tokens>('POST', '/v1/auth/refresh', { refresh_token: cur.refresh_token })
    .then((t) => { session.set(t); return t; })
    .catch(() => { session.set(null); return null; })
    .finally(() => { refreshing = null; });
  return refreshing;
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const t = session.get();
  try {
    return await raw<T>(method, path, body, t?.access_token);
  } catch (e) {
    if (e instanceof ApiError && e.status === 401 && t) {
      const n = await refresh();
      if (n) return raw<T>(method, path, body, n.access_token);
    }
    throw e;
  }
}

export async function login(email: string, password: string): Promise<User> {
  const t = await raw<Tokens>('POST', '/v1/auth/login', { email, password });
  session.set(t);
  return t.user;
}

export async function logout(): Promise<void> {
  try { await api('POST', '/v1/auth/logout'); } finally { session.set(null); }
}

export const fmt = {
  n: (v: number | null | undefined) => (typeof v === 'number' ? v.toLocaleString() : '—'),
  date: (s: string | null | undefined) => (s ? new Date(s).toLocaleString() : '—'),
  ago: (s: string | null | undefined) => {
    if (!s) return 'never';
    const d = (Date.now() - new Date(s).getTime()) / 1000;
    return d < 60 ? `${Math.round(d)}s ago` : d < 3600 ? `${Math.round(d / 60)}m ago` : d < 86400 ? `${Math.round(d / 3600)}h ago` : `${Math.round(d / 86400)}d ago`;
  },
};
