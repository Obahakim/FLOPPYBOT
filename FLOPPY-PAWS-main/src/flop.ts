import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { computeChannel, connectFlopApi, FlopClient, getFlopNetworkProfile, OnChainModelRegistry, readMeasuredRoot, runDirectSession } from '@flop-labs/sdk';
import { Keyring } from '@polkadot/keyring';
import { u8aToHex } from '@polkadot/util';
import { cryptoWaitReady, decodeAddress } from '@polkadot/util-crypto';
import { config } from './config.js';
import { directOfferEscrowBufferRaw, getFlopMeshTestnetMiners, pickTestnetMiner, TESTNET_DIRECT_MODEL, TESTNET_DIRECT_MODELS, type PickedTestnetMiner } from './miner-picker.js';
import { assertFeeMultiplierWithinLimit, FeeMultiplierSpikeError, markTestnetRpcFailure, MAX_FEE_MULTIPLIER_RAW, probeTestnetRpcEndpoint, selectHealthyTestnetRpc, type HealthyTestnetRpc } from './rpc-pool.js';

const execFileAsync = promisify(execFile);
const flopScale = 10n ** 18n;
const spikeEscrowMinimumRaw = 25n * flopScale / 10n;
const spikeFeeMultiplierRaw = 50n * 10n ** 18n;
const spikeSessionDurationSeconds = 8_000;
const normalSessionDurationSeconds = 5_000;
export type GatewayNetwork = 'testnet' | 'devnet';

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
  preferredEndpoint?: string,
): Promise<T> {
  const failures: string[] = [];
  const excluded = new Set<string>();
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    let selected: HealthyTestnetRpc | undefined;
    try {
      if (preferredEndpoint && attempt === 1) {
        const api = await connectFlopApi(preferredEndpoint, undefined, { expectedGenesisHash, timeoutMs: config.FLOP_RPC_TIMEOUT_MS });
        selected = { endpoint: preferredEndpoint, latencyMs: 0, finalizedBlock: 0n, feeMultiplierRaw: 0n, api, disconnect: () => api.disconnect() };
      } else {
        selected = await selectHealthyTestnetRpc(excluded);
      }
      return await operation(selected.api);
    } catch (error) {
      // A pool-selection error means no RPC was selected at all; it is not a
      // failed read from an endpoint and should not be retried as "unknown".
      const failedEndpoint = selected?.endpoint ?? (preferredEndpoint && attempt === 1 ? preferredEndpoint : undefined);
      if (!failedEndpoint || !isRetryableReadError(error)) throw error;
      excluded.add(failedEndpoint);
      markTestnetRpcFailure(failedEndpoint);
      failures.push(`${failedEndpoint}: ${errorMessage(error)}`);
      if (attempt < 4) {
        console.warn(`Read failed on ${failedEndpoint}; removing it from this run and selecting another healthy Testnet RPC.`);
        if (shouldRetryRead(error)) await waitBeforeRetry(attempt);
      }
    } finally {
      if (selected) await selected.disconnect().catch(() => undefined);
    }
  }
  throw new Error(`All healthy FLOP Testnet RPC endpoints failed during this read. ${failures.join(' | ')}`);
}

