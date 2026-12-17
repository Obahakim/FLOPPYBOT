const pickerUrl = 'https://live.138-201-203-184.sslip.io/pick';
const flopMeshLiveUrl = 'https://flopmesh.com/live';
const flopMeshIndexerUrl = 'https://flopmesh.com';
const minerSessionHistoryUrl = 'https://19de86g6ehfgldkkda4064igi4.ingress.cpu.dal.aes.akash.pub/v1/sessions/miners';
export const directOfferEscrowBufferRaw = 50_000_000_000_000_000n;
export const TESTNET_DIRECT_MODEL = 'qwen/qwen3-8b';
export const TESTNET_DIRECT_MODELS = [TESTNET_DIRECT_MODEL, 'qwen/qwen3-14b'] as const;

export type PickedTestnetMiner = {
  miner: string;
  model: string;
  endpoint: string;
  maxFlop: string;
  indexerUrl: string;
  source: string;
  modelHash?: string;
  recentTransactions?: Array<{ openedAt: string; outcome: string }>;
  recentActivityAt?: string;
};

export const AUTO_MINER_RECENT_TRANSACTION_COUNT = 5;
export const AUTO_MINER_MIN_RECENT_SETTLEMENTS = 3;
export const AUTO_MINER_MAX_ACTIVITY_AGE_MS = 24 * 60 * 60 * 1000;

export function qualifiesForAutoInference(miner: PickedTestnetMiner, now = Date.now()): boolean {
  const recent = miner.recentTransactions;
  if (!recent || recent.length < AUTO_MINER_RECENT_TRANSACTION_COUNT) return false;
  const latestFive = [...recent]
    .map((transaction) => ({ ...transaction, timestamp: Date.parse(transaction.openedAt) }))
    .filter((transaction) => Number.isFinite(transaction.timestamp))
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, AUTO_MINER_RECENT_TRANSACTION_COUNT);
  if (latestFive.length !== AUTO_MINER_RECENT_TRANSACTION_COUNT) return false;
  const latestAt = latestFive[0]!.timestamp;
  if (latestAt > now + 5 * 60_000 || now - latestAt > AUTO_MINER_MAX_ACTIVITY_AGE_MS) return false;
  return latestFive.filter((transaction) => transaction.outcome.toLowerCase() === 'settled').length
    >= AUTO_MINER_MIN_RECENT_SETTLEMENTS;
}

export async function fetchRecentMinerHistory(miner: PickedTestnetMiner): Promise<PickedTestnetMiner | undefined> {
  const url = `${minerSessionHistoryUrl}/${encodeURIComponent(miner.miner)}?hours=48`;
  try {
    const response = await fetch(url, {
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) return undefined;
    const result = await response.json() as { miner?: unknown; recent?: unknown };
    if (result.miner !== miner.miner || !Array.isArray(result.recent)) return undefined;
    const recentTransactions = result.recent.flatMap((item): Array<{ openedAt: string; outcome: string }> => {
      if (!item || typeof item !== 'object') return [];
      const row = item as Record<string, unknown>;
      const openedAt = typeof row.opened_at === 'string' ? normalizeActivityTimestamp(row.opened_at) : undefined;
      if (!openedAt || typeof row.outcome !== 'string') return [];
      return [{ openedAt, outcome: row.outcome }];
    });
    const enriched = { ...miner, recentTransactions };
    const newest = [...recentTransactions].sort((a, b) => Date.parse(b.openedAt) - Date.parse(a.openedAt))[0];
    if (newest) enriched.recentActivityAt = newest.openedAt;
    return enriched;
  } catch {
    return undefined;
  }
}

export async function pickTestnetMiner(targetFlop = '100'): Promise<PickedTestnetMiner> {
  const targetRaw = parseFlopAmountRaw(targetFlop);
  if (targetRaw === undefined || targetRaw <= 0n || targetRaw > 100n * 10n ** 18n) {
    throw new Error('Requested miner escrow target must be greater than 0 and no more than 100 FLOP.');
  }
  const url = new URL(pickerUrl);
  url.searchParams.set('model', TESTNET_DIRECT_MODEL);
  url.searchParams.set('flop', targetFlop);
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    const detail = error instanceof Error ? ` ${error.message}` : '';
    throw new Error(`Could not reach the Testnet miner picker.${detail}`);
  }
  if (!response.ok) throw new Error(`Testnet miner picker returned HTTP ${response.status}.`);

  let result: { miner?: unknown; model?: unknown; endpoint?: unknown; max_flop?: unknown };
  try {
    result = await response.json() as typeof result;
  } catch {
    throw new Error('Testnet miner picker returned invalid JSON.');
  }
  const miner = typeof result.miner === 'string' ? result.miner : '';
  const model = typeof result.model === 'string' ? result.model : TESTNET_DIRECT_MODEL;
  const endpoint = typeof result.endpoint === 'string' ? result.endpoint : '';
  const maxFlop = typeof result.max_flop === 'number' || typeof result.max_flop === 'string'
    ? String(result.max_flop)
    : '';
  const maxFlopRaw = parseFlopAmountRaw(maxFlop);
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,50}$/.test(miner)) {
    throw new Error('Testnet miner picker did not return a valid miner SS58 address.');
  }
  if (model !== TESTNET_DIRECT_MODEL) throw new Error('Testnet miner picker returned an unexpected model.');
  const endpointIssue = validateEndpoint(endpoint);
  if (endpointIssue) throw new Error(`Testnet miner picker returned an invalid endpoint: ${endpointIssue}`);
  if (maxFlopRaw === undefined || maxFlopRaw <= 0n) throw new Error('Testnet miner picker returned an invalid escrow amount.');
  if (maxFlopRaw > targetRaw) {
    throw new Error(`Testnet miner picker returned a ${maxFlop} FLOP escrow, above the requested ${targetFlop} FLOP cap.`);
  }
  return {
    miner,
    model,
    endpoint,
    maxFlop,
    indexerUrl: 'https://mailbox.testnet.flop.network',
    source: 'Testnet picker',
  };
}

