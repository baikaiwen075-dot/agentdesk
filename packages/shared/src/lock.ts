/** Storage and process checks are supplied by the owning package. */
interface LockStore {
  create(key: string, value: string): void;
  read(key: string): string;
  modified(key: string): number;
  remove(key: string): void;
  checkOwner(pid: number): void;
}

function hasCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

function stale(store: LockStore, key: string, now: number): boolean {
  const value = store.read(key);
  let owner: unknown;
  try { owner = JSON.parse(value); } catch { /* interrupted write */ }
  if (owner && typeof owner === 'object' && 'pid' in owner && typeof owner.pid === 'number'
    && Number.isInteger(owner.pid) && owner.pid > 0 && owner.pid <= 0x7fffffff) {
    try { store.checkOwner(owner.pid); }
    catch (error) { return hasCode(error, 'ESRCH'); }
    return false;
  }
  // Exclusive creation precedes the metadata write. Protect that brief window.
  return now - store.modified(key) >= 2000;
}

export function tryClaimLock(
  store: LockStore, key: string, owner: { pid: number; createdAt: number; nonce: string },
): (() => void) | undefined {
  const value = JSON.stringify(owner);
  const release = () => {
    try {
      if (store.read(key) === value) store.remove(key);
    } catch (error) { if (!hasCode(error, 'ENOENT')) throw error; }
  };
  try {
    store.create(key, value);
    return release;
  } catch (error) { if (!hasCode(error, 'EEXIST')) throw error; }

  // Serialize stale-owner checks and removal. A competing reclaimer must
  // recheck after acquiring this guard, even if the original owner was dead.
  try {
    if (!stale(store, key, owner.createdAt)) return;
    const unlock = tryClaimLock(store, key + '.reclaim', owner);
    if (!unlock) return;
    try {
      if (!stale(store, key, owner.createdAt)) return;
      store.remove(key);
    } finally { unlock(); }
  } catch (error) { if (!hasCode(error, 'ENOENT')) throw error; }
  try {
    store.create(key, value);
    return release;
  } catch (error) { if (!hasCode(error, 'EEXIST')) throw error; }
}
