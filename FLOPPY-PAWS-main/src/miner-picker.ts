const pickerUrl = process.env.FLOP_PICKER_URL || 'https://live.138-201-203-184.sslip.io/pick';
const gpuparkPickerUrl = 'https://gpupark.xyz/pick';
const flopMeshLiveUrl = 'https://flopmesh.com/live';
const flopMeshIndexerUrl = 'https://flopmesh.com';
export const TESTNET_DIRECT_MODEL = 'qwen/qwen3-8b';

export type PickedTestnetMiner = {
  miner: string;
  model: string;
  endpoint: string;
  maxFlop: string;
  indexerUrl: string;
  source: string;
  modelHash?: string;
};

export async function pickTestnetMiner(targetFlop = '3.5'): Promise<PickedTestnetMiner> {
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
    const fbUrl = new URL(gpuparkPickerUrl);
    fbUrl.searchParams.set('model', TESTNET_DIRECT_MODEL);
    fbUrl.searchParams.set('flop', targetFlop);
    response = await fetch(fbUrl, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) }).catch(() => { const detail = error instanceof Error ? ` ${error.message}` : ''; throw new Error(`Could not reach Testnet miner pickers.${detail}`); });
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
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,50}$/.test(miner)) {
    throw new Error('Testnet miner picker did not return a valid miner SS58 address.');
  }
  if (model !== TESTNET_DIRECT_MODEL) throw new Error('Testnet miner picker returned an unexpected model.');
  const endpointIssue = validateEndpoint(endpoint);
  if (endpointIssue) throw new Error(`Testnet miner picker returned an invalid endpoint: ${endpointIssue}`);
  if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(maxFlop) || Number(maxFlop) <= 0 || Number(maxFlop) > 100) {
    throw new Error('Testnet miner picker returned an invalid escrow amount.');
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

export async function getFlopMeshTestnetMiners(targetFlop = '3.5'): Promise<PickedTestnetMiner[]> {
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
      minerInfo.model !== TESTNET_DIRECT_MODEL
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
    const endpointIssue = validateEndpoint(endpoint);
    if (
      !/^[1-9A-HJ-NP-Za-km-z]{32,50}$/.test(miner)
      || !/^0x[0-9a-f]{64}$/i.test(modelHash)
      || endpointIssue
      || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(minEscrowFlop)
      || Number(minEscrowFlop) <= 0
    ) {
      continue;
    }

    candidates.push({
      miner,
      model: TESTNET_DIRECT_MODEL,
      endpoint,
      maxFlop: targetFlop,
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
