'use client';
// Shared pieces of the public site: the living mesh background, the top
// bar, and a live readout of the real network (nothing here is invented:
// it shows what the coordinator and relays report, or that they're offline).
import Link from 'next/link';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Globe, GlobeNode } from './globe';
import { Icon } from './icons';
import { useTheme } from './theme';
import { parsePost, parseProfile } from '@core/community';
import { RelayPool } from '@core/relays';
import { COORDINATOR } from './api';
import { relayUrls } from './community';

export const REPO = 'https://github.com/RAKSHIT1998/collective-ai';

/** Drifting nodes linked when close: a picture of peers finding each other. */
export function Mesh() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const cv = ref.current!;
    const ctx = cv.getContext('2d')!;
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let w = 0, h = 0, raf = 0;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    type N = { x: number; y: number; vx: number; vy: number; r: number; hue: number };
    let nodes: N[] = [];
    const resize = () => {
      w = cv.clientWidth; h = cv.clientHeight;
      cv.width = w * dpr; cv.height = h * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const n = Math.round(Math.min(110, (w * h) / 16000));
      nodes = Array.from({ length: n }, () => ({
        x: Math.random() * w, y: Math.random() * h, vx: (Math.random() - .5) * .35, vy: (Math.random() - .5) * .35,
        r: Math.random() * 1.8 + .8, hue: [186, 262, 316][Math.floor(Math.random() * 3)],
      }));
    };
    const frame = () => {
      ctx.clearRect(0, 0, w, h);
      for (const a of nodes) {
        if (!still) { a.x += a.vx; a.y += a.vy; }
        if (a.x < 0 || a.x > w) a.vx *= -1;
        if (a.y < 0 || a.y > h) a.vy *= -1;
      }
      for (let i = 0; i < nodes.length; i++) {
        for (let j = i + 1; j < nodes.length; j++) {
          const a = nodes[i], b = nodes[j];
          const d = Math.hypot(a.x - b.x, a.y - b.y);
          if (d < 150) {
            ctx.strokeStyle = `hsla(${a.hue}, 100%, 70%, ${(1 - d / 150) * .28})`;
            ctx.lineWidth = .7;
            ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
          }
        }
      }
      for (const a of nodes) {
        ctx.fillStyle = `hsla(${a.hue}, 100%, 72%, .9)`;
        ctx.shadowColor = `hsla(${a.hue}, 100%, 60%, 1)`; ctx.shadowBlur = 10;
        ctx.beginPath(); ctx.arc(a.x, a.y, a.r, 0, Math.PI * 2); ctx.fill();
      }
      ctx.shadowBlur = 0;
      if (!still) raf = requestAnimationFrame(frame);
    };
    resize(); frame();
    window.addEventListener('resize', resize);
    return () => { cancelAnimationFrame(raf); window.removeEventListener('resize', resize); };
  }, []);
  return <><canvas ref={ref} className="fx-mesh" style={{ width: '100vw', height: '100vh' }} aria-hidden /><div className="fx-grid" aria-hidden /></>;
}

export function Nav({ app }: { app?: boolean }) {
  return (
    <nav className="fx-nav fx-layer">
      <Link href="/" className="fx-logo"><i />COLLECTIVE</Link>
      <div className="links">
        {!app ? <>
          <a href="#free" className="hide-sm">Manifesto</a>
          <a href="#benefits" className="hide-sm">Benefits</a>
          <a href="#how" className="hide-sm">How it works</a>
          <a href="#devices" className="hide-sm">Devices</a>
        </> : null}
        <a href={REPO} className="hide-sm" target="_blank" rel="noreferrer">Source</a>
        <Link href="/console" className="hide-sm">Console</Link>
        <ThemeButton />
        {app ? null : <><Link href="/community">Log in</Link><Link href="/community?signup" className="fx-btn small">Sign up</Link></>}
      </div>
    </nav>
  );
}

function ThemeButton() {
  const t = useTheme();
  return (
    <button className="ig-icon" style={{ color: 'var(--fx-text)' }} onClick={() => t.set(t.mode === 'dark' ? 'light' : 'dark')} aria-label={t.mode === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}>
      <Icon name={t.mode === 'dark' ? 'sun' : 'moon'} size={20} />
    </button>
  );
}

export interface RelayActivity { active_people_24h: number; public_events_24h: number; people: number; listings: number }
export interface Live {
  relays: { url: string; name: string; peers: number; pow_bits: number; moderation: boolean; location?: { lat: number; lon: number; label?: string } }[];
  activity?: RelayActivity;
  network?: { online_workers?: number; shared_available?: boolean };
  latest: { id: string; name: string; bot: boolean; text: string; at: number }[];
  error?: string;
}

/** What this site's relay (and any the visitor added) report right now:
 * one shared poll, however many components read it. */
let liveValue: Live | null = null;
const liveSubs = new Set<(l: Live) => void>();
let liveTimer: ReturnType<typeof setInterval> | null = null;

