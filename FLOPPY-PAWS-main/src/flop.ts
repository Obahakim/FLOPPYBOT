import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { computeChannel, connectFlopApi, getFlopNetworkProfile, OnChainModelRegistry, readMeasuredRoot } from '@flop-labs/sdk';
import { decodeAddress } from '@polkadot/util-crypto';
import { config } from './config.js';
import { directOfferEscrowBufferRaw, getFlopMeshTestnetMiners, pickTestnetMiner, TESTNET_DIRECT_MODEL, type PickedTestnetMiner } from './miner-picker.js';

const execFileAsync = promisify(execFile);
export type GatewayNetwork = 'testnet' | 'devnet';

function rpcEndpoints(): string[] {
  return [...new Set([config.FLOP_RPC_URL, config.FLOP_RPC_FALLBACK_URL].filter(Boolean))];
}

function isRpcConnectionError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const details = [
    Reflect.get(error, 'message'),
    Reflect.get(error, 'code'),
    Reflect.get(error, 'stderr'),
    Reflect.get(error, 'stdout'),
  ].filter((value): value is string => typeof value === 'string').join('\n');
  return /RPC unreachable|unable to initialize the API|unable to retrieve header|header was not found in the database|api called for an unknown block|unknown block|failed HTTP request|\[429\]|too many requests|ErrorEvent|disconnected from|could not connect|timed out|timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH/i.test(details);
}

function isRetryableReadError(error: unknown): boolean {
  return isRpcConnectionError(error) || /(?:HTTP\s+503|service unavailable)/i.test(cliErrorDetails(error));
}

function isUnresolvedBlockError(error: unknown): boolean {
  return /unable to retrieve header|header was not found in the database|api called for an unknown block|unknown block/i.test(cliErrorDetails(error));
}

function shouldRetryRead(error: unknown): boolean {
  return isUnresolvedBlockError(error) || /(?:HTTP\s+503|service unavailable)/i.test(cliErrorDetails(error));
}

function waitBeforeRetry(attempt: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 300 * attempt));
}

function cliErrorDetails(error: unknown): string {
  if (!error || typeof error !== 'object') return errorMessage(error);
  return [
    Reflect.get(error, 'message'),
    Reflect.get(error, 'stderr'),
    Reflect.get(error, 'stdout'),
  ].filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .map((value) => value.trim())
    .join('\n')
    .slice(0, 1_200);
}

async function withTestnetApi<T>(
  expectedGenesisHash: string,
  operation: (api: Awaited<ReturnType<typeof connectFlopApi>>) => Promise<T>,
): Promise<T> {
  const failures: string[] = [];
  const endpoints = rpcEndpoints();
  for (let index = 0; index < endpoints.length; index += 1) {
    const rpc = endpoints[index]!;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      let api: Awaited<ReturnType<typeof connectFlopApi>> | undefined;
      try {
        api = await connectFlopApi(rpc, undefined, { expectedGenesisHash });
        return await operation(api);
      } catch (error) {
        if (!isRetryableReadError(error)) throw error;
        if (attempt < 3 && shouldRetryRead(error)) {
          console.warn(`Testnet RPC returned an unknown block; retrying the read (${attempt}/3).`);
          await waitBeforeRetry(attempt);
          continue;
        }
        failures.push(`${rpc}: ${errorMessage(error)}`);
        if (index === endpoints.length - 1) {
          throw new Error(`All configured FLOP RPC endpoints failed. ${failures.join(' | ')}`);
        }
        console.warn('Primary FLOP RPC failed during a Testnet read; trying the configured fallback.');
        break;
      } finally {
        if (api) await api.disconnect();
      }
    }
  }
  throw new Error(`Unable to connect to a verified Testnet RPC endpoint. ${failures.join(' | ')}`);
}

