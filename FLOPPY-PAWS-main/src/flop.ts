import { execFile } from 'node:child_process';
import { lstat, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { FlopClient, FlopHTTPError, FlopTransportError } from '@flop-labs/client';
import { config } from './config.js';

const execFileAsync = promisify(execFile);
export type GatewayNetwork = 'testnet' | 'devnet';

async function execute(args: string[], timeout = 120_000): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync(process.execPath, [
    resolve(config.FLOP_CLI_ENTRY),
    '--rpc-timeout', String(config.FLOP_RPC_TIMEOUT_MS),
    ...args,
  ], {
    timeout,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
    env: {
      ...process.env,
      FLOP_KEY_PASSWORD: config.FLOP_KEY_PASSWORD,
      FLOP_RPC_TIMEOUT_MS: String(config.FLOP_RPC_TIMEOUT_MS),
    },
  });
  return { stdout: stdout.trim(), stderr: stderr.trim() };
}

async function run(args: string[], timeout = 30_000): Promise<string> {
  const { stdout, stderr } = await execute(args, timeout);
  return [stdout, stderr].filter(Boolean).join('\n');
}

async function runJson<T>(args: string[], timeout = 30_000): Promise<T> {
  const { stdout } = await execute([...args, '--json'], timeout);
  try {
    return JSON.parse(stdout) as T;
  } catch {
    throw new Error('FLOP CLI returned an unexpected response.');
  }
}

export async function walletAddress(): Promise<string> {
  const result = await runJson<{ address?: string }>(['keys', 'inspect', config.FLOP_KEYSTORE_PATH]);
  if (!result.address) throw new Error('The configured keystore did not contain a public address.');
  return result.address;
}

export async function requestFaucet(address: string, network: GatewayNetwork, nonce?: string): Promise<{
  amount?: number | string;
  tx_hash?: string;
  finalized?: boolean;
  transfer?: string;
  nonce?: number;
}> {
  const keystore = config.FLOP_DID_KEYSTORE_PATH ?? config.FLOP_KEYSTORE_PATH;
  return runJson([
    '--network', network,
    '--keystore', keystore,
    '--password-env', 'FLOP_KEY_PASSWORD',
    'faucet', 'request', address,
    ...(nonce ? ['--nonce', nonce] : []),
  ], 180_000);
}

export async function accountBalance(address: string, network: GatewayNetwork): Promise<{ source: 'rpc'; free: string; reserved: string }> {
  try {
    // Allow the CLI's bounded RPC connection attempts to finish and return its
    // structured error instead of having the parent kill it at the same time.
    const balance = await runJson<{ free: string; reserved: string }>(['--network', network, 'balance', address], 120_000);
    return { source: 'rpc', ...balance };
  } catch (rpcError) {
    const rpcMessage = rpcError instanceof Error ? rpcError.message : 'RPC query failed';
    throw new Error(`${network} RPC balance is unavailable (${rpcMessage}).`);
  }
}

export async function networkStatus(network: GatewayNetwork): Promise<string> {
  return run(['--network', network, 'network', 'status']);
}

type GatewayCredential = { gateway: string; key: string; model: string };

async function gatewayCredential(network: GatewayNetwork): Promise<GatewayCredential> {
  const gateway = network === 'testnet'
    ? config.FLOP_GATEWAY_URL ?? 'https://gateway.testnet.flop.network'
    : 'https://api.flop.network';
  const gatewayUrl = new URL(gateway);
  if (gatewayUrl.protocol !== 'https:' && !['localhost', '127.0.0.1', '::1'].includes(gatewayUrl.hostname)) {
    throw new Error('Gateway credentials may only be sent to HTTPS endpoints (or a loopback development endpoint).');
  }
  const credentialPathValue = network === 'testnet'
    ? config.FLOP_TESTNET_GATEWAY_CREDENTIAL_PATH
      ?? config.FLOP_GATEWAY_CREDENTIAL_PATH
      ?? join(homedir(), '.flop', 'testnet-wallet-agent-key.json')
    : config.FLOP_DEVNET_GATEWAY_CREDENTIAL_PATH
      ?? join(homedir(), '.flop', 'devnet-wallet-agent-key.json');
  const credentialPath = resolve(credentialPathValue);
  let stat;
  try {
    stat = await lstat(credentialPath);
  } catch {
    throw new Error(`No ${network} gateway credential is configured. Set ${network === 'testnet' ? 'FLOP_TESTNET_GATEWAY_CREDENTIAL_PATH' : 'FLOP_DEVNET_GATEWAY_CREDENTIAL_PATH'} to a valid local ${network} credential file.`);
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error('Gateway credential path must point to a regular local file.');
  }

  let parsed: Partial<GatewayCredential>;
  try {
    parsed = JSON.parse(await readFile(credentialPath, 'utf8')) as Partial<GatewayCredential>;
  } catch {
    throw new Error('Gateway credential file is unreadable or invalid. Recheck the CLI credential path.');
  }
  if (parsed.gateway !== gateway || typeof parsed.key !== 'string' || !parsed.key.startsWith('flop_') || typeof parsed.model !== 'string' || !parsed.model) {
    throw new Error(`Local credential does not match the FLOP ${network} gateway (${gateway}).`);
  }
  return parsed as GatewayCredential;
}

