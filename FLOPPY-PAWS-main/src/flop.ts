import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { computeChannel, connectFlopApi, getFlopNetworkProfile, OnChainModelRegistry, readMeasuredRoot } from '@flop-labs/sdk';
import { decodeAddress } from '@polkadot/util-crypto';
import { config } from './config.js';
import { getFlopMeshTestnetMiners, pickTestnetMiner, TESTNET_DIRECT_MODEL, type PickedTestnetMiner } from './miner-picker.js';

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
      ...(config.FLOP_KEY_PASSWORD ? { FLOP_KEY_PASSWORD: config.FLOP_KEY_PASSWORD } : {}),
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

type TestnetModelIdentity = {
  requestedSlug: string;
  registryModel: string;
  registryVersion: string;
  modelHash: Uint8Array;
  precision: number;
  decodePolicyHash: Uint8Array;
  measuredRoot: Uint8Array;
  backendModelName: string;
};

type TestnetModelDetails = {
  hash: string;
  genesisHash: Uint8Array;
  modelIdentity: TestnetModelIdentity;
};

async function getTestnetModelDetails(): Promise<TestnetModelDetails> {
  const profile = getFlopNetworkProfile('testnet');
  const expectedGenesisHash = profile.expectedGenesisHash;
  if (!expectedGenesisHash) throw new Error('The Testnet profile has no pinned genesis hash.');
  const api = await connectFlopApi(profile.rpc, undefined, { expectedGenesisHash });
  try {
    const model = await new OnChainModelRegistry(api).getModelByName('Qwen/Qwen3-8B');
    if (!model) throw new Error(`The registered Testnet model ${TESTNET_DIRECT_MODEL} was not found.`);
    const modelHash = hexToBytes(model.hash);
    const modelRegistry = api.query.modelRegistry;
    if (!modelRegistry?.models || !modelRegistry.allowedDecodePolicies) {
      throw new Error('The Testnet model registry queries are unavailable.');
    }
    const modelRecord: unknown = (await modelRegistry.models(modelHash)).toJSON();
    if (!isObjectRecord(modelRecord) || modelRecord.status !== 'Verified') {
      throw new Error(`The registered Testnet model ${TESTNET_DIRECT_MODEL} is unavailable or not verified.`);
    }
    if (!Array.isArray(modelRecord.supportedPrecisions) || !modelRecord.supportedPrecisions.includes('BF16')) {
      throw new Error(`The registered Testnet model ${TESTNET_DIRECT_MODEL} does not support BF16.`);
    }

    const policies: unknown = (await modelRegistry.allowedDecodePolicies(modelHash)).toJSON();
    if (!Array.isArray(policies) || policies.length !== 1 || typeof policies[0] !== 'string') {
      throw new Error(`The registered Testnet model ${TESTNET_DIRECT_MODEL} does not have one unambiguous decode policy.`);
    }
    const measuredRoot = await readMeasuredRoot(api, model.hash, 'BF16');
    if (!measuredRoot) throw new Error(`The registered Testnet model ${TESTNET_DIRECT_MODEL} has no BF16 measured root.`);

    return {
      hash: model.hash,
      genesisHash: hexToBytes(expectedGenesisHash),
      modelIdentity: {
        requestedSlug: TESTNET_DIRECT_MODEL,
        registryModel: model.name,
        registryVersion: model.version,
        modelHash,
        precision: 2,
        decodePolicyHash: hexToBytes(policies[0]),
        measuredRoot: hexToBytes(measuredRoot),
        backendModelName: model.name,
      },
    };
  } finally {
    await api.disconnect();
  }
}

type TestnetOfferListing = {
  ok?: boolean;
  offers?: Array<{
    offer?: {
      miner?: unknown;
      modelHash?: unknown;
      precision?: unknown;
      enclaveKey?: unknown;
    };
  }>;
};

