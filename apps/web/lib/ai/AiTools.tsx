'use client';
// The ✨ button under a post: translate, summarise or suggest a reply, all
// worked out by a small model running in this browser. The first use asks
// before downloading the model; nothing is sent to any server.
import { useEffect, useState } from 'react';
import { Icon } from '@/lib/icons';
import { Modal } from '@/lib/communityUi';
import type { AiTask } from './worker';
import { MODEL_SIZE, giveConsent, hasConsent, onAi, runAi, status } from './client';

const LABEL: Record<AiTask, string> = { translate: 'Translate', summarise: 'Summarise', reply: 'Suggest a reply' };

function mb(n: number) { return `${Math.round(n / 1e6)} MB`; }

export function AiButton({ text, onReply }: { text: string; onReply: (suggestion: string) => void }) {
  const [menu, setMenu] = useState(false);
  const [ask, setAsk] = useState<AiTask | null>(null);
  const [busy, setBusy] = useState<AiTask | null>(null);
  const [out, setOut] = useState<{ task: AiTask; text: string } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [progress, setProgress] = useState<string | null>(null);

  useEffect(() => onAi((m) => {
    if (m.type === 'progress' && m.total) setProgress(`Downloading the model once: ${mb(m.loaded)} of ${mb(m.total)}`);
    else if (m.type === 'ready') setProgress(null);
  }), []);

  const run = async (task: AiTask) => {
    setMenu(false); setErr(null); setOut(null); setBusy(task);
    if (status.state !== 'ready') setProgress('Starting the on-device model…');
    try {
      const r = await runAi(task, text, navigator.language);
      if (task === 'reply') onReply(r);
      else setOut({ task, text: r });
    } catch (e) {
      setErr(`The on-device AI couldn't run here: ${(e as Error).message}`);
    } finally { setBusy(null); setProgress(null); }
  };
  const pick = (task: AiTask) => { if (hasConsent()) void run(task); else { setMenu(false); setAsk(task); } };

  if (!text.trim()) return null;
  return (
    <>
      <span className="ai-wrap">
        <button className="ig-icon" aria-label="On-device AI" aria-expanded={menu} onClick={() => setMenu((x) => !x)} disabled={!!busy}><Icon name="sparkle" /></button>
        {menu ? (
          <span className="ai-menu" role="menu">
            {(Object.keys(LABEL) as AiTask[]).map((t) => <button key={t} role="menuitem" onClick={() => pick(t)}>{LABEL[t]}</button>)}
          </span>
        ) : null}
      </span>
      {busy || out || err ? (
        <div className="ai-out" role="status">
          <div className="ai-tag"><Icon name="sparkle" size={14} /> On-device AI · {busy ? `${LABEL[busy]}…` : out ? LABEL[out.task] : 'Error'} · can be wrong</div>
          {busy ? <div className="ai-wait">{progress ?? 'Thinking…'}</div> : out ? <div className="ai-text">{out.text}</div> : <div className="ai-err">{err}</div>}
          {!busy ? <button className="ig-link inline" style={{ fontSize: 12 }} onClick={() => { setOut(null); setErr(null); }}>Hide</button> : null}
        </div>
      ) : null}
      {ask ? (
        <Modal title="Use on-device AI?" onClose={() => setAsk(null)}>
          <p style={{ marginTop: 0 }}>Collective&apos;s AI runs <b>inside this browser</b>. The post is never sent to a server: not ours, not anyone&apos;s.</p>
          <ul style={{ paddingLeft: 18, color: 'var(--fx-dim)', fontSize: 14 }}>
            <li>The first time, the browser downloads an open model (Qwen2.5 0.5B Instruct, Apache-2.0) from Hugging Face: {MODEL_SIZE}, once. Use Wi-Fi.</li>
            <li>After that it works offline and costs nothing.</li>
            <li>It uses your GPU where the browser allows (WebGPU), otherwise the CPU, which is slower.</li>
            <li>It is a small model: results can be wrong. Check before you rely on them.</li>
          </ul>
          <div className="row" style={{ gap: 10, justifyContent: 'flex-end' }}>
            <button className="fx-btn small ghost" onClick={() => setAsk(null)}>Not now</button>
            <button className="fx-btn small" onClick={() => { giveConsent(); const t = ask; setAsk(null); void run(t); }}>Download and {LABEL[ask].toLowerCase()}</button>
          </div>
        </Modal>
      ) : null}
    </>
  );
}
