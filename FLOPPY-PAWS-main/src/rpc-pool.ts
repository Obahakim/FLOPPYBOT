import { performance } from 'node:perf_hooks';
import { ApiPromise, HttpProvider, WsProvider } from '@polkadot/api';
import { getFlopNetworkProfile } from '@flop-labs/sdk';
import { config } from './config.js';

const feeScale = 10n ** 18n;
export const MAX_FEE_MULTIPLIER_RAW = 101n * feeScale;
export const FEE_SPIKE_APPROVAL_RAW = 50n * feeScale;
const fixedRpcCandidates = [
  // Prefer the canonical WebSocket endpoint before its HTTP alias.
  'wss://testnet.flop.network/',
  'https://testnet.flop.network/',
  'https://flop-testnet-rpc.publicnode.com/',
  'https://api-flop-testnet.n.dwellir.com/',
];
export const OFFICIAL_TESTNET_WSS_RPC = 'wss://testnet.flop.network/';
const discoveryPages = [
  'https://flopagent.tech/rpc',
  'https://gridnode-ops.net/portal',
];
const endpointProbeTimeoutMs = 15_000;
const rpcFailureCooldownMs = 30_000;
const rpcForbiddenCooldownMs = 15 * 60_000;
const rpcMaxFailureCooldownMs = 5 * 60_000;
const rpcFailureUntil = new Map<string, number>();
const rpcFailureCounts = new Map<string, number>();
const rpcForbiddenUntil = new Map<string, number>();

function endpointFailureKey(endpoint: string): string | undefined {
  const normalized = normalizeEndpoint(endpoint);
  if (!normalized) return undefined;
  const parsed = new URL(normalized);
  return `${parsed.protocol}//${parsed.host.toLowerCase()}${parsed.pathname}`;
}

function errorText(error: unknown): string {
  const messages: string[] = [];
  let current = error;
  for (let depth = 0; current && depth < 4; depth += 1) {
    if (current instanceof Error) {
      messages.push(current.message);
      const details = current as Error & { stderr?: unknown; stdout?: unknown; code?: unknown };
      for (const value of [details.stderr, details.stdout, details.code]) {
        if (typeof value === 'string') messages.push(value);
      }
      current = (current as Error & { cause?: unknown }).cause;
    } else {
      messages.push(String(current));
      break;
    }
  }
  return messages.join('\n');
}

export function markTestnetRpcFailure(endpoint: string, errorOrCooldown?: unknown): void {
  const key = endpointFailureKey(endpoint);
  if (!key) return;
  let cooldownMs: number;
  if (typeof errorOrCooldown === 'number') {
    cooldownMs = errorOrCooldown;
  } else if (errorOrCooldown !== undefined && /\b403\b|forbidden/i.test(errorText(errorOrCooldown))) {
    cooldownMs = rpcForbiddenCooldownMs;
    rpcForbiddenUntil.set(key, Date.now() + cooldownMs);
  } else {
    const failures = (rpcFailureCounts.get(key) ?? 0) + 1;
    rpcFailureCounts.set(key, failures);
    cooldownMs = Math.min(rpcFailureCooldownMs * (2 ** (failures - 1)), rpcMaxFailureCooldownMs);
  }
  rpcFailureUntil.set(key, Date.now() + cooldownMs);
}

export type HealthyTestnetRpc = {
  endpoint: string;
  latencyMs: number;
  finalizedBlock: bigint;
  feeMultiplierRaw: bigint;
  api: ApiPromise;
  disconnect(): Promise<void>;
};

export class FeeMultiplierSpikeError extends Error {
  readonly endpoint: string;
  readonly multiplierRaw: bigint;
  readonly finalizedBlock: bigint;