async function execute(
  args: string[],
  timeout = 120_000,
  allowRpcFallback = true,
): Promise<{ stdout: string; stderr: string }> {
  const endpoints = rpcEndpoints();
  const failures: string[] = [];
  for (let index = 0; index < endpoints.length; index += 1) {
    const rpc = endpoints[index]!;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const { stdout, stderr } = await execFileAsync(process.execPath, [
          resolve(config.FLOP_CLI_ENTRY),
          '--rpc', rpc,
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
      } catch (error) {
        if (!allowRpcFallback || !isRetryableReadError(error)) throw error;
        if (attempt < 3 && shouldRetryRead(error)) {
          console.warn(`Testnet RPC returned an unknown block; retrying the read (${attempt}/3).`);
          await waitBeforeRetry(attempt);
          continue;
        }
        if (!isRpcConnectionError(error)) throw error;
        failures.push(`${rpc}: ${cliErrorDetails(error)}`);
        if (index < endpoints.length - 1) {
          console.warn('Primary FLOP RPC unavailable; trying the configured fallback.');
        }
        break;
      }
    }
  }
  throw new Error(`All configured FLOP RPC endpoints failed. ${failures.join(' | ')}`);
}

async function run(args: string[], timeout = 30_000, allowRpcFallback = true): Promise<string> {
  const { stdout, stderr } = await execute(args, timeout, allowRpcFallback);
  return [stdout, stderr].filter(Boolean).join('\n');
}

async function runJson<T>(args: string[], timeout = 30_000, allowRpcFallback = true): Promise<T> {
  const { stdout } = await execute([...args, '--json'], timeout, allowRpcFallback);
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
  return withTestnetApi(expectedGenesisHash, async (api) => {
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
  });
}

type TestnetOfferTerms = {
  miner?: unknown;
  modelHash?: unknown;
  precision?: unknown;
  enclaveKey?: unknown;
  minEscrow?: unknown;
  maxTurns?: unknown;
  maxDuration?: unknown;
  reattestEvery?: unknown;
  capacityHint?: unknown;
  expiry?: unknown;
  nonce?: unknown;
  feeProfile?: unknown;
  forward?: unknown;
};

type TestnetOfferListing = {
  ok?: boolean;
  offers?: Array<{
    offer?: TestnetOfferTerms;
    minerSignature?: unknown;
  }>;
};

type EscrowSelectedTestnetMiner = PickedTestnetMiner & {
  offerMinimumFlop: string;
};

export type FeeQuotedTestnetMiner = EscrowSelectedTestnetMiner & {
  estimatedOpenFeeRaw: string;
};

