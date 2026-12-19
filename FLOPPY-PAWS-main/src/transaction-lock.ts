import { randomUUID } from 'node:crypto';

export const DEFAULT_TRANSACTION_LOCK_TTL_MS = 10 * 60_000;

export type TransactionLockLease = {
  token: string;
  owner: string;
  acquiredAt: number;
  pid: number;
};

type TransactionLockOptions = {
  ttlMs?: number;
  now?: () => number;
  pid?: number;
  isPidAlive?: (pid: number) => boolean;
  onStale?: (lease: TransactionLockLease) => void;
};

export class OwnedTransactionLock {
  private current: TransactionLockLease | undefined;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly pid: number;
  private readonly isPidAlive: (pid: number) => boolean;
  private readonly onStale: (lease: TransactionLockLease) => void;

  constructor(options: TransactionLockOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TRANSACTION_LOCK_TTL_MS;
    this.now = options.now ?? Date.now;
    this.pid = options.pid ?? process.pid;
    this.isPidAlive = options.isPidAlive ?? ((pid) => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    });
    this.onStale = options.onStale ?? ((lease) => {
      console.warn(`Reclaiming stale ${lease.owner} lock owned by pid ${lease.pid}; age ${Math.max(0, this.now() - lease.acquiredAt)} ms.`);
    });
    if (!Number.isSafeInteger(this.ttlMs) || this.ttlMs <= 0) {
      throw new Error('Transaction lock TTL must be a positive whole number of milliseconds.');
    }
  }

  tryAcquire(owner: string): TransactionLockLease | undefined {
    this.reclaimIfStale();
    if (this.current) return undefined;
    const now = this.now();
    const lease = { token: randomUUID(), owner, acquiredAt: now, pid: this.pid };
    this.current = lease;
    return lease;
  }

  isHeld(): boolean {
    this.reclaimIfStale();
    return this.current !== undefined;
  }

  owns(token: string): boolean {
    this.reclaimIfStale();
    return this.current?.token === token;
  }

  release(token: string): boolean {
    this.reclaimIfStale();
    if (this.current?.token !== token) return false;
    this.current = undefined;
    return true;
  }

  /** There is no persisted lock file; process startup creates a fresh instance. */
  clearOrphanedOnStartup(): void {
    this.reclaimIfStale();
  }

  private reclaimIfStale(): void {
    const lease = this.current;
    if (!lease) return;
    const age = this.now() - lease.acquiredAt;
    if (age < this.ttlMs && this.isPidAlive(lease.pid)) return;
    this.current = undefined;
    this.onStale(lease);
  }
}

export async function withOwnedTransactionLock<T>(
  lock: OwnedTransactionLock,
  owner: string,
  work: (lease: TransactionLockLease) => Promise<T>,
): Promise<T> {
  const lease = lock.tryAcquire(owner);
  if (!lease) throw new Error(`Another ${owner} or wallet operation already holds the transaction lock.`);
  try {
    return await work(lease);
  } finally {
    lock.release(lease.token);
  }
}

