const storageKey = 'agentdesk.relayToken';

export function storeToken(value: string) {
  try {
    if (value) localStorage.setItem(storageKey, value);
    else localStorage.removeItem(storageKey);
    return true;
  } catch { return false; }
}

export function readToken() {
  if (typeof window === 'undefined') return '';
  const hash = new URLSearchParams(location.hash.slice(1));
  if (hash.has('token')) {
    const token = hash.get('token')!.trim();
    hash.delete('token');
    history.replaceState(history.state, '', location.pathname + location.search + (hash.size ? '#' + hash : ''));
    storeToken(token);
    return token;
  }
  try { return localStorage.getItem(storageKey) ?? ''; }
  catch { return ''; }
}
