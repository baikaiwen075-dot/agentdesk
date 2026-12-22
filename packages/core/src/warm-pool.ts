import type { UniversalAcpAdapter } from '@agentdesk/acp-runtime';

export interface WarmSessionEntry {
  key: string;
  providerId: string;
  worktreePath: string;
  configFingerprint: string;
  adapter: UniversalAcpAdapter;
  adapterSessionId: string;
  providerSessionId?: string;
  runtimeDir: string;
  cleanupRuntime: () => Promise<void>;
}

interface Parked {
  entry: WarmSessionEntry;
  timer: NodeJS.Timeout;
  unsubscribe: () => void;
}

type Match = Pick<WarmSessionEntry, 'providerId' | 'worktreePath' | 'configFingerprint'>;

export class WarmSessionPool {
  private readonly entries = new Map<string, Parked>();
  private readonly pending = new Set<Promise<void>>();
  private readonly closing = new Map<string, Promise<void>>();
  private readonly maxSize: number;
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(private readonly options: { ttlMs: number; maxSize?: number }) {
    this.maxSize = options.maxSize ?? 3;
  }

  stats() {
    return { size: this.entries.size, hits: this.hits, misses: this.misses, evictions: this.evictions };
  }

  private detach(key: string) {
    const parked = this.entries.get(key);
    if (!parked) return;
    this.entries.delete(key);
    clearTimeout(parked.timer);
    parked.unsubscribe();
    return parked.entry;
  }

  async take(key: string, match: Match): Promise<WarmSessionEntry | undefined> {
    const entry = this.entries.get(key)?.entry;
    if (entry && entry.providerId === match.providerId && entry.worktreePath === match.worktreePath
      && entry.configFingerprint === match.configFingerprint && entry.adapter.isSessionAlive(entry.adapterSessionId)) {
      this.hits++;
      return this.detach(key);
    }
    this.misses++;
    await this.evict(key);
  }

  async park(entry: WarmSessionEntry): Promise<boolean> {
    const { key, adapter, adapterSessionId } = entry;
    const { ttlMs } = this.options;
    if (!(ttlMs > 0 && this.maxSize > 0) || !adapter.isSessionAlive(adapterSessionId)) {
      await this.dispose(entry);
      return false;
    }
    // Recheck capacity after each await because other tasks may finish concurrently.
    while (this.entries.has(key) || this.entries.size >= this.maxSize) {
      await this.evict(this.entries.has(key) ? key : this.entries.keys().next().value!);
    }
    if (!adapter.isSessionAlive(adapterSessionId)) {
      await this.dispose(entry);
      return false;
    }
    const expire = () => {
      if (this.entries.get(key)?.entry === entry) void this.evict(key);
    };
    const parked: Parked = { entry, timer: setTimeout(expire, ttlMs).unref(), unsubscribe: () => {} };
    this.entries.set(key, parked);
    parked.unsubscribe = adapter.onSessionExit(adapterSessionId, expire);
    return true;
  }

  private dispose(entry: WarmSessionEntry) {
    const teardown = (async () => {
      try { await entry.adapter.closeSession(entry.adapterSessionId); }
      catch { /* The process may have already exited. */ }
      try { await entry.cleanupRuntime(); }
      catch { /* A timer or process exit must never cause an unhandled rejection. */ }
    })();
    this.pending.add(teardown);
    this.closing.set(entry.key, teardown);
    void teardown.then(() => {
      this.pending.delete(teardown);
      if (this.closing.get(entry.key) === teardown) this.closing.delete(entry.key);
    });
    return teardown;
  }

  async evict(key: string): Promise<void> {
    const entry = this.detach(key);
    if (!entry) return this.closing.get(key);
    this.evictions++;
    await this.dispose(entry);
  }

  async evictAll(): Promise<void> {
    const evictions = [...this.entries.keys()].map(key => this.evict(key));
    await Promise.allSettled([...evictions, ...this.pending]);
  }
}
