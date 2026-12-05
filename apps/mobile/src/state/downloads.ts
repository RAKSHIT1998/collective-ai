// Model download manager shared by the onboarding and library screens.
import { useEffect, useState } from 'react';
import type { ApiClient, Model } from '../core/api';
import * as store from '../native/modelStore';

export interface DownloadState {
  phase: 'downloading' | 'verifying' | 'error';
  fraction: number;
  error?: string;
}

const active = new Map<string, { state: DownloadState; ctrl: AbortController }>();
const listeners = new Set<() => void>();
let version = 0;
const emit = () => { version++; listeners.forEach((l) => l()); };

export function startDownload(api: ApiClient, model: Model, onDone?: (ok: boolean) => void): void {
  if (active.get(model.id)?.state.phase === 'downloading') return;
  const ctrl = new AbortController();
  active.set(model.id, { state: { phase: 'downloading', fraction: 0 }, ctrl });
  emit();
  let last = 0;
  store.download(api, model, (p) => {
    const now = Date.now();
    if (now - last < 250 && p.fraction < 1) return; // throttle re-renders
    last = now;
    active.set(model.id, { state: { phase: p.phase, fraction: p.fraction }, ctrl });
    emit();
  }, ctrl.signal).then(() => {
    active.delete(model.id);
    emit();
    onDone?.(true);
  }).catch((e: Error) => {
    if (ctrl.signal.aborted) active.delete(model.id);
    else active.set(model.id, { state: { phase: 'error', fraction: 0, error: e.message }, ctrl });
    emit();
    onDone?.(false);
  });
}

export function cancelDownload(slug: string): void {
  active.get(slug)?.ctrl.abort();
  active.delete(slug);
  emit();
}

export function useDownloads(): { get: (slug: string) => DownloadState | undefined; version: number } {
  const [, set] = useState(0);
  useEffect(() => {
    const l = () => set((n) => n + 1);
    listeners.add(l);
    return () => { listeners.delete(l); };
  }, []);
  return { get: (slug) => active.get(slug)?.state, version };
}

/** Bumps when the set of installed models changes (download/delete). */
export function notifyInstalledChanged(): void {
  emit();
}