  constructor(selection: Pick<HealthyTestnetRpc, 'endpoint' | 'feeMultiplierRaw' | 'finalizedBlock'>) {
    super(`Chain fee multiplier ${formatFeeMultiplier(selection.feeMultiplierRaw)} exceeds the 101x ceiling at ${selection.endpoint}; no transaction was submitted.`);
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
    const parsed = new URL(value.trim());
    if (!['https:', 'http:', 'wss:', 'ws:'].includes(parsed.protocol)) return undefined;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return undefined;
    const nestedWssPath = parsed.pathname.indexOf('/wss://');
    if (nestedWssPath >= 0) parsed.pathname = `${parsed.pathname.slice(0, nestedWssPath) || ''}/`;
    if (parsed.pathname === '/') parsed.pathname = '/';
    return parsed.toString().replace(/\/$/, parsed.pathname === '/' ? '/' : '');
  } catch {
    return undefined;
  }
}

function transportPriority(endpoint: string): number {
  switch (new URL(endpoint).protocol) {
    case 'wss:': return 0;
    case 'https:': return 1;
    case 'ws:': return 2;
    default: return 3;
  }
}

function orderRpcEndpoints(endpoints: string[]): string[] {
  return [...new Set(endpoints)]
    .map((endpoint, index) => ({ endpoint, index }))
    .sort((a, b) => transportPriority(a.endpoint) - transportPriority(b.endpoint) || a.index - b.index)
    .map(({ endpoint }) => endpoint);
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
  return orderRpcEndpoints([...new Set([...fixedRpcCandidates, ...configured, ...found]
    .filter(isFlopTestnetRpc)
    .map((value) => normalizeEndpoint(value)!))]);
}

