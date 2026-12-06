'use client';
// The page's side of the on-device AI: one shared worker, started on first
// use, only after the person agreed to the download.
import type { AiMessage, AiTask } from './worker';

export const MODEL_SIZE = 'about 500 MB';
const CONSENT_KEY = 'collective.web.ai.consent.v1';
export const hasConsent = () => localStorage.getItem(CONSENT_KEY) === '1';
export const giveConsent = () => localStorage.setItem(CONSENT_KEY, '1');
export const revokeConsent = () => localStorage.removeItem(CONSENT_KEY);

type Listener = (m: AiMessage) => void;
let worker: Worker | null = null;
let nextId = 1;
const waiting = new Map<number, { ok: (s: string) => void; fail: (e: Error) => void }>();
const listeners = new Set<Listener>();
export let status: { state: 'idle' | 'loading' | 'ready' | 'error'; loaded: number; total: number; device?: string; error?: string } = { state: 'idle', loaded: 0, total: 0 };

function start(): Worker {
  if (worker) return worker;
  worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  status = { ...status, state: 'loading' };
  worker.onmessage = (e: MessageEvent<AiMessage>) => {
    const m = e.data;
    if (m.type === 'progress') status = { ...status, state: 'loading', loaded: m.loaded, total: m.total };
    else if (m.type === 'ready') status = { ...status, state: 'ready', device: m.device };
    else if (m.type === 'result') { waiting.get(m.id)?.ok(m.text); waiting.delete(m.id); }
    else if (m.type === 'error') {
      if (m.id !== undefined) { waiting.get(m.id)?.fail(new Error(m.message)); waiting.delete(m.id); }
      else status = { ...status, state: 'error', error: m.message };
    }
    listeners.forEach((l) => l(m));
  };
  worker.onerror = (e) => {
    status = { ...status, state: 'error', error: e.message || 'The AI could not start in this browser.' };
    for (const w of waiting.values()) w.fail(new Error(status.error));
    waiting.clear();
    worker?.terminate(); worker = null;
  };
  return worker;
}

export function onAi(l: Listener) { listeners.add(l); return () => { listeners.delete(l); }; }

/** Runs a task on this device. Downloads the model on first use (after consent). */
export function runAi(task: AiTask, text: string, lang?: string): Promise<string> {
  const id = nextId++;
  return new Promise((ok, fail) => {
    waiting.set(id, { ok, fail });
    start().postMessage({ id, task, text, lang });
  });
}