async function validateTestnetMiner(
  miner: PickedTestnetMiner,
  modelDetails: TestnetModelDetails,
  maximumTotalSpendRaw?: bigint,
): Promise<FeeQuotedTestnetMiner> {
  if (miner.model !== TESTNET_DIRECT_MODEL) throw new Error(`Unexpected model ${miner.model}.`);
  if (miner.modelHash && miner.modelHash.toLowerCase() !== modelDetails.hash.toLowerCase()) {
    throw new Error('The discovery feed model hash does not match the registered Testnet model.');
  }

  const signedOffer = await getCurrentSignedTestnetOffer(miner, modelDetails);
  const offer = signedOffer.offer;
  if (typeof offer.enclaveKey !== 'string' || !/^0x[0-9a-f]{64}$/i.test(offer.enclaveKey)) {
    throw new Error('The verified offer did not include a valid miner session key.');
  }
  const offerMinimumRaw = parseOfferBigInt(offer.minEscrow, 'minimum escrow');
  const targetEscrowRaw = flopAmountToRaw(miner.maxFlop);
  const escrowRaw = offerMinimumRaw + directOfferEscrowBufferRaw;
  if (offerMinimumRaw > targetEscrowRaw) {
    throw new Error(`The signed offer minimum ${rawToFlopAmount(offerMinimumRaw)} FLOP exceeds the ${miner.maxFlop} FLOP escrow target.`);
  }
  if (escrowRaw > targetEscrowRaw) {
    throw new Error(`The offer minimum plus the 0.05 FLOP buffer exceeds the ${miner.maxFlop} FLOP escrow target.`);
  }
  await assertMinerHasAvailableCapacity(miner.miner);

  await computeChannel.fetchProvenSessionInfo(miner.endpoint, {
    genesisHash: modelDetails.genesisHash,
    account: decodeAddress(miner.miner),
    minerAddress: miner.miner,
    enclaveKey: hexToBytes(offer.enclaveKey),
    modelIdentity: modelDetails.modelIdentity,
  }, fetch, AbortSignal.timeout(25_000), 2);
  const selectedMiner: EscrowSelectedTestnetMiner = {
    ...miner,
    maxFlop: rawToFlopAmount(escrowRaw),
    offerMinimumFlop: rawToFlopAmount(offerMinimumRaw),
  };
  const estimatedOpenFeeRaw = await estimateOfferOpenFee(selectedMiner, modelDetails, offer, signedOffer.minerSignature);
  if (maximumTotalSpendRaw !== undefined && escrowRaw + estimatedOpenFeeRaw > maximumTotalSpendRaw) {
    throw new Error(
      `The selected escrow and estimated opening fee total ${rawToFlopAmount(escrowRaw + estimatedOpenFeeRaw)} FLOP, `
      + `above the ${rawToFlopAmount(maximumTotalSpendRaw)} FLOP automatic-inference session limit.`,
    );
  }
  return { ...selectedMiner, estimatedOpenFeeRaw: estimatedOpenFeeRaw.toString() };
}

async function getCurrentSignedTestnetOffer(
  miner: PickedTestnetMiner,
  modelDetails: TestnetModelDetails,
): Promise<{ offer: TestnetOfferTerms; minerSignature: string }> {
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
  const signedOffer = listing.offers?.find(({ offer: terms }) => (
    terms?.miner === miner.miner
    && typeof terms.modelHash === 'string'
    && terms.modelHash.toLowerCase() === modelDetails.hash.toLowerCase()
    && terms.precision === 2
  ));
  if (!listing.ok || !signedOffer?.offer || typeof signedOffer.minerSignature !== 'string') {
    throw new Error(`No current signed offer from this miner fits the ${miner.maxFlop} FLOP escrow.`);
  }
  return { offer: signedOffer.offer, minerSignature: signedOffer.minerSignature };
}

export async function quoteDirectMinerOpenFee(miner: FeeQuotedTestnetMiner): Promise<bigint> {
  const modelDetails = await getTestnetModelDetails();
  await assertMinerHasAvailableCapacity(miner.miner);
  const signedOffer = await getCurrentSignedTestnetOffer(miner, modelDetails);
  if (parseOfferBigInt(signedOffer.offer.minEscrow, 'minimum escrow') !== flopAmountToRaw(miner.offerMinimumFlop)) {
    throw new Error('The signed offer minimum changed after confirmation. No transaction was submitted; send /infer again to review the current offer.');
  }
  return estimateOfferOpenFee(miner, modelDetails, signedOffer.offer, signedOffer.minerSignature);
}

async function assertMinerHasAvailableCapacity(miner: string): Promise<void> {
  const profile = getFlopNetworkProfile('testnet');
  if (!profile.expectedGenesisHash) throw new Error('The Testnet profile has no pinned genesis hash.');
  await withTestnetApi(profile.expectedGenesisHash, async (api) => {
    const capacity = await computeChannel.readMinerCapacity(api, miner);
    if (capacity && !capacity.fits) {
      throw new Error(
        `Miner capacity check rejected a new channel at finalized block ${capacity.block} `
        + `(${capacity.reason ?? 'unknown reason'}): ${capacity.free} G_n/s free of ${capacity.cap} G_n/s, `
        + `${capacity.reserved} G_n/s reserved, and the channel requires ${capacity.rate} G_n/s. `
        + 'No session was submitted; choose another miner.',
      );
    }
  });
}