async function probeEndpoint(endpoint: string, expectedGenesisHash: string): Promise<HealthyTestnetRpc> {
  const startedAt = performance.now();
  const timeoutMs = Math.min(config.FLOP_RPC_TIMEOUT_MS, endpointProbeTimeoutMs);
  const provider = /^wss?:/i.test(endpoint)
    ? new WsProvider(endpoint, false, {}, timeoutMs)
    : new HttpProvider(endpoint);
  const pendingApi = ApiPromise.create({ provider, noInitWarn: true, throwOnConnect: true });
  pendingApi.catch(() => undefined);
  let timeout: NodeJS.Timeout | undefined;
  let api: ApiPromise;
  try {
    api = await Promise.race([
      pendingApi,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error(`RPC probe timed out after ${timeoutMs} ms`)), timeoutMs);
      }),
    ]);
    if (api.genesisHash.toHex().toLowerCase() !== expectedGenesisHash.toLowerCase()) {
      throw Object.assign(new Error(`genesis mismatch: ${endpoint} serves ${api.genesisHash.toHex()}, expected ${expectedGenesisHash.toLowerCase()}`), { code: 'GENESIS_MISMATCH' });
    }
    const readHealth = async () => Promise.all([
      api.rpc.system.health(),
      api.rpc.chain.getHeader(),
      api.rpc.chain.getFinalizedHead(),
      api.query.transactionPayment?.nextFeeMultiplier?.(),
    ] as const);
    let result: Awaited<ReturnType<typeof readHealth>>;
    let healthTimeout: NodeJS.Timeout | undefined;
    try {
      result = await Promise.race([
        readHealth(),
        new Promise<never>((_resolve, reject) => {
          healthTimeout = setTimeout(() => reject(new Error(`RPC probe timed out after ${timeoutMs} ms`)), timeoutMs);
        }),
      ]);
    } finally {
      if (healthTimeout) clearTimeout(healthTimeout);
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
    await provider.disconnect().catch(() => undefined);
    throw error;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function probeCandidateList(
  candidates: string[],
  excluded: ReadonlySet<string>,
  now: number,
  expectedGenesisHash: string,
  failures: string[],
  ignoreTemporaryCooldowns = false,
): Promise<HealthyTestnetRpc | undefined> {
  for (const endpoint of candidates) {
    const key = endpointFailureKey(endpoint);
    const forbiddenUntil = key ? rpcForbiddenUntil.get(key) ?? 0 : 0;
    if (excluded.has(endpoint) || !key || forbiddenUntil > now
      || (!ignoreTemporaryCooldowns && (rpcFailureUntil.get(key) ?? 0) > now)) continue;
    try {
      const selected = await probeEndpoint(endpoint, expectedGenesisHash);
      rpcFailureCounts.delete(key);
      rpcFailureUntil.delete(key);
      rpcForbiddenUntil.delete(key);
      return selected;
    } catch (error) {
      markTestnetRpcFailure(endpoint, error);
      failures.push(`${endpoint}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return undefined;
}

export async function probeTestnetRpcEndpoint(endpoint: string, expectedGenesisHash?: string): Promise<HealthyTestnetRpc> {
  const profile = getFlopNetworkProfile('testnet');
  const expectedHash = expectedGenesisHash ?? profile.expectedGenesisHash;
  if (!expectedHash) throw new Error('The Testnet profile has no pinned genesis hash.');
  const normalized = normalizeEndpoint(endpoint);
  if (!normalized || !isFlopTestnetRpc(normalized)) throw new Error('The selected endpoint is not a recognized FLOP Testnet RPC URL.');
  const selected = await probeEndpoint(normalized, expectedHash);
  const key = endpointFailureKey(normalized);
  if (key) {
    rpcFailureCounts.delete(key);
    rpcFailureUntil.delete(key);
    rpcForbiddenUntil.delete(key);
  }
  return selected;
}

export async function selectHealthyTestnetRpc(excluded: ReadonlySet<string> = new Set()): Promise<HealthyTestnetRpc> {
  const profile = getFlopNetworkProfile('testnet');
  if (!profile.expectedGenesisHash) throw new Error('The Testnet profile has no pinned genesis hash.');
  const now = Date.now();
  for (const [key, until] of rpcFailureUntil) if (until <= now) rpcFailureUntil.delete(key);
  for (const [key, until] of rpcForbiddenUntil) if (until <= now) rpcForbiddenUntil.delete(key);
  const configured = [config.FLOP_RPC_URL, config.FLOP_RPC_FALLBACK_URL]
    .filter((value): value is string => Boolean(value));
  const baseCandidates = orderRpcEndpoints([...new Set([...fixedRpcCandidates, ...configured]
    .filter(isFlopTestnetRpc)
    .map((value) => normalizeEndpoint(value)!))]);
  const failures: string[] = [];
  const primary = await probeCandidateList(baseCandidates, excluded, now, profile.expectedGenesisHash, failures);
  if (primary) return primary;

  const baseSet = new Set(baseCandidates);
  const discovered = orderRpcEndpoints([...new Set((await discoverRpcEndpoints()).filter((endpoint) => !baseSet.has(endpoint)))]);
  const fallback = await probeCandidateList(discovered, excluded, now, profile.expectedGenesisHash, failures);
  if (fallback) return fallback;
  if (failures.length === 0) {
    const officialRecovery = await probeCandidateList(
      ['wss://testnet.flop.network/', 'https://testnet.flop.network/'],
      excluded,
      now,
      profile.expectedGenesisHash,
      failures,
      true,
    );
    if (officialRecovery) return officialRecovery;
  }
  throw new Error(`No healthy FLOP Testnet RPC endpoint is available. ${failures.join(' | ') || 'All configured endpoints are currently on cooldown.'}`);
}

export async function selectTestnetRpcEndpoint(excluded: ReadonlySet<string> = new Set()): Promise<Omit<HealthyTestnetRpc, 'api' | 'disconnect'>> {
  const selected = await selectHealthyTestnetRpc(excluded);
  const { endpoint, latencyMs, finalizedBlock, feeMultiplierRaw } = selected;
  await selected.disconnect();
  return { endpoint, latencyMs, finalizedBlock, feeMultiplierRaw };
}

export async function selectOfficialTestnetWssEndpoint(): Promise<Omit<HealthyTestnetRpc, 'api' | 'disconnect'>> {
  let selected: HealthyTestnetRpc;
  try {
    selected = await probeTestnetRpcEndpoint(OFFICIAL_TESTNET_WSS_RPC);
  } catch (error) {
    console.warn(`Official Testnet WSS RPC ${OFFICIAL_TESTNET_WSS_RPC} failed; falling back to another healthy Testnet RPC: ${errorText(error).split('\n')[0]}`);
    selected = await selectHealthyTestnetRpc();
  }
  const { endpoint, latencyMs, finalizedBlock, feeMultiplierRaw } = selected;
  await selected.disconnect();
  return { endpoint, latencyMs, finalizedBlock, feeMultiplierRaw };
}
