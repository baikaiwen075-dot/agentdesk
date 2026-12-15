import { useEffect, useState } from 'react';

export type Theme = 'light' | 'dark';
const key = 'agentdesk.theme';

export function readTheme(): Theme {
  try { return localStorage.getItem(key) === 'dark' ? 'dark' : 'light'; }
  catch { return 'light'; }
}

export function storeTheme(theme: Theme) {
  try { localStorage.setItem(key, theme); return true; }
  catch { return false; }
}

export function useTheme() {
  const [theme, setTheme] = useState(readTheme);
  const [saved, setSaved] = useState(true);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'dark' ? '#0b0f19' : '#f4f6fb');
  }, [theme]);
  function toggleTheme() {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    setSaved(storeTheme(next));
  }
  return { theme, toggleTheme, saved };
}
