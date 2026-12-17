import { performance } from 'node:perf_hooks';
import { connectFlopApi, getFlopNetworkProfile } from '@flop-labs/sdk';
import { config } from './config.js';

const feeScale = 10n ** 18n;
export const MAX_FEE_MULTIPLIER_RAW = 50n * feeScale;
const fixedRpcCandidates = [
  // The canonical public Testnet RPC is always the first candidate. Keep its
  // WSS spelling as well for SDKs that distinguish transport schemes; both
  // normalize to the same endpoint for probing and deduplication.
  'https://testnet.flop.network/',
  'wss://testnet.flop.network/',
  'https://flop-testnet-rpc.publicnode.com/',
  'https://api-flop-testnet.n.dwellir.com/',
];
const discoveryPages = [
  'https://flopagent.tech/rpc',
  'https://gridnode-ops.net/portal',
];
const endpointProbeTimeoutMs = 8_000;
const rpcFailureCooldownMs = 30_000;
const rpcFailureUntil = new Map<string, number>();

export function markTestnetRpcFailure(endpoint: string, cooldownMs = rpcFailureCooldownMs): void {
  const normalized = normalizeEndpoint(endpoint);
  if (normalized) rpcFailureUntil.set(normalized, Date.now() + cooldownMs);
}

export type HealthyTestnetRpc = {
  endpoint: string;
  latencyMs: number;
  finalizedBlock: bigint;
  feeMultiplierRaw: bigint;
  api: Awaited<ReturnType<typeof connectFlopApi>>;
  disconnect(): Promise<void>;
};

export class FeeMultiplierSpikeError extends Error {
  readonly endpoint: string;
  readonly multiplierRaw: bigint;
  readonly finalizedBlock: bigint;

  constructor(selection: Pick<HealthyTestnetRpc, 'endpoint' | 'feeMultiplierRaw' | 'finalizedBlock'>) {
    super(`Chain fee multiplier ${formatFeeMultiplier(selection.feeMultiplierRaw)} exceeds the 50x ceiling at ${selection.endpoint}; no transaction was submitted.`);
    this.name = 'FeeMultiplierSpikeError';
    this.endpoint = selection.endpoint;
    this.multiplierRaw = selection.feeMultiplierRaw;
    this.finalizedBlock = selection.finalizedBlock;
  }
}

export function formatFeeMultiplier(raw: bigint): string {
  const whole = raw / feeScale;
  const fraction = (raw % feeScale).toString().padStart(18, '0').replace(/0+$/, '');
  return `${whole}${fraction ? `.${fraction}` : ''}x`;
}

export function assertFeeMultiplierWithinLimit(selection: Pick<HealthyTestnetRpc, 'endpoint' | 'feeMultiplierRaw' | 'finalizedBlock'>): void {
  if (selection.feeMultiplierRaw > MAX_FEE_MULTIPLIER_RAW) throw new FeeMultiplierSpikeError(selection);
}

function normalizeEndpoint(value: string): string | undefined {
  try {
    let parsed = new URL(value.trim());
    if (parsed.protocol === 'wss:') parsed.protocol = 'https:';
    if (parsed.protocol === 'ws:') parsed.protocol = 'http:';
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return undefined;
    const nestedWssPath = parsed.pathname.indexOf('/wss://');
    if (nestedWssPath >= 0) parsed.pathname = `${parsed.pathname.slice(0, nestedWssPath) || ''}/`;
    if (parsed.pathname === '/') parsed.pathname = '/';
    return parsed.toString().replace(/\/$/, parsed.pathname === '/' ? '/' : '');
  } catch {
    return undefined;
  }
}

function isFlopTestnetRpc(value: string): boolean {
  const endpoint = normalizeEndpoint(value);
  if (!endpoint) return false;
  const host = new URL(endpoint).hostname.toLowerCase();
  return host === 'testnet.flop.network'
    || host === 'flop-testnet-rpc.publicnode.com'
    || host === 'api-flop-testnet.n.dwellir.com'
    || (host.includes('gridnode-ops.net') && /rpc|testnet/i.test(`${host}${new URL(endpoint).pathname}`))
    || (host.includes('flop') && (host.includes('rpc') || host.includes('rubynodes')));
}

function endpointUrlsFromPage(page: string): string[] {
  const urls = page.match(/(?:https?|wss?):\/\/[^\s"'<>\\]+/gi) ?? [];
  return urls.flatMap((value) => {
    const clean = value.replace(/[),.;\]}]+$/, '');
    if (!isFlopTestnetRpc(clean)) return [];
    const normalized = normalizeEndpoint(clean);
    return normalized ? [normalized] : [];
  });
}

async function discoverRpcEndpoints(): Promise<string[]> {
  const discovered = await Promise.all(discoveryPages.map(async (pageUrl) => {
    try {
      const response = await fetch(`${pageUrl}${pageUrl.includes('?') ? '&' : '?'}_fresh=${Date.now()}`, {
        headers: { accept: 'text/html', 'cache-control': 'no-cache', pragma: 'no-cache' },
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(2_000),
      });
      if (!response.ok) return [];
      return endpointUrlsFromPage(await response.text());
    } catch {
      return [];
    }
  }));
  return discovered.flat();
}

