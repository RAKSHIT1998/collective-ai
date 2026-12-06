'use client';
// Shared pieces of the web community screens.
import { useEffect, useRef, useState } from 'react';
import { fingerprint } from '@core/community';
import type { Author } from '@core/socialClient';

export const errText = (e: unknown) => (e as Error)?.message ?? 'Something went wrong.';
export const ago = (sec: number) => {
  const d = Math.max(0, Date.now() / 1000 - sec);
  if (d < 60) return 'now';
  if (d < 3600) return `${Math.floor(d / 60)}m`;
  if (d < 86400) return `${Math.floor(d / 3600)}h`;
  return new Date(sec * 1000).toLocaleDateString();
};
export const nameOf = (a: { profile: { name: string } | null }) => a.profile?.name ?? 'Unknown';

/** Re-encodes a picked image as a JPEG under the relays' limit (drops metadata). */
export async function toJpeg(file: File): Promise<Uint8Array> {
  const bmp = await createImageBitmap(file);
  for (const [side, q] of [[1280, 0.8], [960, 0.7], [720, 0.6]] as const) {
    const s = Math.min(1, side / Math.max(bmp.width, bmp.height));
    const cv = document.createElement('canvas');
    cv.width = Math.round(bmp.width * s); cv.height = Math.round(bmp.height * s);
    cv.getContext('2d')!.drawImage(bmp, 0, 0, cv.width, cv.height);
    const blob: Blob | null = await new Promise((r) => cv.toBlob(r, 'image/jpeg', q));
    if (blob && blob.size <= 500 * 1024) return new Uint8Array(await blob.arrayBuffer());
  }
  throw new Error('That image is too large to share.');
}

export function useInterval(fn: () => void, ms: number) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    const t = setInterval(() => { if (document.visibilityState === 'visible') ref.current(); }, ms);
    return () => clearInterval(t);
  }, [ms]);
}

export function Avatar({ a, size = 42 }: { a: Author; size?: number }) {
  const hue = parseInt(fingerprint(a.pubkey).slice(0, 4), 16) % 360;
  return (
    <div className="fx-av" style={{ width: size, height: size, fontSize: size * 0.42, background: `linear-gradient(135deg, hsl(${hue},80%,55%), hsl(${(hue + 60) % 360},80%,45%))` }}>
      {nameOf(a).slice(0, 1).toUpperCase()}
    </div>
  );
}

export function Img({ load, alt }: { load: () => Promise<Uint8Array>; alt: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let u: string | null = null;
    load().then((b) => { u = URL.createObjectURL(new Blob([b as BlobPart], { type: 'image/jpeg' })); setUrl(u); }).catch(() => setFailed(true));
    return () => { if (u) URL.revokeObjectURL(u); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (failed) return <div className="fx-imgs-missing" style={{ color: 'var(--fx-faint)', fontSize: 12 }}>photo unavailable</div>;
  return url ? <img src={url} alt={alt} /> : <div style={{ aspectRatio: '4/3', borderRadius: 12, background: 'rgba(120,160,255,.06)' }} />;
}

export function RichText({ text, onTag }: { text: string; onTag: (t: string) => void }) {
  // Links (http/https only) open in a new tab; #tags open the tag feed.
  const parts = text.split(/(https?:\/\/[^\s<>"']+|(?:^|[^\p{L}\p{N}_])#[\p{L}\p{N}_]{1,32})/u);
  return (
    <p className="body">
      {parts.map((p, i) => {
        if (/^https?:\/\//.test(p)) {
          let label = p;
          try { const u = new URL(p); label = u.host + (u.pathname.length > 1 ? u.pathname.slice(0, 28) + (u.pathname.length > 28 ? '…' : '') : ''); } catch { /* keep */ }
          return <a key={i} href={p} target="_blank" rel="noopener noreferrer nofollow">{label}</a>;
        }
        const m = p.match(/^([^#]*)#([\p{L}\p{N}_]{1,32})$/u);
        return m ? <span key={i}>{m[1]}<a href="#" onClick={(e) => { e.preventDefault(); onTag(m[2].toLowerCase()); }}>#{m[2]}</a></span> : <span key={i}>{p}</span>;
      })}
    </p>
  );
}

export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div className="fx-modal" onClick={onClose} role="dialog" aria-label={title}>
      <div className="fx-panel fx-edge" onClick={(e) => e.stopPropagation()}>
        <div className="row" style={{ justifyContent: 'space-between', marginBottom: 14 }}>
          <strong style={{ fontSize: 18 }}>{title}</strong>
          <button className="fx-btn small ghost" onClick={onClose} aria-label="Close">✕</button>
        </div>
        {children}
      </div>
    </div>
  );
}