export async function getFlopMeshTestnetMiners(targetFlop = '100'): Promise<PickedTestnetMiner[]> {
  const targetRaw = parseFlopAmountRaw(targetFlop);
  if (targetRaw === undefined || targetRaw <= 0n || targetRaw > 100n * 10n ** 18n) {
    throw new Error('Requested miner escrow target must be greater than 0 and no more than 100 FLOP.');
  }
  let response: Response;
  try {
    response = await fetch(flopMeshLiveUrl, {
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    const detail = error instanceof Error ? ` ${error.message}` : '';
    throw new Error(`Could not reach FLOPMesh live miner discovery.${detail}`);
  }
  if (!response.ok) throw new Error(`FLOPMesh live miner feed returned HTTP ${response.status}.`);

  let result: unknown;
  try {
    result = await response.json();
  } catch {
    throw new Error('FLOPMesh live miner feed returned invalid JSON.');
  }
  if (!result || typeof result !== 'object' || !Array.isArray((result as { miners?: unknown }).miners)) {
    throw new Error('FLOPMesh live miner feed did not contain a miners list.');
  }

  const candidates: PickedTestnetMiner[] = [];
  for (const value of (result as { miners: unknown[] }).miners) {
    if (!value || typeof value !== 'object') continue;
    const minerInfo = value as Record<string, unknown>;
    if (
      typeof minerInfo.model !== 'string'
      || !TESTNET_DIRECT_MODELS.includes(minerInfo.model as typeof TESTNET_DIRECT_MODELS[number])
      || minerInfo.ready !== true
      || minerInfo.gasPaused !== false
      || minerInfo.capacity_fits !== true
      || typeof minerInfo.capacity_free_slots !== 'number'
      || minerInfo.capacity_free_slots < 1
    ) {
      continue;
    }

    const miner = typeof minerInfo.miner === 'string' ? minerInfo.miner : '';
    const endpoint = typeof minerInfo.endpoint === 'string' ? minerInfo.endpoint : '';
    const modelHash = typeof minerInfo.modelHash === 'string' ? minerInfo.modelHash : '';
    const minEscrowFlop = typeof minerInfo.minEscrowFlop === 'string' || typeof minerInfo.minEscrowFlop === 'number'
      ? String(minerInfo.minEscrowFlop)
      : '';
    const minEscrowRaw = parseFlopAmountRaw(minEscrowFlop);
    const endpointIssue = validateEndpoint(endpoint);
    if (
      !/^[1-9A-HJ-NP-Za-km-z]{32,50}$/.test(miner)
      || !/^0x[0-9a-f]{64}$/i.test(modelHash)
      || endpointIssue
      || minEscrowRaw === undefined
      || minEscrowRaw <= 0n
      || minEscrowRaw + directOfferEscrowBufferRaw > targetRaw
    ) {
      continue;
    }

    candidates.push({
      miner,
      model: minerInfo.model as typeof TESTNET_DIRECT_MODELS[number],
      endpoint,
      maxFlop: targetFlop,
      // FLOPMesh publishes signed offers through its own indexer. The feed
      // advertises this URL; the Testnet mailbox is a different indexer and
      // can make live FLOPMesh miners look like they have no offers.
      indexerUrl: flopMeshIndexerUrl,
      source: 'FLOPMesh community feed',
      modelHash,
    });
  }

  if (candidates.length === 0) {
    throw new Error(`FLOPMesh has no ready, capacity-matched ${TESTNET_DIRECT_MODEL} miners.`);
  }
  return candidates;
}

function normalizeActivityTimestamp(value: string): string | undefined {
  const trimmed = value.trim();
  const numeric = /^\d+(?:\.\d+)?$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  const timestamp = Number.isFinite(numeric)
    ? (numeric < 10_000_000_000 ? numeric * 1000 : numeric)
    : Date.parse(trimmed);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : undefined;
}

function validateEndpoint(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') return 'Miner endpoints must use HTTPS.';
    if (url.username || url.password || url.search || url.hash) return 'Miner endpoint must not contain credentials, a query, or a fragment.';
    return undefined;
  } catch {
    return 'Miner endpoint is not a valid URL.';
  }
}

function parseFlopAmountRaw(value: string): bigint | undefined {
  const [whole, fraction = ''] = value.split('.');
  if (!/^(?:0|[1-9]\d*)$/.test(whole ?? '') || !/^\d*$/.test(fraction) || fraction.length > 18) {
    return undefined;
  }
  return BigInt(whole!) * 10n ** 18n + BigInt((fraction + '0'.repeat(18)).slice(0, 18) || '0');
}
