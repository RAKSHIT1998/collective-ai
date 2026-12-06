'use client';
// Light / dark / follow-the-system theme for the public site and the app.
// The choice is kept in this browser; THEME_SCRIPT applies it before the
// first paint (see themeScript.ts) so the page doesn't flash the wrong colours.
import { useEffect, useState } from 'react';

export type ThemeChoice = 'system' | 'light' | 'dark';
const KEY = 'collective.theme';


const resolve = (t: ThemeChoice): 'light' | 'dark' =>
  t === 'system' ? (window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark') : t;

const listeners = new Set<() => void>();

export function setTheme(t: ThemeChoice) {
  try { localStorage.setItem(KEY, t); } catch { /* private mode: this page only */ }
  document.documentElement.dataset.theme = resolve(t);
  listeners.forEach((f) => f());
}

function current(): ThemeChoice {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch {
    return 'system';
  }
}

/** The person's choice and what it resolves to now. */
export function useTheme(): { choice: ThemeChoice; mode: 'light' | 'dark'; set: (t: ThemeChoice) => void } {
  const [state, setState] = useState<{ choice: ThemeChoice; mode: 'light' | 'dark' }>({ choice: 'system', mode: 'dark' });
  useEffect(() => {
    const sync = () => {
      const c = current();
      document.documentElement.dataset.theme = resolve(c);
      setState({ choice: c, mode: resolve(c) });
    };
    sync();
    const mq = window.matchMedia('(prefers-color-scheme: light)');
    listeners.add(sync);
    mq.addEventListener('change', sync);
    return () => { listeners.delete(sync); mq.removeEventListener('change', sync); };
  }, []);
  return { ...state, set: setTheme };
}

/** System / Light / Dark switch. */
export function ThemeSwitch() {
  const { choice, set } = useTheme();
  return (
    <div className="ig-theme" role="radiogroup" aria-label="Appearance">
      {(['system', 'light', 'dark'] as const).map((t) => (
        <button key={t} role="radio" aria-checked={choice === t} className={choice === t ? 'on' : ''} onClick={() => set(t)}>
          {t === 'system' ? 'System' : t === 'light' ? 'Light' : 'Dark'}
        </button>
      ))}
    </div>
  );
}