export async function runGatewayInference(prompt: string, network: GatewayNetwork): Promise<string> {
  const credential = await gatewayCredential(network);
  const client = new FlopClient({ baseURL: `${credential.gateway}/v1`, apiKey: credential.key });
  const requestId = randomUUID();
  try {
    const result = await client.createChatCompletion({
      model: credential.model,
      messages: [{ role: 'user', content: prompt }],
      max_tokens: 256,
      max_cost_flop: config.FLOP_GATEWAY_MAX_COST,
      max_wait_ms: 120_000,
      stream: false,
    }, {
      idempotencyKey: requestId,
      correlationId: requestId,
      signal: AbortSignal.timeout(130_000),
    });
    const content = result.choices[0]?.message.content;
    if (!content?.trim()) throw new Error('Gateway completed the request without text output.');
    return content.trim();
  } catch (error) {
    if (error instanceof FlopHTTPError) {
      const retry = error.retryAfter ? ` Retry-After: ${error.retryAfter}.` : '';
      throw new Error(`FLOP gateway returned HTTP ${error.status}.${retry} Request ID: ${requestId}.`);
    }
    if (error instanceof FlopTransportError) {
      throw new Error(`Gateway outcome is unknown; check request ${requestId} before retrying.`);
    }
    throw error;
  }
}

export type DirectMinerResult = {
  reply?: string;
  miner?: string;
  channel?: string;
  settle_tx?: string;
  cooperative?: boolean;
  verified_turns?: number;
  completion_tokens?: string;
};

export function directMinerConfiguration(): {
  miner: string;
  model: string;
  endpoint: string;
  maxFlop: string;
  authTokenEnv?: string;
} {
  if (!config.FLOP_DIRECT_MINER_SS58 || !config.FLOP_DIRECT_MODEL || !config.FLOP_DIRECT_ENDPOINT) {
    throw new Error('Direct Miner route is not configured. Set FLOP_DIRECT_MINER_SS58, FLOP_DIRECT_MODEL, and FLOP_DIRECT_ENDPOINT in .env.');
  }
  return {
    miner: config.FLOP_DIRECT_MINER_SS58,
    model: config.FLOP_DIRECT_MODEL,
    endpoint: config.FLOP_DIRECT_ENDPOINT,
    maxFlop: config.FLOP_DIRECT_MAX_FLOP,
    authTokenEnv: config.FLOP_DIRECT_AUTH_TOKEN_ENV,
  };
}

export async function runDirectMinerInference(prompt: string, network: GatewayNetwork): Promise<DirectMinerResult> {
  const direct = directMinerConfiguration();
  const keystore = config.FLOP_DID_KEYSTORE_PATH ?? config.FLOP_KEYSTORE_PATH;
  const args = [
    '--network', network,
    '--keystore', keystore,
    '--password-env', 'FLOP_KEY_PASSWORD',
    'session', 'run',
    '--miner', direct.miner,
    '--model', direct.model,
    '--prompt', prompt,
    '--max-flop', direct.maxFlop,
    '--max-duration', '1200',
    '--max-tokens', '256',
    '--via', 'force',
    '--endpoint', direct.endpoint,
    '--json',
  ];
  if (direct.authTokenEnv) args.splice(args.length - 1, 0, '--auth-token-env', direct.authTokenEnv);
  return runJson<DirectMinerResult>(args, 1_300_000);
}

export async function hasKeystore(): Promise<boolean> {
  try {
    await readFile(resolve(config.FLOP_KEYSTORE_PATH));
    return true;
  } catch {
    return false;
  }
}