export async function getTestnetRpcCandidates(): Promise<string[]> {
  const configured = [config.FLOP_RPC_URL, config.FLOP_RPC_FALLBACK_URL]
    .filter((value): value is string => Boolean(value));
  const found = await discoverRpcEndpoints();
  return [...new Set([...fixedRpcCandidates, ...configured, ...found]
    .filter(isFlopTestnetRpc)
    .map((value) => normalizeEndpoint(value)!) )];
}

async function probeEndpoint(endpoint: string, expectedGenesisHash: string): Promise<HealthyTestnetRpc> {
  const startedAt = performance.now();
  const api = await connectFlopApi(endpoint, undefined, {
    expectedGenesisHash,
    timeoutMs: Math.min(config.FLOP_RPC_TIMEOUT_MS, endpointProbeTimeoutMs),
  });
  try {
    const readHealth = async () => Promise.all([
      api.rpc.system.health(),
      api.rpc.chain.getHeader(),
      api.rpc.chain.getFinalizedHead(),
      api.query.transactionPayment?.nextFeeMultiplier?.(),
    ] as const);
    let result: Awaited<ReturnType<typeof readHealth>>;
    let timeout: NodeJS.Timeout | undefined;
    try {
      result = await Promise.race([
        readHealth(),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => reject(new Error(`RPC probe timed out after ${endpointProbeTimeoutMs} ms`)), endpointProbeTimeoutMs);
          timeout.unref();
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
    const [health, , finalizedHash, multiplier] = result;
    // Polkadot API returns a Bool codec here. Codec instances are truthy even
    // when their value is false, so unwrap it before applying the sync gate.
    const syncingValue = health.isSyncing;
    const isSyncing = typeof syncingValue === 'boolean'
      ? syncingValue
      : syncingValue?.valueOf?.() === true;
    if (isSyncing) throw new Error('RPC reports isSyncing=true');
    if (multiplier === undefined || multiplier === null) throw new Error('RPC does not expose transactionPayment.nextFeeMultiplier');
    const finalizedHeader = await api.rpc.chain.getHeader(finalizedHash);
    return {
      endpoint,
      latencyMs: Math.round(performance.now() - startedAt),
      finalizedBlock: BigInt(finalizedHeader.number.toString()),
      feeMultiplierRaw: BigInt(multiplier.toString()),
      api,
      disconnect: () => api.disconnect(),
    };
  } catch (error) {
    await api.disconnect();
    throw error;
  }
}

export async function probeTestnetRpcEndpoint(endpoint: string): Promise<HealthyTestnetRpc> {
  const profile = getFlopNetworkProfile('testnet');
  if (!profile.expectedGenesisHash) throw new Error('The Testnet profile has no pinned genesis hash.');
  const normalized = normalizeEndpoint(endpoint);
  if (!normalized || !isFlopTestnetRpc(normalized)) throw new Error('The selected endpoint is not a recognized FLOP Testnet RPC URL.');
  return probeEndpoint(normalized, profile.expectedGenesisHash);
}

export async function selectHealthyTestnetRpc(excluded: ReadonlySet<string> = new Set()): Promise<HealthyTestnetRpc> {
  const profile = getFlopNetworkProfile('testnet');
  if (!profile.expectedGenesisHash) throw new Error('The Testnet profile has no pinned genesis hash.');
  const now = Date.now();
  for (const [endpoint, until] of rpcFailureUntil) if (until <= now) rpcFailureUntil.delete(endpoint);
  const candidates = (await getTestnetRpcCandidates()).filter((endpoint) => (
    !excluded.has(endpoint) && (rpcFailureUntil.get(endpoint) ?? 0) <= now
  ));
  const outcomes = await Promise.allSettled(candidates.map((endpoint) => probeEndpoint(endpoint, profile.expectedGenesisHash!)));
  const healthy = outcomes.flatMap((outcome) => outcome.status === 'fulfilled' ? [outcome.value] : []);
  if (healthy.length === 0) {
    const failures = outcomes.flatMap((outcome, index) => outcome.status === 'rejected'
      ? [`${candidates[index]}: ${outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)}`]
      : []);
    throw new Error(`No healthy FLOP Testnet RPC endpoint is available. ${failures.join(' | ')}`);
  }
  // Prefer the official endpoint whenever it passes the same health and
  // genesis checks. Community endpoints are failover candidates when it is
  // unavailable, even if they have a slightly lower fee or latency.
  const priority = (endpoint: string) => new URL(endpoint).hostname.toLowerCase() === 'testnet.flop.network' ? 0 : 1;
  healthy.sort((a, b) => priority(a.endpoint) - priority(b.endpoint)
    || (a.feeMultiplierRaw < b.feeMultiplierRaw ? -1
      : a.feeMultiplierRaw > b.feeMultiplierRaw ? 1
        : a.latencyMs - b.latencyMs));
  const selected = healthy.shift()!;
  await Promise.all(healthy.map(({ disconnect }) => disconnect().catch(() => undefined)));
  return selected;
}

export async function selectTestnetRpcEndpoint(excluded: ReadonlySet<string> = new Set()): Promise<Omit<HealthyTestnetRpc, 'api' | 'disconnect'>> {
  const selected = await selectHealthyTestnetRpc(excluded);
  const { endpoint, latencyMs, finalizedBlock, feeMultiplierRaw } = selected;
  await selected.disconnect();
  return { endpoint, latencyMs, finalizedBlock, feeMultiplierRaw };
}
