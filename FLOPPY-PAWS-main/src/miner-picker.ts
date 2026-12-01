import { readFile, writeFile } from 'node:fs/promises';

const pickerUrl = 'https://live.138-201-203-184.sslip.io/pick?model=qwen%2Fqwen3-8b&flop=3.5';

export type PickedTestnetMiner = {
  miner: string;
  model: string;
  endpoint: string;
  maxFlop: string;
};

export async function pickTestnetMiner(): Promise<PickedTestnetMiner> {
  let response: Response;
  try {
    response = await fetch(pickerUrl, {
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error('Could not reach the Testnet miner picker. Retry when the picker is available.');
  }
  if (!response.ok) throw new Error(`Testnet miner picker returned HTTP ${response.status}.`);

  let result: { miner?: unknown; model?: unknown; endpoint?: unknown; max_flop?: unknown };
  try {
    result = await response.json() as typeof result;
  } catch {
    throw new Error('Testnet miner picker returned invalid JSON.');
  }
  const miner = typeof result.miner === 'string' ? result.miner : '';
  const model = typeof result.model === 'string' ? result.model : 'qwen/qwen3-8b';
  const endpoint = typeof result.endpoint === 'string' ? result.endpoint : '';
  const maxFlop = typeof result.max_flop === 'number' || typeof result.max_flop === 'string'
    ? String(result.max_flop)
    : '';
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,50}$/.test(miner)) {
    throw new Error('Testnet miner picker did not return a valid miner SS58 address.');
  }
  if (model !== 'qwen/qwen3-8b') throw new Error('Testnet miner picker returned an unexpected model.');
  const endpointIssue = validateEndpoint(endpoint);
  if (endpointIssue) throw new Error(`Testnet miner picker returned an invalid endpoint: ${endpointIssue}`);
  if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(maxFlop) || Number(maxFlop) <= 0 || Number(maxFlop) > 100) {
    throw new Error('Testnet miner picker returned an invalid escrow amount.');
  }
  return { miner, model, endpoint, maxFlop };
}

export async function savePickedTestnetMiner(miner: PickedTestnetMiner): Promise<void> {
  let existingText: string;
  try {
    existingText = await readFile('.env', 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    existingText = '';
  }

  const values: Record<string, string> = {
    FLOP_DIRECT_MINER_SS58: miner.miner,
    FLOP_DIRECT_MODEL: miner.model,
    FLOP_DIRECT_ENDPOINT: miner.endpoint,
    FLOP_DIRECT_MAX_FLOP: miner.maxFlop,
    FLOP_DIRECT_AUTH_TOKEN_ENV: '',
  };
  const lineEnding = existingText.includes('\r\n') ? '\r\n' : '\n';
  const keys = new Set(Object.keys(values));
  const written = new Set<string>();
  const originalLines = existingText ? existingText.split(/\r?\n/) : [];
  while (originalLines.at(-1) === '') originalLines.pop();
  const lines = originalLines.filter((line) => {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (!match || !keys.has(match[1]!)) return true;
    if (written.has(match[1]!)) return false;
    written.add(match[1]!);
    return true;
  }).map((line) => {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    const key = match?.[1];
    return key && keys.has(key) ? `${key}=${JSON.stringify(values[key]!)}` : line;
  });
  for (const [key, value] of Object.entries(values)) {
    if (!written.has(key)) lines.push(`${key}=${JSON.stringify(value)}`);
  }
  await writeFile('.env', `${lines.filter((line, index) => index < lines.length - 1 || line !== '').join(lineEnding)}${lineEnding}`, {
    encoding: 'utf8',
    mode: 0o600,
  });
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