async function validateTestnetMiner(
  miner: PickedTestnetMiner,
  modelDetails: TestnetModelDetails,
): Promise<PickedTestnetMiner> {
  if (miner.model !== TESTNET_DIRECT_MODEL) throw new Error(`Unexpected model ${miner.model}.`);
  if (miner.modelHash && miner.modelHash.toLowerCase() !== modelDetails.hash.toLowerCase()) {
    throw new Error('The discovery feed model hash does not match the registered Testnet model.');
  }

  const listing = await runJson<TestnetOfferListing>([
    '--network', 'testnet',
    '--output', 'agent',
    'session', 'offers',
    '--indexer', miner.indexerUrl,
    '--miner', miner.miner,
    '--model-hash', modelDetails.hash,
    '--precision', '2',
    '--max-flop', miner.maxFlop,
  ], 120_000);
  const offer = listing.offers?.find(({ offer: terms }) => (
    terms?.miner === miner.miner
    && typeof terms.modelHash === 'string'
    && terms.modelHash.toLowerCase() === modelDetails.hash.toLowerCase()
    && terms.precision === 2
  ))?.offer;
  if (!listing.ok || !offer) {
    throw new Error(`No current signed offer from this miner fits the ${miner.maxFlop} FLOP escrow.`);
  }
  if (typeof offer.enclaveKey !== 'string' || !/^0x[0-9a-f]{64}$/i.test(offer.enclaveKey)) {
    throw new Error('The verified offer did not include a valid miner session key.');
  }

  await computeChannel.fetchProvenSessionInfo(miner.endpoint, {
    genesisHash: modelDetails.genesisHash,
    account: decodeAddress(miner.miner),
    minerAddress: miner.miner,
    enclaveKey: hexToBytes(offer.enclaveKey),
    modelIdentity: modelDetails.modelIdentity,
  }, fetch, AbortSignal.timeout(25_000), 2);
  return miner;
}

export async function selectTestnetMiner(targetFlop = '3.5'): Promise<PickedTestnetMiner> {
  const modelDetails = await getTestnetModelDetails();
  await computeChannel.ready();
  const failures: string[] = [];

  try {
    const candidate = await pickTestnetMiner(targetFlop);
    try {
      return await validateTestnetMiner(candidate, modelDetails);
    } catch (error) {
      failures.push(`${candidate.source} candidate ${candidate.miner}: ${errorMessage(error)}`);
    }
  } catch (error) {
    failures.push(`${error instanceof Error && error.message.includes('HTTP') ? 'Testnet picker' : 'Testnet picker discovery'}: ${errorMessage(error)}`);
  }

  try {
    const candidates = await getFlopMeshTestnetMiners(targetFlop);
    for (const candidate of candidates) {
      try {
        return await validateTestnetMiner(candidate, modelDetails);
      } catch (error) {
        failures.push(`${candidate.source} candidate ${candidate.miner}: ${errorMessage(error)}`);
      }
    }
  } catch (error) {
    failures.push(`FLOPMesh discovery: ${errorMessage(error)}`);
  }

  throw new Error(`No paid Testnet miner passed signed-offer and live-readiness checks. ${failures.join(' | ')}`);
}

function hexToBytes(value: string): Uint8Array {
  if (!/^0x[0-9a-f]{64}$/i.test(value)) throw new Error('Expected a 32-byte hexadecimal value.');
  return Uint8Array.from(Buffer.from(value.slice(2), 'hex'));
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function walletAddress(): Promise<string> {
  const keystorePath = requireWalletConfiguration();
  const result = await runJson<{ address?: string }>(['keys', 'inspect', keystorePath]);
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
  const configuredKeystore = requireWalletConfiguration();
  const keystore = config.FLOP_DID_KEYSTORE_PATH ?? configuredKeystore;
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

export type DirectMinerResult = {
  reply?: string;
  miner?: string;
  channel?: string;
  settle_tx?: string;
  cooperative?: boolean;
  verified_turns?: number;
  completion_tokens?: string;
};

export async function runDirectMinerInference(prompt: string, miner: PickedTestnetMiner): Promise<DirectMinerResult> {
  const configuredKeystore = requireWalletConfiguration();
  const keystore = config.FLOP_DID_KEYSTORE_PATH ?? configuredKeystore;
  const args = [
    '--network', 'testnet',
    '--keystore', keystore,
    '--password-env', 'FLOP_KEY_PASSWORD',
    'session', 'run',
    '--miner', miner.miner,
    '--model', miner.model,
    '--prompt', prompt,
    '--max-flop', miner.maxFlop,
    '--max-tokens', '256',
    '--via', 'offer',
    '--indexer', miner.indexerUrl,
    '--endpoint', miner.endpoint,
    '--json',
  ];
  return runJson<DirectMinerResult>(args, 1_300_000);
}

export async function hasKeystore(): Promise<boolean> {
  if (!config.FLOP_KEYSTORE_PATH || !config.FLOP_KEY_PASSWORD) return false;
  try {
    await readFile(resolve(config.FLOP_KEYSTORE_PATH));
    return true;
  } catch {
    return false;
  }
}

function requireWalletConfiguration(): string {
  if (!config.FLOP_KEYSTORE_PATH || !config.FLOP_KEY_PASSWORD) {
    throw new Error('Wallet is not configured. Run `npm run setup` and select the paid Testnet route to configure one.');
  }
  return config.FLOP_KEYSTORE_PATH;
}
