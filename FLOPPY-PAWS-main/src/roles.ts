import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { OwnedTransactionLock } from './transaction-lock.js';
import { config } from './config.js';

export const INFERENCE_ROLE = 'Inference Worker' as const;
export const RECOVERY_ROLE = 'Recovery Auditor Worker' as const;
export const COORDINATOR_ROLE = 'Coordinator & Scorer' as const;

const ledgerPath = resolve('.data/worker-scores.json');
let ledgerTransaction: Promise<void> | undefined;
const walletTransactionLock = new OwnedTransactionLock({ ttlMs: config.FLOP_TRANSACTION_LOCK_TTL_MS });
walletTransactionLock.clearOrphanedOnStartup();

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

/** Guard only the selected extrinsic's signing, broadcast, and finality window. */
export function guardWalletSubmissionApi<T extends object>(
  api: T,
  signerAddress: string,
  methods: readonly string[],
  minimumFreeRaw: bigint,
  minimumSpendByMethod: Readonly<Record<string, bigint>> = {},
): T {
  const wrapExtrinsic = (transaction: any, method: string): any => new Proxy(transaction, {
    get(target, property) {
      const original = Reflect.get(target, property, target);
      if (property !== 'signAndSend' || typeof original !== 'function') {
        return typeof original === 'function' ? original.bind(target) : original;
      }
      return (...initialArgs: any[]) => {
        const lease = walletTransactionLock.tryAcquire(`computeChannel.${method}`);
        if (!lease) return Promise.reject(new Error('FLOPPY is handling another paid or recovery transaction. Run /recover again shortly.'));
        let released = false;
        let unsubscribe: (() => void) | undefined;
        const release = () => {
          if (released) return;
          released = true;
          clearTimeout(timeout);
          unsubscribe?.();
          walletTransactionLock.release(lease.token);
        };
        const timeout = setTimeout(release, 125_000);
        timeout.unref?.();
        const callbackIndex = initialArgs.length - 1;
        const callback = initialArgs[callbackIndex];
        if (typeof callback !== 'function') {
          release();
          return Promise.reject(new Error('Cannot guard wallet submission without an extrinsic status callback.'));
        }
        const args = [...initialArgs];
        args[callbackIndex] = (result: any) => {
          const status = result?.status;
          if (status?.isFinalized || ['Invalid', 'Dropped', 'Usurped', 'FinalityTimeout'].some((state) => status?.[`is${state}`])) release();
          return callback(result);
        };
        const send = async () => {
          const [account, fee, nonce] = await Promise.all([
            (api as any).query.system.account(signerAddress),
            target.paymentInfo(signerAddress),
            (api as any).rpc.system.accountNextIndex(signerAddress),
          ]);
          if (released) throw new Error('Wallet submission lock expired before signing; no transaction was submitted.');
          const freeRaw = BigInt(account.data.free.toString());
          const feeRaw = BigInt(fee.partialFee.toString());
          const requiredSpendRaw = minimumSpendByMethod[method] ?? 0n;
          if (freeRaw < feeRaw + minimumFreeRaw + requiredSpendRaw) {
            throw new Error(`Latest free balance ${freeRaw} raw FLOP cannot cover estimated fee, ${minimumFreeRaw} raw FLOP reserve, and ${requiredSpendRaw} raw FLOP transaction spend. No transaction was signed.`);
          }
          const nonceNumber = Number(nonce.toString());
          if (!Number.isSafeInteger(nonceNumber) || nonceNumber < 0) throw new Error('RPC returned an invalid latest account nonce; no transaction was signed.');
          if (typeof args[1] === 'function') args.splice(1, 0, { nonce: nonceNumber });
          else args[1] = { ...(args[1] ?? {}), nonce: nonceNumber };
          return await Reflect.apply(original, target, args);
        };
        return send().then((unsub) => {
          if (typeof unsub === 'function') {
            if (released) (unsub as () => void)();
            else unsubscribe = unsub as () => void;
          }
          return unsub;
        }).catch((error) => {
          release();
          throw error;
        });
      };
    },
  });

  const originalTx = (api as any).tx;
  const guardedTx = new Proxy(originalTx, {
    get(txTarget, pallet) {
      const palletTx = Reflect.get(txTarget, pallet, txTarget);
      if (pallet !== 'computeChannel' || !palletTx) return palletTx;
      return new Proxy(palletTx, {
        get(palletTarget, method) {
          const original = Reflect.get(palletTarget, method, palletTarget);
          if (typeof method !== 'string' || !methods.includes(method) || typeof original !== 'function') return original;
          return (...args: unknown[]) => wrapExtrinsic(Reflect.apply(original, palletTarget, args), method);
        },
      });
    },
  });

  return new Proxy(api, {
    get(target, property) {
      if (property === 'tx') return guardedTx;
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
