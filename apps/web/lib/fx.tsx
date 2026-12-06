'use client';
// Shared pieces of the public site: the living mesh background, the top
// bar, and a live readout of the real network (nothing here is invented:
// it shows what the coordinator and relays report, or that they're offline).
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { COORDINATOR } from './api';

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
        {app ? null : <Link href="/community" className="fx-btn small">Enter the network →</Link>}
      </div>
    </nav>
  );
}

export interface Live {
  relay?: { name: string; peers: number; pow_bits: number; moderation: boolean };
  network?: { online_workers?: number; shared_available?: boolean };
  error?: string;
}

/** What the site's coordinator reports right now. */
export function useLive(): Live | null {
  const [live, setLive] = useState<Live | null>(null);
  useEffect(() => {
    let on = true;
    const load = async () => {
      const out: Live = {};
      try {
        const r = await fetch(`${COORDINATOR}/v1/relay/info`).then((x) => x.json());
        out.relay = { name: r.name, peers: (r.peers ?? []).length, pow_bits: r.pow_bits, moderation: !!r.follows_network_moderation };
      } catch { out.error = 'unreachable'; }
      try {
        out.network = await fetch(`${COORDINATOR}/v1/network/status`).then((x) => x.json());
      } catch { /* optional */ }
      if (on) setLive(out);
    };
    void load();
    const t = setInterval(load, 15000);
    return () => { on = false; clearInterval(t); };
  }, []);
  return live;
}

export function LivePanel() {
  const live = useLive();
  const up = !!live?.relay;
  return (
    <div className="fx-panel fx-edge fx-live" aria-live="polite">
      <div className="fx-kicker" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <span className={`fx-dot ${live && !up ? 'off' : ''}`} /> Live network
      </div>
      <div style={{ marginTop: 14 }}>
        <div className="row2"><span className="fx-faint" style={{ color: 'var(--fx-faint)' }}>Relay</span><span className="fx-mono">{live === null ? 'connecting…' : up ? live.relay!.name : 'offline'}</span></div>
        <div className="row2"><span style={{ color: 'var(--fx-faint)' }}>Federated peers</span><span className="fx-mono">{up ? live!.relay!.peers : '—'}</span></div>
        <div className="row2"><span style={{ color: 'var(--fx-faint)' }}>Phones &amp; servers running AI</span><span className="fx-mono">{live?.network?.online_workers ?? '—'}</span></div>
        <div className="row2"><span style={{ color: 'var(--fx-faint)' }}>Anti-spam</span><span className="fx-mono">{up ? `proof of work · ${live!.relay!.pow_bits} bits` : '—'}</span></div>
        <div className="row2"><span style={{ color: 'var(--fx-faint)' }}>Endpoint</span><span className="fx-mono" style={{ fontSize: 12 }}>{COORDINATOR.replace(/^https?:\/\//, '')}</span></div>
      </div>
      <p style={{ color: 'var(--fx-faint)', fontSize: 12, margin: '12px 0 0' }}>Read live from the relay this site connects to. Anyone can run another.</p>
    </div>
  );
}