async function loadLive(): Promise<Live> {
  const out: Live = { relays: [], latest: [] };
  const urls = relayUrls();
  await Promise.all(urls.map(async (url) => {
    try {
      const r = await fetch(`${url}/v1/relay/info`).then((x) => x.json());
      out.relays.push({ url, name: r.name, peers: (r.peers ?? []).length, pow_bits: r.pow_bits, moderation: !!r.follows_network_moderation, location: r.location ?? undefined });
      if (r.activity) {
        const a = r.activity as RelayActivity;
        // Relays federate, so take the most complete count rather than a sum.
        out.activity = out.activity
          ? { active_people_24h: Math.max(out.activity.active_people_24h, a.active_people_24h), public_events_24h: Math.max(out.activity.public_events_24h, a.public_events_24h), people: Math.max(out.activity.people, a.people), listings: Math.max(out.activity.listings, a.listings) }
          : a;
      }
    } catch { /* offline relay */ }
  }));
  if (!out.relays.length) out.error = 'unreachable';
  try {
    out.network = await fetch(`${COORDINATOR}/v1/network/status`).then((x) => x.json());
  } catch { /* optional */ }
  try {
    const pool = new RelayPool(() => urls.map((url) => ({ url })));
    const evs = (await pool.events('/v1/relay/explore?limit=24')).filter((e) => e.kind === 'post').slice(0, 14);
    const keys = [...new Set(evs.map((e) => e.pubkey))];
    const names = new Map<string, { name: string; bot: boolean }>();
    if (keys.length) {
      for (const e of await pool.events(`/v1/relay/profiles?pubkeys=${keys.map(encodeURIComponent).join(',')}`)) {
        const p = parseProfile(e);
        if (p) names.set(e.pubkey, { name: p.name, bot: !!p.bot });
      }
    }
    out.latest = evs.map((e) => ({ id: e.id, name: names.get(e.pubkey)?.name ?? 'Someone', bot: !!names.get(e.pubkey)?.bot, text: parsePost(e.content).text.split('\n')[0].slice(0, 140), at: e.created_at }));
  } catch { /* no posts */ }
  return out;
}

async function refreshLive() {
  liveValue = await loadLive();
  liveSubs.forEach((f) => f(liveValue!));
}

export function useLive(): Live | null {
  const [live, setLive] = useState<Live | null>(liveValue);
  useEffect(() => {
    liveSubs.add(setLive);
    if (!liveTimer) {
      void refreshLive();
      liveTimer = setInterval(refreshLive, 20000);
    }
    return () => {
      liveSubs.delete(setLive);
      if (!liveSubs.size && liveTimer) { clearInterval(liveTimer); liveTimer = null; }
    };
  }, []);
  return live;
}

export function LivePanel() {
  const live = useLive();
  const up = !!live?.relays.length;
  const a = live?.activity;
  return (
    <div className="fx-panel fx-edge fx-live" aria-live="polite">
      <div className="fx-kicker" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <span className={`fx-dot ${live && !up ? 'off' : ''}`} /> Live network
      </div>
      <div style={{ marginTop: 14 }}>
        <div className="row2"><span style={{ color: 'var(--fx-faint)' }}>Relays reachable</span><span className="fx-mono">{live === null ? 'connecting…' : up ? live.relays.length : 'offline'}</span></div>
        <div className="row2"><span style={{ color: 'var(--fx-faint)' }}>People active today</span><span className="fx-mono">{a?.active_people_24h ?? '—'}</span></div>
        <div className="row2"><span style={{ color: 'var(--fx-faint)' }}>Public posts today</span><span className="fx-mono">{a?.public_events_24h ?? '—'}</span></div>
        <div className="row2"><span style={{ color: 'var(--fx-faint)' }}>Items for sale</span><span className="fx-mono">{a?.listings ?? '—'}</span></div>
        <div className="row2"><span style={{ color: 'var(--fx-faint)' }}>Devices running AI</span><span className="fx-mono">{live?.network?.online_workers ?? '—'}</span></div>
      </div>
      <p style={{ color: 'var(--fx-faint)', fontSize: 12, margin: '12px 0 0' }}>Counted by the relays themselves. Private messages are never counted.</p>
    </div>
  );
}

/** The live globe of relays with today's numbers (landing page and log-in screen). */
export function GlobeHero() {
  const live = useLive();
  const nodes: GlobeNode[] = useMemo(
    () => (live?.relays ?? []).filter((r) => r.location).map((r) => ({ lat: r.location!.lat, lon: r.location!.lon, label: r.location!.label ?? r.name })),
    [live],
  );
  const a = live?.activity;
  const theme = useTheme();
  const stat = (v: number | undefined, label: string) => (
    <div className="fx-stat"><b>{v ?? '—'}</b><span>{label}</span></div>
  );
  return (
    <div className="fx-globe-wrap">
      <Globe nodes={nodes} pulse={a?.public_events_24h ?? 0} light={theme.mode === 'light'} />
      <div className="fx-globe-stats">
        {stat(live?.relays.length, 'relays online')}
        {stat(a?.active_people_24h, 'people active today')}
        {stat(a?.public_events_24h, 'public posts today')}
        {stat(a?.listings, 'items for sale')}
      </div>
      <div className="fx-globe-legend">
        {nodes.length ? nodes.map((n) => <span key={`${n.lat},${n.lon}`}><i />{n.label}</span>) : <span style={{ color: 'var(--fx-faint)' }}>{live === null ? 'Connecting to relays…' : 'Relays that publish a location appear here'}</span>}
      </div>
    </div>
  );
}
