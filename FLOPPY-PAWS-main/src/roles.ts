import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

export const INFERENCE_ROLE = 'Inference Worker' as const;
export const RECOVERY_ROLE = 'Recovery Auditor Worker' as const;
export const COORDINATOR_ROLE = 'Coordinator & Scorer' as const;

const ledgerPath = resolve('.data/worker-scores.json');
let ledgerTransaction: Promise<void> | undefined;
let walletTransaction: Promise<void> | undefined;

export type WorkerEvent = {
  at: string;
  role: typeof INFERENCE_ROLE | typeof RECOVERY_ROLE;
  event: 'settled_inference' | 'successful_refund' | 'premature_timeout' | 'duplicate_channel' | 'stuck_channel' | 'failed_error';
  points: number;
  detail: string;
  key?: string;
};

type WalletScore = { scores: Record<string, number>; events: WorkerEvent[] };
type ScoreLedger = { wallets: Record<string, WalletScore> };

async function readLedger(): Promise<ScoreLedger> {
  try {
    const value = JSON.parse(await readFile(ledgerPath, 'utf8')) as Partial<ScoreLedger>;
    if (value.wallets && typeof value.wallets === 'object') {
      return { wallets: value.wallets };
    }
    const legacy = value as Partial<WalletScore> & { wallet?: string };
    if (legacy.wallet && legacy.scores && Array.isArray(legacy.events)) {
      return { wallets: { [legacy.wallet]: { scores: legacy.scores, events: legacy.events.slice(-1000) } } };
    }
  } catch { /* A missing ledger starts at zero. */ }
  return { wallets: {} };
}

export async function awardWorkerPoints(wallet: string, event: WorkerEvent['event'], role: WorkerEvent['role'], detail: string): Promise<void> {
  await awardWorkerPointsInternal(wallet, event, role, detail);
}

export async function awardWorkerPointsOnce(
  wallet: string,
  event: WorkerEvent['event'],
  role: WorkerEvent['role'],
  detail: string,
  key: string,
): Promise<void> {
  await awardWorkerPointsInternal(wallet, event, role, detail, key);
}

async function awardWorkerPointsInternal(
  wallet: string,
  event: WorkerEvent['event'],
  role: WorkerEvent['role'],
  detail: string,
  key?: string,
): Promise<void> {
  const points = event === 'settled_inference' || event === 'successful_refund' ? 10
    : event === 'premature_timeout' ? -20 : event === 'duplicate_channel' ? -15 : event === 'stuck_channel' ? -5 : -3;
  const previous = ledgerTransaction ?? Promise.resolve();
  let release!: () => void;
  ledgerTransaction = new Promise<void>((resolveLock) => { release = resolveLock; });
  await previous;
  try {
    const ledger = await readLedger();
    const walletLedger = ledger.wallets[wallet] ?? { scores: {}, events: [] };
    if (key && walletLedger.events.some((entry) => entry.key === key)) return;
    walletLedger.scores[role] = (walletLedger.scores[role] ?? 0) + points;
    walletLedger.events.push({ at: new Date().toISOString(), role, event, points, detail: detail.slice(0, 300), ...(key ? { key } : {}) });
    walletLedger.events = walletLedger.events.slice(-1000);
    ledger.wallets[wallet] = walletLedger;
    await mkdir(dirname(ledgerPath), { recursive: true });
    await writeFile(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  } finally { release(); }
}

export async function workerScoreSummary(wallet: string): Promise<string> {
  const ledger = await readLedger();
  const walletLedger = ledger.wallets[wallet] ?? { scores: {}, events: [] };
  const scores = [INFERENCE_ROLE, RECOVERY_ROLE, COORDINATOR_ROLE].map((role) => `${role}: ${walletLedger.scores[role] ?? 0}`);
  const latest = walletLedger.events.slice(-5).reverse().map((event) => `${event.role}: ${event.event} (${event.points >= 0 ? '+' : ''}${event.points})`);
  return [`Wallet: ${wallet}`, ...scores, ...(latest.length ? ['', 'Recent: ', ...latest] : [])].join('\n');
}

export async function withWalletTransactionLock<T>(work: () => Promise<T>): Promise<T> {
  const previous = walletTransaction ?? Promise.resolve();
  let release!: () => void;
  walletTransaction = new Promise<void>((resolveLock) => { release = resolveLock; });
  await previous;
  try { return await work(); } finally { release(); }
}
