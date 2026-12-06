// Runs in <head> before the first paint: applies the saved theme (see theme.tsx).
export const THEME_SCRIPT = `try{var t=localStorage.getItem('collective.theme')||'system';document.documentElement.dataset.theme=t==='system'?(matchMedia('(prefers-color-scheme: light)').matches?'light':'dark'):t}catch(e){}`;