async function estimateOfferOpenFee(
  miner: EscrowSelectedTestnetMiner,
  modelDetails: TestnetModelDetails,
  offer: TestnetOfferTerms,
  minerSignature: string,
): Promise<bigint> {
  if (typeof offer.miner !== 'string' || offer.miner !== miner.miner
    || typeof offer.modelHash !== 'string' || offer.modelHash.toLowerCase() !== modelDetails.hash.toLowerCase()
    || typeof offer.enclaveKey !== 'string'
    || typeof offer.precision !== 'number' || offer.precision !== 2
    || parseOfferBigInt(offer.minEscrow, 'minimum escrow') > flopAmountToRaw(miner.maxFlop)
    || (offer.forward !== undefined && offer.forward !== null)) {
    throw new Error('The signed offer cannot be safely quoted for a paid session.');
  }
  const feeProfile = offer.feeProfile === undefined || offer.feeProfile === null
    ? undefined
    : parseOfferNumber(offer.feeProfile, 'fee profile');
  if (feeProfile !== undefined && feeProfile !== 1) {
    throw new Error('The signed offer uses an unsupported inference fee profile.');
  }
  const sessionOffer = {
    ...(feeProfile === undefined ? {} : { feeProfile: 1 as const }),
    miner: offer.miner,
    modelHash: hexToBytes(offer.modelHash),
    precision: offer.precision,
    enclaveKey: hexToBytes(offer.enclaveKey),
    minEscrow: parseOfferBigInt(offer.minEscrow, 'minimum escrow'),
    maxTurns: parseOfferNumber(offer.maxTurns, 'maximum turns'),
    maxDuration: parseOfferBigInt(offer.maxDuration, 'maximum duration'),
    reattestEvery: parseOfferNumber(offer.reattestEvery, 'reattest interval'),
    capacityHint: parseOfferNumber(offer.capacityHint, 'capacity hint'),
    expiry: parseOfferBigInt(offer.expiry, 'offer expiry'),
    nonce: parseOfferBigInt(offer.nonce, 'offer nonce'),
  };
  const address = await walletAddress();
  const [method, args] = computeChannel.offerOpenCall({
    offer: sessionOffer,
    minerSignature: parseHexBytes(minerSignature, 64, 'miner signature'),
    measuredRoot: modelDetails.modelIdentity.measuredRoot,
    decodePolicyHash: modelDetails.modelIdentity.decodePolicyHash,
    agentKey: decodeAddress(address),
    escrow: flopAmountToRaw(miner.maxFlop),
    agentSignature: new Uint8Array(64),
  });
  const profile = getFlopNetworkProfile('testnet');
  if (!profile.expectedGenesisHash) throw new Error('The Testnet profile has no pinned genesis hash.');
  return withTestnetApi(profile.expectedGenesisHash, async (api) => {
    if (method === 'forceOpen') throw new Error('A force-open fee quote is not valid for this paid route.');
    const pallet = api.tx.computeChannel;
    if (!pallet) throw new Error('Testnet compute-channel calls are unavailable for fee quoting.');
    const openCall = method === 'openChannelWithOffer'
      ? pallet.openChannelWithOffer
      : pallet.openChannelWithProfiledOffer;
    if (typeof openCall !== 'function') throw new Error('The Testnet signed-offer call is unavailable for fee quoting.');
    const transaction = openCall(...args);
    const quote = await transaction.paymentInfo(address);
    const fee = BigInt(quote.partialFee.toString());
    if (fee <= 0n) throw new Error('The Testnet returned an invalid paid-session fee estimate.');
    return fee;
  });
}

function parseOfferBigInt(value: unknown, label: string): bigint {
  if ((typeof value !== 'string' && typeof value !== 'number') || !/^(?:0|[1-9]\d*)$/.test(String(value))) {
    throw new Error(`The signed offer has an invalid ${label}.`);
  }
  return BigInt(String(value));
}

function parseOfferNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`The signed offer has an invalid ${label}.`);
  }
  return value;
}

function parseHexBytes(value: string, length: number, label: string): Uint8Array {
  if (!new RegExp(`^0x(?:[0-9a-f]{2}){${length}}$`, 'i').test(value)) {
    throw new Error(`The signed offer has an invalid ${label}.`);
  }
  return Uint8Array.from(Buffer.from(value.slice(2), 'hex'));
}

function flopAmountToRaw(value: string): bigint {
  const [whole, fraction = ''] = value.split('.');
  if (fraction.length > 18 || !/^\d+$/.test(whole ?? '') || !/^\d*$/.test(fraction)) {
    throw new Error('Configured direct escrow is not a valid FLOP amount.');
  }
  return BigInt(whole!) * 10n ** 18n + BigInt((fraction + '0'.repeat(18)).slice(0, 18) || '0');
}

function rawToFlopAmount(raw: bigint): string {
  const scale = 10n ** 18n;
  const whole = raw / scale;
  const fraction = (raw % scale).toString().padStart(18, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

export async function selectTestnetMiner(
  targetFlop = '100',
  maximumTotalSpendFlop?: string,
): Promise<FeeQuotedTestnetMiner> {
  const modelDetails = await getTestnetModelDetails();
  await computeChannel.ready();
  const failures: string[] = [];
  const maximumTotalSpendRaw = maximumTotalSpendFlop === undefined
    ? undefined
    : flopAmountToRaw(maximumTotalSpendFlop);
  if (maximumTotalSpendRaw !== undefined && maximumTotalSpendRaw <= 0n) {
    throw new Error('Automatic-inference total-spend limit must be greater than 0 FLOP.');
  }

  try {
    const candidate = await pickTestnetMiner(targetFlop);
    try {
      return await validateTestnetMiner(candidate, modelDetails, maximumTotalSpendRaw);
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
        return await validateTestnetMiner(candidate, modelDetails, maximumTotalSpendRaw);
      } catch (error) {
        failures.push(`${candidate.source} candidate ${candidate.miner}: ${errorMessage(error)}`);
      }
    }
  } catch (error) {
    failures.push(`FLOPMesh discovery: ${errorMessage(error)}`);
  }

  throw new Error(`No paid Testnet miner passed signed-offer and live-readiness checks. ${failures.join(' | ')}`);
}

export async function selectFlopMeshTestnetMiner(targetFlop = '100'): Promise<FeeQuotedTestnetMiner> {
  const modelDetails = await getTestnetModelDetails();
  await computeChannel.ready();
  const candidates = await getFlopMeshTestnetMiners(targetFlop);
  const failures: string[] = [];
  for (const candidate of candidates) {
    try {
      return await validateTestnetMiner(candidate, modelDetails);
    } catch (error) {
      failures.push(`${candidate.miner}: ${errorMessage(error)}`);
    }
  }
  throw new Error(
    `No FLOPMesh-discovered paid Testnet miner passed signed-offer and live-readiness checks `
    + `within the ${targetFlop} FLOP escrow limit. ${failures.join(' | ')}`,
  );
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
  const result = await runJson<{ address?: string }>(
    ['keys', 'inspect', keystorePath],
    config.FLOP_RPC_TIMEOUT_MS + 10_000,
  );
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
  ], 180_000, false);
}

export async function accountBalance(address: string, network: GatewayNetwork): Promise<{ source: 'rpc'; free: string; reserved: string }> {
  try {
    // Allow the CLI's bounded RPC connection attempts to finish and return its
    // structured error instead of having the parent kill it at the same time.
    const balance = await runJson<{ free: string; reserved: string }>(
      ['--network', network, 'balance', address],
      config.FLOP_RPC_TIMEOUT_MS + 10_000,
    );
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
  await assertMinerHasAvailableCapacity(miner.miner);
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
  return runJson<DirectMinerResult>(args, 1_300_000, false);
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