async function execute(
  args: string[],
  timeout = 120_000,
  allowRpcFallback = true,
  fixedRpc?: string,
): Promise<{ stdout: string; stderr: string }> {
  const failures: string[] = [];
  const excluded = new Set<string>();
  const networkIndex = args.indexOf('--network');
  const testnetOperation = networkIndex < 0 || args[networkIndex + 1] === 'testnet';
  const localKeyInspection = args.includes('keys') && args.includes('inspect');
  const attempts = allowRpcFallback && !fixedRpc ? 4 : 1;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let rpc: string | undefined = fixedRpc;
    let selection: HealthyTestnetRpc | undefined;
    try {
      if (testnetOperation && !localKeyInspection && !rpc) {
        selection = await selectHealthyTestnetRpc(excluded);
        rpc = selection.endpoint;
      }
      const { stdout, stderr } = await execFileAsync(process.execPath, [
        resolve(config.FLOP_CLI_ENTRY),
        ...(rpc ? ['--rpc', rpc] : []),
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
      if (!allowRpcFallback || !isRpcConnectionError(error) || !rpc) throw error;
      excluded.add(rpc);
      markTestnetRpcFailure(rpc);
      failures.push(`${rpc}: ${cliErrorDetails(error)}`);
      if (attempt < attempts) {
        console.warn(`Read failed on ${rpc}; removing it from this run and selecting another healthy Testnet RPC.`);
        if (isRetryableReadError(error) && shouldRetryRead(error)) await waitBeforeRetry(attempt);
      }
    } finally {
      if (selection) await selection.disconnect().catch(() => undefined);
    }
  }
  throw new Error(`All configured FLOP RPC endpoints failed. ${failures.join(' | ')}`);
}

async function run(args: string[], timeout = 30_000, allowRpcFallback = true, fixedRpc?: string): Promise<string> {
  const { stdout, stderr } = await execute(args, timeout, allowRpcFallback, fixedRpc);
  return [stdout, stderr].filter(Boolean).join('\n');
}

async function runJson<T>(args: string[], timeout = 30_000, allowRpcFallback = true, fixedRpc?: string): Promise<T> {
  const { stdout } = await execute([...args, '--json'], timeout, allowRpcFallback, fixedRpc);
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

async function getTestnetModelDetails(modelSlug = TESTNET_DIRECT_MODEL): Promise<TestnetModelDetails> {
  const registryName = modelSlug === 'qwen/qwen3-14b' ? 'Qwen/Qwen3-14B' : 'Qwen/Qwen3-8B';
  const profile = getFlopNetworkProfile('testnet');
  const expectedGenesisHash = profile.expectedGenesisHash;
  if (!expectedGenesisHash) throw new Error('The Testnet profile has no pinned genesis hash.');
  return withTestnetApi(expectedGenesisHash, async (api) => {
    const model = await new OnChainModelRegistry(api).getModelByName(registryName);
    if (!model) throw new Error(`The registered Testnet model ${modelSlug} was not found.`);
    const modelHash = hexToBytes(model.hash);
    const modelRegistry = api.query.modelRegistry;
    if (!modelRegistry?.models || !modelRegistry.allowedDecodePolicies) {
      throw new Error('The Testnet model registry queries are unavailable.');
    }
    const modelRecord: unknown = (await modelRegistry.models(modelHash)).toJSON();
    if (!isObjectRecord(modelRecord) || modelRecord.status !== 'Verified') {
      throw new Error(`The registered Testnet model ${modelSlug} is unavailable or not verified.`);
    }
    if (!Array.isArray(modelRecord.supportedPrecisions) || !modelRecord.supportedPrecisions.includes('BF16')) {
      throw new Error(`The registered Testnet model ${modelSlug} does not support BF16.`);
    }

    const policies: unknown = (await modelRegistry.allowedDecodePolicies(modelHash)).toJSON();
    if (!Array.isArray(policies) || policies.length !== 1 || typeof policies[0] !== 'string') {
      throw new Error(`The registered Testnet model ${modelSlug} does not have one unambiguous decode policy.`);
    }
    const measuredRoot = await readMeasuredRoot(api, model.hash, 'BF16');
    if (!measuredRoot) throw new Error(`The registered Testnet model ${modelSlug} has no BF16 measured root.`);

    return {
      hash: model.hash,
      genesisHash: hexToBytes(expectedGenesisHash),
      modelIdentity: {
        requestedSlug: modelSlug,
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
  feeMultiplierRaw?: string;
  offerMaxDurationBlocks?: string;
  plannedMaxTokens: number;
  plannedGn: string;
  plannedWorkRaw: string;
  plannedPromptCharacters: number;
  spikeWindow: boolean;
};

function promptForComputeBudget(prompt: string, spikeWindow: boolean, maxTokens: number): string {
  if (!spikeWindow) return prompt;
  const target = Math.max(1, Math.floor(maxTokens * 0.8));
  return `${prompt}\n\nFor this task, aim for a thorough, complete response of about ${target} tokens when the request supports that much detail. Use concrete explanations and examples where useful; do not stop after a brief summary.`;
}

async function validateTestnetMiner(
  miner: PickedTestnetMiner,
  modelDetails: TestnetModelDetails,
  maximumTotalSpendRaw?: bigint,
  prompt = 'Provide a complete and useful response to the request.',
): Promise<FeeQuotedTestnetMiner> {
  if (!TESTNET_DIRECT_MODELS.includes(miner.model as typeof TESTNET_DIRECT_MODELS[number])) throw new Error(`Unexpected model ${miner.model}.`);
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
  let escrowRaw = offerMinimumRaw + directOfferEscrowBufferRaw;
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
  let selectedMiner: EscrowSelectedTestnetMiner = {
    ...miner,
    maxFlop: rawToFlopAmount(escrowRaw),
    offerMinimumFlop: rawToFlopAmount(offerMinimumRaw),
  };
  let estimatedOpenFeeRaw = await estimateOfferOpenFee(selectedMiner, modelDetails, offer, signedOffer.minerSignature);
  const liveMultiplierRaw = await readNextFeeMultiplier();
  const spikeWindow = liveMultiplierRaw > spikeFeeMultiplierRaw;
  if (spikeWindow && miner.model !== 'qwen/qwen3-14b') {
    throw new Error(`Fees are above 50x; spike sessions require qwen/qwen3-14b so the token budget can support the larger escrow. ${miner.model} was skipped before opening.`);
  }
  const offerMaxDurationBlocks = parseOfferBigInt(offer.maxDuration, 'maximum duration');
  if (offerMaxDurationBlocks <= 0n) throw new Error('The signed offer has no usable channel duration.');
  if (spikeWindow) {
    // The opening fee is the only fee quote available before a session exists;
    // use it as a conservative, live settlement-fee proxy for escrow sizing.
    const feeBasedFloorRaw = (estimatedOpenFeeRaw * 5n + 1n) / 2n;
    const escrowFloorRaw = feeBasedFloorRaw > spikeEscrowMinimumRaw ? feeBasedFloorRaw : spikeEscrowMinimumRaw;
    escrowRaw = escrowRaw > escrowFloorRaw ? escrowRaw : escrowFloorRaw;
    const targetRaw = flopAmountToRaw(miner.maxFlop);
    if (escrowRaw > targetRaw) {
      throw new Error(`Live fees above 50x require at least ${rawToFlopAmount(escrowRaw)} FLOP escrow (2.5x the quoted extrinsic fee), above this request's ${miner.maxFlop} FLOP spend cap. No channel was opened.`);
    }
    selectedMiner = { ...selectedMiner, maxFlop: rawToFlopAmount(escrowRaw) };
    estimatedOpenFeeRaw = await estimateOfferOpenFee(selectedMiner, modelDetails, offer, signedOffer.minerSignature);
  }
  await assertMinerGasSolvency(miner.miner, estimatedOpenFeeRaw);
  if (maximumTotalSpendRaw !== undefined && escrowRaw + estimatedOpenFeeRaw > maximumTotalSpendRaw) {
    throw new Error(
      `The selected escrow and estimated opening fee total ${rawToFlopAmount(escrowRaw + estimatedOpenFeeRaw)} FLOP, `
      + `above the ${rawToFlopAmount(maximumTotalSpendRaw)} FLOP automatic-inference session limit.`,
    );
  }
  const requestedMaxTokens = spikeWindow
    ? (miner.model === 'qwen/qwen3-14b' ? 2048 : 1536)
    : 2500;
  const plannedPrompt = promptForComputeBudget(prompt, spikeWindow, requestedMaxTokens);
  const computePlan = await assertPlannedComputeCoversEscrow(miner, modelDetails, plannedPrompt, requestedMaxTokens, escrowRaw);
  return {
    ...selectedMiner,
    estimatedOpenFeeRaw: estimatedOpenFeeRaw.toString(),
    feeMultiplierRaw: liveMultiplierRaw.toString(),
    offerMaxDurationBlocks: offerMaxDurationBlocks.toString(),
    plannedMaxTokens: computePlan.maxTokens,
    plannedGn: computePlan.plannedGn.toString(),
    plannedWorkRaw: computePlan.payableRaw.toString(),
    plannedPromptCharacters: plannedPrompt.length,
    spikeWindow,
  };
}

async function assertPlannedComputeCoversEscrow(
  miner: PickedTestnetMiner,
  modelDetails: TestnetModelDetails,
  prompt: string,
  requestedMaxTokens: number,
  escrowRaw: bigint,
): Promise<{ plannedGn: bigint; maxTokens: number; payableRaw: bigint }> {
  const catalog = await computeChannel.fetchCatalog(miner.endpoint, fetch);
  const entry = catalog.find((item) => item.id === miner.model);
  if (!entry) throw new Error(`Miner ${miner.miner} does not publish ${miner.model} in its live model catalog.`);
  const model = computeChannel.directModelFromCatalog(entry, miner.miner, Date.now());
  if (u8aToHex(model.identity.modelHash).toLowerCase() !== modelDetails.hash.toLowerCase()) {
    throw new Error(`Miner ${miner.miner}'s live ${miner.model} catalog identity does not match the verified Testnet registry model.`);
  }
  const maxTokens = Math.min(requestedMaxTokens, model.maxOutputTokens);
  if (maxTokens <= 0) throw new Error(`Miner ${miner.miner} does not support a positive completion-token limit for ${miner.model}.`);
  const envelope = {
    // v2 is the longer canonical form, so its byte count safely covers either
    // the plain or structured request selected by the SDK at runtime.
    version: 'flop.chat-turn.v2' as const,
    model: miner.model,
    messages: [{ role: 'user' as const, content: prompt }],
    max_tokens: maxTokens,
  };
  const plannedGn = computeChannel.worstCaseTurnGn(model.price, model.contextLength, envelope);
  const profile = getFlopNetworkProfile('testnet');
  if (!profile.expectedGenesisHash) throw new Error('The Testnet profile has no pinned genesis hash.');
  const payableRaw = await withTestnetApi(profile.expectedGenesisHash, async (api) => {
    const hash = await api.rpc.chain.getFinalizedHead();
    const at = await api.at(hash);
    const pricePerGn = await computeChannel.readModelPricePerGn(at, modelDetails.hash);
    const basePerTurn = BigInt((at.consts as any).computeChannel.basePerTurn.toString());
    return basePerTurn + pricePerGn * plannedGn;
  });
  if (payableRaw < escrowRaw) {
    throw new Error(
      `Planned ${miner.model} work for this prompt and ${maxTokens} completion tokens covers only ${rawToFlopAmount(payableRaw)} FLOP `
      + `(${plannedGn} G_n) at the finalized fixed price, below the ${rawToFlopAmount(escrowRaw)} FLOP escrow. `
      + 'No channel was opened; choose a higher-compute model, increase the bounded completion budget, or lower the escrow.',
    );
  }
  return { plannedGn, maxTokens, payableRaw };
}

async function readNextFeeMultiplier(): Promise<bigint> {
  const profile = getFlopNetworkProfile('testnet');
  if (!profile.expectedGenesisHash) throw new Error('The Testnet profile has no pinned genesis hash.');
  return withTestnetApi(profile.expectedGenesisHash, async (api) => {
    const query = (api.query as any).transactionPayment?.nextFeeMultiplier;
    if (typeof query !== 'function') throw new Error('Testnet RPC does not expose the live transaction fee multiplier. Paid inference is paused before channel opening.');
    const value = await query();
    return BigInt(value.toString());
  });
}

async function assertMinerGasSolvency(miner: string, estimatedFeeRaw: bigint): Promise<void> {
  const profile = getFlopNetworkProfile('testnet');
  if (!profile.expectedGenesisHash) throw new Error('The Testnet profile has no pinned genesis hash.');
  await withTestnetApi(profile.expectedGenesisHash, async (api) => {
    const account = await (api.query as any).system.account(miner);
    const freeRaw = BigInt(account.data.free.toString());
    const requiredRaw = estimatedFeeRaw * 2n > 5n * 10n ** 17n ? estimatedFeeRaw * 2n : 5n * 10n ** 17n;
    if (freeRaw < requiredRaw) {
      throw new Error(`Miner ${miner} has only ${rawToFlopAmount(freeRaw)} free FLOP for gas; at least ${rawToFlopAmount(requiredRaw)} is required before opening. Choose a more solvent miner.`);
    }
  });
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

export async function quoteDirectMinerOpenFee(miner: FeeQuotedTestnetMiner, rpcEndpoint?: string): Promise<bigint> {
  const modelDetails = await getTestnetModelDetails(miner.model);
  await assertMinerHasAvailableCapacity(miner.miner, rpcEndpoint);
  const signedOffer = await getCurrentSignedTestnetOffer(miner, modelDetails);
  if (parseOfferBigInt(signedOffer.offer.minEscrow, 'minimum escrow') !== flopAmountToRaw(miner.offerMinimumFlop)) {
    throw new Error('The signed offer minimum changed after confirmation. No transaction was submitted; send /infer again to review the current offer.');
  }
  return estimateOfferOpenFee(miner, modelDetails, signedOffer.offer, signedOffer.minerSignature, rpcEndpoint);
}

async function assertMinerHasAvailableCapacity(miner: string, rpcEndpoint?: string): Promise<void> {
  const profile = getFlopNetworkProfile('testnet');
  if (!profile.expectedGenesisHash) throw new Error('The Testnet profile has no pinned genesis hash.');
  await withTestnetApi(profile.expectedGenesisHash, async (api) => assertMinerCapacityAtApi(api, miner), rpcEndpoint);
}

async function assertMinerCapacityAtApi(api: Awaited<ReturnType<typeof connectFlopApi>>, miner: string): Promise<void> {
    const capacity = await computeChannel.readMinerCapacity(api, miner);
    if (capacity && !capacity.fits) {
      throw new Error(
        `Miner capacity check rejected a new channel at finalized block ${capacity.block} `
        + `(${capacity.reason ?? 'unknown reason'}): ${capacity.free} G_n/s free of ${capacity.cap} G_n/s, `
        + `${capacity.reserved} G_n/s reserved, and the channel requires ${capacity.rate} G_n/s. `
        + 'No session was submitted; choose another miner.',
      );
    }
}

async function estimateOfferOpenFee(
  miner: EscrowSelectedTestnetMiner,
  modelDetails: TestnetModelDetails,
  offer: TestnetOfferTerms,
  minerSignature: string,
  rpcEndpoint?: string,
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
  }, rpcEndpoint);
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
  prompt = 'Provide a complete and useful response to the request.',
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
      return await validateTestnetMiner(candidate, modelDetails, maximumTotalSpendRaw, prompt);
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
        return await validateTestnetMiner(candidate, modelDetails, maximumTotalSpendRaw, prompt);
      } catch (error) {
        failures.push(`${candidate.source} candidate ${candidate.miner}: ${errorMessage(error)}`);
      }
    }
  } catch (error) {
    failures.push(`FLOPMesh discovery: ${errorMessage(error)}`);
  }

  throw new Error(`No paid Testnet miner passed signed-offer and live-readiness checks. ${failures.join(' | ')}`);
}

export async function selectFlopMeshTestnetMiner(targetFlop = '100', prompt = 'Provide a complete and useful response to the request.'): Promise<FeeQuotedTestnetMiner> {
  await computeChannel.ready();
  let candidates: PickedTestnetMiner[];
  try {
    candidates = await getFlopMeshTestnetMiners(targetFlop);
  } catch (error) {
    const details = errorMessage(error);
    return selectManualInferenceFallback(targetFlop, prompt, `FLOPMesh discovery failed: ${details}`);
  }
  const failures: string[] = [];
  for (const candidate of candidates) {
    try {
      const modelDetails = await getTestnetModelDetails(candidate.model);
      return await validateTestnetMiner(candidate, modelDetails, undefined, prompt);
    } catch (error) {
      failures.push(`${candidate.miner}: ${errorMessage(error)}`);
    }
  }
  return selectManualInferenceFallback(
    targetFlop,
    prompt,
    `No FLOPMesh-discovered paid Testnet miner passed signed-offer and live-readiness checks `
    + `within the ${targetFlop} FLOP escrow limit${failures.length ? ` (${failures.join(' | ')})` : ''}`,
  );
}

async function selectManualInferenceFallback(targetFlop: string, prompt: string, reason: string): Promise<FeeQuotedTestnetMiner> {
  try {
    // FLOPMesh's feed may be healthy while publishing a different model than
    // this bot's configured manual route. Try the Testnet picker in that case
    // too, then apply the same signed-offer, readiness, balance, and fee checks
    // before showing the spend confirmation.
    return await selectTestnetMiner(targetFlop, undefined, prompt);
  } catch (error) {
    throw new Error(`${reason}; the Testnet picker fallback also failed (${errorMessage(error)}). No channel was opened.`);
  }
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

function isRetryableRpcReadFailure(error: unknown): boolean {
  const text = errorMessage(error);
  return /fetch failed|failed HTTP request|RPC unreachable|could not connect|timed out|timeout|ECONNRESET|ECONNREFUSED|ETIMEDOUT/i.test(text);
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

export async function requestFaucet(address: string, network: GatewayNetwork, nonce?: string, feeOverrideMultiplierRaw?: bigint): Promise<{
  amount?: number | string;
  tx_hash?: string;
  finalized?: boolean;
  transfer?: string;
  nonce?: number;
}> {
  const configuredKeystore = requireWalletConfiguration();
  const keystore = config.FLOP_DID_KEYSTORE_PATH ?? configuredKeystore;
  if (network !== 'testnet') {
    return runJson([
      '--network', network,
      '--keystore', keystore,
      '--password-env', 'FLOP_KEY_PASSWORD',
      'faucet', 'request', address,
      ...(nonce ? ['--nonce', nonce] : []),
    ], 180_000, false);
  }
  const selection = await selectHealthyTestnetRpc();
  try {
    if (feeOverrideMultiplierRaw === undefined) assertFeeMultiplierWithinLimit(selection);
    else if (selection.feeMultiplierRaw > feeOverrideMultiplierRaw) throw new FeeMultiplierSpikeError(selection);
    return await runJson([
      '--network', network,
      '--keystore', keystore,
      '--password-env', 'FLOP_KEY_PASSWORD',
      'faucet', 'request', address,
      ...(nonce ? ['--nonce', nonce] : []),
    ], 180_000, false, selection.endpoint);
  } catch (error) {
    if (isRpcConnectionError(error)) markTestnetRpcFailure(selection.endpoint);
    throw error;
  } finally {
    await selection.disconnect();
  }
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

export async function runDirectMinerInference(
  prompt: string,
  miner: FeeQuotedTestnetMiner,
  rpcEndpoint?: string,
  feeOverrideMultiplierRaw?: bigint,
): Promise<DirectMinerResult> {
  let selection: HealthyTestnetRpc;
  if (rpcEndpoint) {
    try {
      selection = await probeTestnetRpcEndpoint(rpcEndpoint);
    } catch (error) {
      if (!isRpcConnectionError(error)) throw error;
      markTestnetRpcFailure(rpcEndpoint);
      selection = await selectHealthyTestnetRpc(new Set([rpcEndpoint]));
    }
  } else {
    selection = await selectHealthyTestnetRpc();
  }
  let client: FlopClient | undefined;
  try {
    if (feeOverrideMultiplierRaw === undefined) assertFeeMultiplierWithinLimit(selection);
    if (selection.feeMultiplierRaw > spikeFeeMultiplierRaw && !miner.spikeWindow) {
      throw new Error('Fees crossed 50x after this request was compute-sized. No channel was opened; send /infer again so model, prompt length, output tokens and escrow can be reviewed together.');
    }
    const excluded = new Set<string>();
    for (let attempt = 0; ; attempt += 1) {
      try {
        await assertMinerCapacityAtApi(selection.api, miner.miner);
        break;
      } catch (error) {
        if (!isRetryableRpcReadFailure(error) || attempt >= 3) throw error;
        excluded.add(selection.endpoint);
        await selection.disconnect().catch(() => undefined);
        selection = await selectHealthyTestnetRpc(excluded);
        if (feeOverrideMultiplierRaw === undefined) assertFeeMultiplierWithinLimit(selection);
        else if (selection.feeMultiplierRaw > feeOverrideMultiplierRaw) throw new FeeMultiplierSpikeError(selection);
      }
    }
    const configuredKeystore = requireWalletConfiguration();
    const keystore = config.FLOP_DID_KEYSTORE_PATH ?? configuredKeystore;
    if (!config.FLOP_KEY_PASSWORD) throw new Error('The configured wallet password is unavailable.');
    await cryptoWaitReady();
    const stored = JSON.parse(await readFile(resolve(keystore), 'utf8')) as {
      encoding?: { content?: unknown[] };
      [key: string]: unknown;
    };
    const encodedType = stored.encoding?.content?.[1];
    const keyType = typeof encodedType === 'string' ? encodedType : 'sr25519';
    const keyring = new Keyring({ type: keyType as 'ed25519' | 'sr25519' | 'ecdsa', ss58Format: 42 });
    const pair = keyring.addFromJson(stored as unknown as Parameters<typeof keyring.addFromJson>[0]);
    pair.decodePkcs8(config.FLOP_KEY_PASSWORD);
    client = FlopClient.fromApi(selection.api, pair);
    const modelDetails = await getTestnetModelDetails(miner.model);
    const escrowRaw = flopAmountToRaw(miner.maxFlop);
    const sessionPrompt = promptForComputeBudget(prompt, miner.spikeWindow, miner.plannedMaxTokens);
    const computePlan = await assertPlannedComputeCoversEscrow(miner, modelDetails, sessionPrompt, miner.plannedMaxTokens, escrowRaw);
    if (computePlan.maxTokens !== miner.plannedMaxTokens) {
      throw new Error('The live model catalog changed its output-token cap after confirmation. No channel was opened; send /infer again to review the updated compute plan.');
    }
    const offerMaxDurationBlocks = BigInt(miner.offerMaxDurationBlocks ?? '0');
    const blockMs = BigInt((selection.api.consts as any).babe.expectedBlockTime.toString());
    if (blockMs <= 0n) throw new Error('The Testnet runtime returned an invalid expected block time.');
    const desiredDurationSeconds = miner.spikeWindow ? spikeSessionDurationSeconds : normalSessionDurationSeconds;
    const offerDurationSeconds = Number(offerMaxDurationBlocks * blockMs / 1000n);
    const sessionDurationSeconds = Math.min(desiredDurationSeconds, offerDurationSeconds);
    if (!Number.isSafeInteger(sessionDurationSeconds) || sessionDurationSeconds <= 0) {
      throw new Error('The selected signed offer has no usable duration after applying its block limit.');
    }
    let result;
    try {
      result = await runDirectSession({
        api: client.api,
        signer: client.signer,
        miner: miner.miner,
        model: miner.model,
        prompt: sessionPrompt,
        maxFlop: flopAmountToRaw(miner.maxFlop),
        maxTokens: miner.plannedMaxTokens,
        maxDurationSeconds: sessionDurationSeconds,
        beforeOpen: async (method, args) => {
          const call = (client!.api.tx as any).computeChannel?.[method];
          if (typeof call !== 'function') throw new Error(`Cannot quote ${method} immediately before opening the paid channel.`);
          const [fee, multiplierCodec] = await Promise.all([
            call(...args).paymentInfo(client!.signer.address),
            (client!.api.query as any).transactionPayment.nextFeeMultiplier(),
          ]);
          const liveMultiplierRaw = BigInt(multiplierCodec.toString());
          if (liveMultiplierRaw > spikeFeeMultiplierRaw) {
            const estimatedSettlementFeeRaw = BigInt(fee.partialFee.toString());
            const feeBasedFloorRaw = (estimatedSettlementFeeRaw * 5n + 1n) / 2n;
            const escrowFloorRaw = feeBasedFloorRaw > spikeEscrowMinimumRaw ? feeBasedFloorRaw : spikeEscrowMinimumRaw;
            if (flopAmountToRaw(miner.maxFlop) < escrowFloorRaw) {
              throw new Error(`Fees rose above 50x immediately before opening; escrow ${miner.maxFlop} FLOP is below the required ${rawToFlopAmount(escrowFloorRaw)} FLOP floor. No channel was opened; review the higher spend before retrying.`);
            }
            if (miner.model !== 'qwen/qwen3-14b') {
              throw new Error(`Fees rose above 50x immediately before opening; ${miner.model} does not meet the qwen/qwen3-14b spike-window model policy. No channel was opened.`);
            }
            if (!miner.spikeWindow) {
              throw new Error('Fees crossed 50x after this request was compute-sized. No channel was opened; send /infer again to review the spike-window compute plan.');
            }
          }
          const finalizedHash = await client!.api.rpc.chain.getFinalizedHead();
          const at = await client!.api.at(finalizedHash);
          const pricePerGn = await computeChannel.readModelPricePerGn(at, modelDetails.hash);
          const basePerTurn = BigInt((at.consts as any).computeChannel.basePerTurn.toString());
          if (basePerTurn + pricePerGn * computePlan.plannedGn < escrowRaw) {
            throw new Error('The finalized model price changed after the compute preflight; planned prompt and token work no longer cover escrow. No channel was opened.');
          }
        },
        via: 'offer',
        endpoint: miner.endpoint,
        indexerUrl: miner.indexerUrl,
        maxFeeMultiplierRaw: feeOverrideMultiplierRaw ?? MAX_FEE_MULTIPLIER_RAW,
      });
    } catch (error) {
      if (isRetryableRpcReadFailure(error)) markTestnetRpcFailure(selection.endpoint);
      if (error && typeof error === 'object' && Reflect.get(error, 'name') === 'FeeMultiplierExceededError') {
        const multiplierRaw = BigInt(String(Reflect.get(error, 'multiplierRaw')));
        throw new FeeMultiplierSpikeError({ ...selection, feeMultiplierRaw: multiplierRaw });
      }
      throw error;
    }
    return {
      reply: result.reply,
      miner: result.miner,
      channel: u8aToHex(result.channelId),
      settle_tx: result.settleTx,
      cooperative: 'cooperative' in result.settlement && result.settlement.cooperative,
      verified_turns: result.receipts.length,
      completion_tokens: result.receipts[0]?.completionTokens?.toString(),
    };
  } finally {
    if (client) await client.disconnect().catch(() => undefined);
    await selection.disconnect().catch(() => undefined);
  }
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
