import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { computeChannel, getFlopNetworkProfile } from '@flop-labs/sdk';
import { Keyring } from '@polkadot/keyring';
import { hexToU8a, u8aToHex } from '@polkadot/util';
import { base58Decode, cryptoWaitReady, decodeAddress, encodeAddress } from '@polkadot/util-crypto';
import { config } from './config.js';
import { formatFeeMultiplier, selectHealthyTestnetRpc } from './rpc-pool.js';
import { unsettledInferenceReports } from './usage.js';
import { inspectAgentIdentity } from './did.js';
import { guardWalletSubmissionApi } from './roles.js';

const flopScale = 10n ** 18n;
const explorerPageSize = 100;
const explorerUrl = 'https://testnet.flopscan.io/api/compute-channels';

export type RecoveryChannel = {
  id: string;
  state: string;
  openedAt: string;
  expiryBlock?: string;
  currentBlock: string;
  escrow: string;
  owner?: string;
  eligible: boolean;
  eligibility: string;
};

export type RecoveryChannelResult = RecoveryChannel & {
  status: 'recovered' | 'not_expired' | 'unknown_expiry' | 'already_closed' | 'insufficient_buffer' | 'awaiting_fee_approval' | 'failed';
  recoveryMethod?: 'timeout' | 'expireForceOpen';
  transactionHash?: string;
  estimatedFee?: string;
  updatedFreeFlop?: string;
  detail?: string;
};

export type RecoveryRunResult = {
  wallet: string;
  block: string;
  maxFeeMultiplier: string;
  minimumFreeFlop: string;
  channels: RecoveryChannelResult[];
  feeApproval?: {
    channelId: string;
    multiplier: string;
    multiplierRaw: string;
    estimatedFee: string;
    remainingChannelIds: string[];
  };
};

function amountRaw(value: string): bigint {
  const [whole, fraction = ''] = value.split('.');
  if (!/^(?:0|[1-9]\d*)$/.test(whole ?? '') || !/^\d*$/.test(fraction) || fraction.length > 18) {
    throw new Error('Recovery FLOP amounts must be nonnegative decimals with at most 18 places.');
  }
  return BigInt(whole!) * flopScale + BigInt((fraction + '0'.repeat(18)).slice(0, 18) || '0');
}

function amountText(raw: bigint): string {
  const whole = raw / flopScale;
  const fraction = (raw % flopScale).toString().padStart(18, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

function signedAmountText(raw: bigint): string {
  return raw < 0n ? `-${amountText(-raw)}` : `+${amountText(raw)}`;
}

function multiplierRaw(value: string): bigint {
  return amountRaw(value.trim().replace(/x$/i, ''));
}

async function loadRecoverySigner() {
  const path = config.FLOP_DID_KEYSTORE_PATH ?? config.FLOP_KEYSTORE_PATH;
  if (!path) throw new Error('Channel recovery needs FLOP_KEYSTORE_PATH or FLOP_DID_KEYSTORE_PATH configured.');
  if (!config.FLOP_KEY_PASSWORD) throw new Error('Channel recovery needs FLOP_KEY_PASSWORD configured.');
  await cryptoWaitReady();
  const stored = JSON.parse(await readFile(resolve(path), 'utf8')) as {
    encoding?: { content?: unknown[] };
    [key: string]: unknown;
  };
  const encodedType = stored.encoding?.content?.[1];
  const type = typeof encodedType === 'string' ? encodedType : 'sr25519';
  const keyring = new Keyring({ type: type as 'ed25519' | 'sr25519' | 'ecdsa', ss58Format: 42 });
  const pair = keyring.addFromJson(stored as unknown as Parameters<typeof keyring.addFromJson>[0]);
  pair.decodePkcs8(config.FLOP_KEY_PASSWORD);
  return pair;
}

function numberFromUnknown(value: unknown): bigint | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^(?:0|[1-9]\d*)$/.test(value)) return BigInt(value);
  return undefined;
}

function findAckDeadline(value: unknown, parentKey = ''): bigint | undefined {
  if (!value || typeof value !== 'object') return undefined;
  for (const [key, child] of Object.entries(value)) {
    if (/(?:ack.*(?:deadline|expiry|expires)|(?:deadline|expiry|expires).*ack)/i.test(key)) {
      const found = numberFromUnknown(child);
      if (found !== undefined) return found;
    }
    const nested = findAckDeadline(child, `${parentKey}.${key}`);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

async function finalizedSnapshot(api: Awaited<ReturnType<typeof selectHealthyTestnetRpc>>['api']) {
  const hash = await api.rpc.chain.getFinalizedHead();
  const [at, header] = await Promise.all([api.at(hash), api.rpc.chain.getHeader(hash)]);
  return { at, block: BigInt(header.number.toString()) };
}

function channelExpiryBlock(channel: any, api: Awaited<ReturnType<typeof selectHealthyTestnetRpc>>['api']): bigint | undefined {
  const openedAt = BigInt(channel.openedAt.toString());
  if (channel.state.type === 'Open') return openedAt + BigInt(channel.sla.maxDuration.toString());
  if (channel.state.type === 'PendingAck') {
    const stateDeadline = findAckDeadline(channel.state.toJSON());
    const ackWindow = BigInt((api.consts as any).computeChannel.ackWindow.toString());
    return stateDeadline ?? openedAt + ackWindow;
  }
  return undefined;
}

const ownershipFieldNames = new Set(['agent', 'payer', 'owner', 'depositor', 'funder', 'agentkey', 'session', 'sessionkey', 'sessionpublickey', 'agentpublickey', 'did', 'agentdid']);

function addDidPublicKey(keys: Set<string>, did: string | undefined): void {
  if (!did?.startsWith('did:key:z')) return;
  try {
    const encoded = base58Decode(did.slice('did:key:z'.length));
    if (encoded.length === 34 && encoded[0] === 0xed && encoded[1] === 0x01) keys.add(u8aToHex(encoded.slice(2)).toLowerCase());
  } catch { /* Ignore malformed configured DIDs and keep SS58 matching. */ }
}

function normalizedAccountKeys(value: unknown, depth = 0): string[] {
  if (depth > 5 || value === null || value === undefined) return [];
  if (typeof value === 'string') {
    const text = value.trim();
    if (/^[1-9A-HJ-NP-Za-km-z]{32,50}$/.test(text)) {
      try { return [u8aToHex(decodeAddress(text)).toLowerCase()]; } catch { return []; }
    }
    const hex = text.replace(/^0x/i, '');
    if (!/^[0-9a-f]+$/i.test(hex)) return [];
    // MultiAddress::Id is SCALE encoded as variant byte 0 followed by AccountId32.
    const accountHex = hex.length === 66 && hex.slice(0, 2) === '00' ? hex.slice(2) : hex;
    return accountHex.length === 64 ? [`0x${accountHex.toLowerCase()}`] : [];
  }
  if (typeof value !== 'object') return [];
  const result: string[] = [];
  const codec = value as Record<string, unknown> & { toHex?: () => string; toU8a?: () => Uint8Array; toJSON?: () => unknown; toHuman?: () => unknown };
  try { if (codec.toHex) result.push(...normalizedAccountKeys(codec.toHex(), depth + 1)); } catch { /* Try the other codec views. */ }
  try { if (codec.toU8a) result.push(...normalizedAccountKeys(u8aToHex(codec.toU8a()), depth + 1)); } catch { /* Try the JSON views. */ }
  for (const key of ['Id', 'id', 'AccountId32', 'accountId32', 'asId', 'asAccountId32']) {
    try { if (key in codec) result.push(...normalizedAccountKeys(codec[key], depth + 1)); } catch { /* Ignore absent enum variants. */ }
  }
  try { if (codec.toJSON) result.push(...normalizedAccountKeys(codec.toJSON(), depth + 1)); } catch { /* Try the human view. */ }
  try { if (codec.toHuman) result.push(...normalizedAccountKeys(codec.toHuman(), depth + 1)); } catch { /* Keep collected keys. */ }
  if (!codec.toJSON && !codec.toHuman) {
    for (const [key, child] of Object.entries(codec)) {
      if (ownershipFieldNames.has(key.toLowerCase().replace(/[^a-z0-9]/g, '')) || ['id', 'accountid32'].includes(key.toLowerCase())) {
        result.push(...normalizedAccountKeys(child, depth + 1));
      }
    }
  }
  return [...new Set(result)];
}

async function associatedWalletKeys(ownerAddress: string): Promise<Set<string>> {
  const keys = new Set(normalizedAccountKeys(ownerAddress));
  addDidPublicKey(keys, config.FLOP_DID);
  const didPath = config.FLOP_DID_KEYSTORE_PATH;
  if (didPath && config.FLOP_KEY_PASSWORD) {
    try {
      const identity = await inspectAgentIdentity(resolve(didPath), config.FLOP_KEY_PASSWORD);
      addDidPublicKey(keys, identity.did);
    } catch { /* A missing or non-Ed25519 DID does not prevent account-key matching. */ }
  }
  return keys;
}

function channelBelongsToWallet(channel: any, walletKeys: ReadonlySet<string>): boolean {
  let human: Record<string, unknown> = {};
  let json: Record<string, unknown> = {};
  try { human = channel.toHuman?.() ?? {}; } catch { /* Use direct codec fields. */ }
  try { json = channel.toJSON?.() ?? {}; } catch { /* Use direct codec fields. */ }
  const fields = new Map<string, unknown>();
  for (const [key, value] of Object.entries({ ...json, ...human })) fields.set(key.toLowerCase().replace(/[^a-z0-9]/g, ''), value);
  const propertyNames: Record<string, string> = {
    agentkey: 'agentKey', sessionkey: 'sessionKey', sessionpublickey: 'sessionPublicKey',
    agentpublickey: 'agentPublicKey', agentdid: 'agentDid',
  };
  for (const name of ownershipFieldNames) {
    let value: unknown;
    try { value = channel[propertyNames[name] ?? name]; } catch { /* Runtime codec may omit this field. */ }
    value ??= fields.get(name);
    if (normalizedAccountKeys(value).some((key) => walletKeys.has(key))) return true;
  }
  return false;
}

function logChannelOwnershipMismatch(channel: any, channelId: string): void {
  let human: unknown;
  try { human = channel.toHuman(); } catch (error) { human = { toHumanError: error instanceof Error ? error.message : String(error) }; }
  console.warn(`Channel ownership mismatch for ${channelId}: ${JSON.stringify(human)}`);
}

type ExplorerChannel = { channelId: string; agent: string; status: string; openedBlock?: string; escrow?: string };

async function explorerWalletChannels(ownerAddress: string): Promise<ExplorerChannel[]> {
  const channels: ExplorerChannel[] = [];
  let offset = 0;
  for (;;) {
    const url = new URL(explorerUrl);
    url.searchParams.set('agent', ownerAddress);
    url.searchParams.set('limit', String(explorerPageSize));
    url.searchParams.set('offset', String(offset));
    let response: Response;
    try {
      response = await fetch(url, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(15_000) });
    } catch (error) {
      throw new Error(`Could not reach FLOPScan wallet channel history.${error instanceof Error ? ` ${error.message}` : ''}`);
    }
    if (!response.ok) throw new Error(`FLOPScan wallet channel history returned HTTP ${response.status}; refusing to fall back to a full chain scan.`);
    let result: unknown;
    try { result = await response.json(); } catch { throw new Error('FLOPScan wallet channel history returned invalid JSON.'); }
    if (!result || typeof result !== 'object') throw new Error('FLOPScan wallet channel history response is malformed.');
    const body = result as { data?: unknown; pagination?: { total?: unknown; hasMore?: unknown } };
    if (!Array.isArray(body.data)) throw new Error('FLOPScan wallet channel history did not contain a data list.');
    for (const entry of body.data) {
      if (!entry || typeof entry !== 'object') continue;
      const row = entry as Record<string, unknown>;
      if (typeof row.channelId !== 'string' || !/^0x[0-9a-f]{64}$/i.test(row.channelId)
        || typeof row.agent !== 'string' || typeof row.status !== 'string') continue;
      // Treat the server-side agent filter as a convenience, not as proof.
      if (row.agent === ownerAddress) channels.push({
        channelId: row.channelId, agent: row.agent, status: row.status,
        ...(typeof row.openedBlock === 'number' || typeof row.openedBlock === 'string' ? { openedBlock: String(row.openedBlock) } : {}),
        ...(typeof row.escrow === 'string' ? { escrow: row.escrow } : {}),
      });
    }
    const pageSize = body.data.length;
    const hasMore = body.pagination?.hasMore === true;
    if (!hasMore || pageSize === 0) break;
    offset += pageSize;
  }
  return channels;
}

async function locallyKnownUnsettledIds(): Promise<string[]> {
  const reports = await unsettledInferenceReports();
  return [...new Set(reports.flatMap(({ channel }) => channel && /^0x[0-9a-f]{64}$/i.test(channel) ? [channel] : []))];
}

async function ownedChannels(
  api: Awaited<ReturnType<typeof selectHealthyTestnetRpc>>['api'],
  ownerAddress: string,
): Promise<{ block: bigint; channels: RecoveryChannel[]; at: Awaited<ReturnType<typeof finalizedSnapshot>>['at'] }> {
  const { at, block } = await finalizedSnapshot(api);
  const storage = (at.query as any).computeChannel?.channels;
  if (typeof storage !== 'function') throw new Error('This Testnet runtime does not expose compute-channel lookup.');
  const localIds = await locallyKnownUnsettledIds();
  let explorerChannels: ExplorerChannel[] = [];
  let explorerFailure: unknown;
  try { explorerChannels = await explorerWalletChannels(ownerAddress); }
  catch (error) { explorerFailure = error; }
  if (explorerFailure && localIds.length === 0) throw explorerFailure;
  if (explorerFailure) console.warn(`FLOPScan is unavailable; checking ${localIds.length} locally recorded unsettled wallet channel(s) directly on chain.`);
  const indexedChannels: ExplorerChannel[] = [
    ...explorerChannels,
    ...localIds.map((channelId) => ({ channelId, agent: ownerAddress, status: 'open' })),
  ].filter((channel, index, all) => all.findIndex((candidate) => candidate.channelId.toLowerCase() === channel.channelId.toLowerCase()) === index);
  const walletKeys = await associatedWalletKeys(ownerAddress);
  const channels: RecoveryChannel[] = [];
  for (const indexed of indexedChannels) {
    if (!['open', 'pendingack', 'pending_ack', 'pending-ack'].includes(indexed.status.toLowerCase())) continue;
    const option = await storage(indexed.channelId);
    if (!option.isSome) {
      channels.push({
        id: indexed.channelId, state: 'NotFoundAtRPC', openedAt: indexed.openedBlock ?? '',
        currentBlock: block.toString(), escrow: indexed.escrow ?? '0', eligible: false,
        eligibility: 'Explorer lists this wallet channel, but it is absent at the finalized RPC head; recovery skipped.',
      });
      continue;
    }
    const channel = option.unwrap();
    // Explorer history selects the candidate IDs; finalized chain state is
    // authoritative for wallet ownership, liveness, expiry, and recovery.
    if (!channelBelongsToWallet(channel, walletKeys)) {
      logChannelOwnershipMismatch(channel, indexed.channelId);
      let chainOwner: string | undefined;
      try { chainOwner = encodeAddress(channel.agentKey.toU8a(), 42); } catch { /* Keep the ownership mismatch visible even if its key cannot be formatted. */ }
      channels.push({
        id: indexed.channelId, state: 'OwnerMismatch', owner: chainOwner, openedAt: indexed.openedBlock ?? '',
        currentBlock: block.toString(), escrow: indexed.escrow ?? '0', eligible: false,
        eligibility: 'Explorer and finalized on-chain ownership disagree; recovery skipped.',
      });
      continue;
    }
    const state = channel.state.type;
    const openedAt = BigInt(channel.openedAt.toString());
    const expiryBlock = channelExpiryBlock(channel, api);
    const supported = state === 'Open' || state === 'PendingAck';
    const eligible = supported && expiryBlock !== undefined && block > expiryBlock;
    channels.push({
      id: indexed.channelId,
      state,
      openedAt: openedAt.toString(),
      ...(expiryBlock === undefined ? {} : { expiryBlock: expiryBlock.toString() }),
      currentBlock: block.toString(),
      escrow: amountText(BigInt(channel.escrow.toString())),
      eligible,
      eligibility: !supported ? 'not an open recoverable channel'
        : expiryBlock === undefined ? 'expiry is not exposed by this runtime state; skipped safely'
        : eligible ? 'expired at finalized head' : 'not expired yet',
    });
  }
  channels.sort((a, b) => a.id.localeCompare(b.id));
  for (const channel of channels) {
    console.log(`Wallet recovery audit: channel=${channel.id} state=${channel.state} expiry=${channel.expiryBlock ?? 'unknown'} finalized=${channel.currentBlock} result=${channel.eligibility}`);
  }
  return { block, channels, at };
}

export async function scanExpiredTestnetChannels(): Promise<{ wallet: string; block: string; freeFlop: string; channels: RecoveryChannel[] }> {
  const pair = await loadRecoverySigner();
  const profile = getFlopNetworkProfile('testnet');
  if (!profile.expectedGenesisHash) throw new Error('The Testnet profile has no pinned genesis hash.');
  const rpc = await selectHealthyTestnetRpc();
  try {
    const view = await ownedChannels(rpc.api, pair.address);
    const account = await (view.at.query as any).system.account(pair.address);
    return { wallet: pair.address, block: view.block.toString(), freeFlop: amountText(BigInt(account.data.free.toString())), channels: view.channels };
  } finally {
    await rpc.disconnect();
  }
}

export async function recoverExpiredTestnetChannels(
  requestedIds: string[],
  approvedMultiplier?: bigint,
): Promise<RecoveryRunResult> {
  const pair = await loadRecoverySigner();
  const rpc = await selectHealthyTestnetRpc();
  const maxMultiplier = multiplierRaw(config.FLOP_RECOVERY_MAX_FEE_MULTIPLIER);
  const minimumFreeRaw = amountRaw(config.FLOP_RECOVERY_MIN_FREE_FLOP);
  const channels: RecoveryChannelResult[] = [];
  const walletKeys = await associatedWalletKeys(pair.address);
  try {
    const latest = await finalizedSnapshot(rpc.api);
    const initialAccount = await (latest.at.query as any).system.account(pair.address);
    let knownFreeRaw = BigInt(initialAccount.data.free.toString());
    for (let index = 0; index < requestedIds.length; index += 1) {
      const requestedId = requestedIds[index]!;
      try {
      const option = await (latest.at.query as any).computeChannel.channels(requestedId);
      if (!option.isSome) {
        channels.push({
          id: requestedId, state: 'ClosedOrMissing', openedAt: '', currentBlock: latest.block.toString(),
          escrow: '0', eligible: false, eligibility: 'not found for the configured wallet at finalized state', status: 'already_closed',
          updatedFreeFlop: amountText(knownFreeRaw),
        });
        continue;
      }
      const raw = option.unwrap();
      const openedAt = BigInt(raw.openedAt.toString());
      const expiryBlock = channelExpiryBlock(raw, rpc.api);
      const isOwned = channelBelongsToWallet(raw, walletKeys);
      if (!isOwned) logChannelOwnershipMismatch(raw, requestedId);
      const current: RecoveryChannel = {
        id: requestedId,
        state: raw.state.type,
        openedAt: openedAt.toString(),
        ...(expiryBlock === undefined ? {} : { expiryBlock: expiryBlock.toString() }),
        currentBlock: latest.block.toString(),
        escrow: amountText(BigInt(raw.escrow.toString())),
        eligible: isOwned && (raw.state.type === 'Open' || raw.state.type === 'PendingAck')
          && expiryBlock !== undefined && latest.block > expiryBlock,
        eligibility: !isOwned ? 'channel belongs to a different agent key'
          : expiryBlock === undefined ? 'expiry is not exposed by this runtime state; skipped safely'
            : latest.block > expiryBlock ? 'expired at finalized head' : 'not expired yet',
      };
      if (!isOwned) {
        channels.push({ ...current, status: 'already_closed', updatedFreeFlop: amountText(knownFreeRaw) });
        continue;
      }
      if (!current.eligible) {
        channels.push({ ...current, status: current.expiryBlock ? 'not_expired' : current.state === 'Open' || current.state === 'PendingAck' ? 'unknown_expiry' : 'already_closed', updatedFreeFlop: amountText(knownFreeRaw) });
        continue;
      }

      const { at, block } = await finalizedSnapshot(rpc.api);
      const freshOption = await (at.query as any).computeChannel.channels(current.id) as any;
      if (!freshOption.isSome) {
        channels.push({ ...current, currentBlock: block.toString(), eligible: false, status: 'already_closed', updatedFreeFlop: amountText(knownFreeRaw), detail: 'Channel is no longer present at finalized state.' });
        continue;
      }
      const fresh = freshOption.unwrap();
      const state = fresh.state.type;
      const expiry = channelExpiryBlock(fresh, rpc.api);
      if (!channelBelongsToWallet(fresh, walletKeys)
        || (state !== 'Open' && state !== 'PendingAck') || expiry === undefined || block <= expiry) {
        if (!channelBelongsToWallet(fresh, walletKeys)) logChannelOwnershipMismatch(fresh, current.id);
        channels.push({
          ...current, state, currentBlock: block.toString(),
          ...(expiry === undefined ? { expiryBlock: undefined } : { expiryBlock: expiry.toString() }),
          eligible: false, status: expiry === undefined ? 'unknown_expiry' : state === 'Open' || state === 'PendingAck' ? 'not_expired' : 'already_closed',
          updatedFreeFlop: amountText(knownFreeRaw),
          detail: 'Fresh finalized state no longer meets ownership, open-state, and strictly-past-expiry gates.',
        });
        continue;
      }

      const method = state === 'PendingAck' ? 'expireForceOpen' : 'timeout';
      const tx = (rpc.api.tx as any).computeChannel;
      if (!tx?.timeout || !tx?.expireForceOpen) throw new Error('This Testnet runtime does not expose compute-channel timeout recovery calls.');
      const call = method === 'expireForceOpen'
        ? tx.expireForceOpen(hexToU8a(current.id))
        : tx.timeout(hexToU8a(current.id));
      const query = at.query as any;
      const [multiplierCodec, account, feeQuote] = await Promise.all([
        query.transactionPayment.nextFeeMultiplier(),
        query.system.account(pair.address),
        call.paymentInfo(pair.address),
      ]);
      const liveMultiplier = BigInt(multiplierCodec.toString());
      const freeRaw = BigInt(account.data.free.toString());
      const estimatedFeeRaw = BigInt(feeQuote.partialFee.toString());
      const authorizedMultiplier = approvedMultiplier;
      if (liveMultiplier > maxMultiplier && (authorizedMultiplier === undefined || liveMultiplier > authorizedMultiplier)) {
        const result = {
          wallet: pair.address, block: block.toString(),
          maxFeeMultiplier: config.FLOP_RECOVERY_MAX_FEE_MULTIPLIER,
          minimumFreeFlop: config.FLOP_RECOVERY_MIN_FREE_FLOP,
          channels: [
            ...channels,
            { ...current, state, currentBlock: block.toString(), expiryBlock: expiry.toString(), eligible: true,
              eligibility: 'expired at finalized head', status: 'awaiting_fee_approval' as const, recoveryMethod: method as 'timeout' | 'expireForceOpen',
              estimatedFee: amountText(estimatedFeeRaw), updatedFreeFlop: amountText(freeRaw),
              detail: 'Awaiting explicit high-fee approval; no recovery extrinsic signed.' },
          ],
          feeApproval: {
            channelId: current.id,
            multiplier: formatFeeMultiplier(liveMultiplier),
            multiplierRaw: liveMultiplier.toString(),
            estimatedFee: amountText(estimatedFeeRaw),
            remainingChannelIds: requestedIds.slice(index),
          },
        };
        console.warn(`Recovery fee approval required: channel=${current.id} multiplier=${formatFeeMultiplier(liveMultiplier)} estimatedFee=${amountText(estimatedFeeRaw)} FLOP`);
        return result;
      }
      if (freeRaw - estimatedFeeRaw < minimumFreeRaw) {
        channels.push({ ...current, state, currentBlock: block.toString(), expiryBlock: expiry.toString(), eligible: true,
          eligibility: 'expired at finalized head', status: 'insufficient_buffer', recoveryMethod: method,
          estimatedFee: amountText(estimatedFeeRaw), updatedFreeFlop: amountText(freeRaw),
          detail: `Would leave less than the ${config.FLOP_RECOVERY_MIN_FREE_FLOP} FLOP free-balance reserve.` });
        continue;
      }

      try {
        const submissionReserveRaw = minimumFreeRaw > 3n * flopScale ? minimumFreeRaw : 3n * flopScale;
        const guardedApi = guardWalletSubmissionApi(rpc.api, pair.address, ['timeout', 'expireForceOpen'], submissionReserveRaw);
        const submitter = new computeChannel.FlopChainSubmitter(guardedApi as typeof rpc.api, pair, true);
        const chain = new computeChannel.ComputeChannelChainClient(submitter);
        const recovered = method === 'timeout'
          ? await chain.timeout(hexToU8a(current.id))
          : await chain.expireForceOpen(hexToU8a(current.id));
        const after = await finalizedSnapshot(rpc.api);
        const updatedAccount = await (after.at.query as any).system.account(pair.address);
        const updatedFree = BigInt(updatedAccount.data.free.toString());
        knownFreeRaw = updatedFree;
        channels.push({ ...current, state, currentBlock: block.toString(), expiryBlock: expiry.toString(), eligible: true,
          eligibility: 'expired at finalized head', status: 'recovered', recoveryMethod: method,
          transactionHash: recovered.txHash, estimatedFee: amountText(estimatedFeeRaw), updatedFreeFlop: amountText(updatedFree),
          detail: `Refund reported: ${amountText(recovered.refunded)} FLOP; finalized free-balance change ${signedAmountText(updatedFree - freeRaw)} FLOP.` });
        console.log(`Recovery ${method}: channel=${current.id} expiry=${expiry} current=${block} tx=${recovered.txHash} status=recovered free=${amountText(updatedFree)} FLOP`);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        if (/transaction outcome unconfirmed/i.test(detail)) {
          const transactionHash = detail.match(/(?:tx(?: hash)?|transaction(?: hash)?)\s*[:= ]\s*(0x[0-9a-f]{64})/i)?.[1]
            ?? detail.match(/0x[0-9a-f]{64}/i)?.[0];
          const deadline = Date.now() + 30_000;
          let reconciledBlock = block;
          let confirmedRecovered = false;
          for (let attempt = 0; attempt < 5 && Date.now() < deadline; attempt += 1) {
            if (attempt > 0) {
              const delayMs = Math.min(6_000, Math.max(0, deadline - Date.now()));
              if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
            }
            if (Date.now() >= deadline) break;
            try {
              const snapshot = await finalizedSnapshot(rpc.api);
              reconciledBlock = snapshot.block;
              const [channelOption, accountNow] = await Promise.all([
                (snapshot.at.query as any).computeChannel.channels(current.id),
                (snapshot.at.query as any).system.account(pair.address),
              ]);
              const updatedFree = BigInt(accountNow.data.free.toString());
              knownFreeRaw = updatedFree;
              if (!channelOption.isSome || updatedFree > freeRaw + flopScale / 10n) {
                const recoveryEvidence = !channelOption.isSome
                  ? 'because the channel is no longer present'
                  : `after free balance increased by ${signedAmountText(updatedFree - freeRaw)}`;
                channels.push({
                  ...current, state, currentBlock: reconciledBlock.toString(), expiryBlock: expiry.toString(), eligible: true,
                  eligibility: 'expired at finalized head', status: 'recovered', recoveryMethod: method,
                  ...(transactionHash ? { transactionHash } : {}), estimatedFee: amountText(estimatedFeeRaw),
                  updatedFreeFlop: amountText(updatedFree),
                  detail: `The SDK waiter timed out with an unconfirmed transaction outcome, but finalized chain state confirms recovery ${recoveryEvidence}.`,
                });
                console.log(`Recovery ${method} reconciled after an unconfirmed SDK outcome: channel=${current.id} tx=${transactionHash ?? 'unknown'} finalized=${reconciledBlock} free=${amountText(updatedFree)} FLOP`);
                confirmedRecovered = true;
                break;
              }
            } catch (reconcileError) {
              const reconcileDetail = reconcileError instanceof Error ? reconcileError.message : String(reconcileError);
              console.warn(`Recovery reconciliation attempt ${attempt + 1}/5 failed for channel=${current.id}: ${reconcileDetail}`);
            }
          }
          if (confirmedRecovered) continue;
          channels.push({ ...current, state, currentBlock: reconciledBlock.toString(), expiryBlock: expiry.toString(), eligible: true,
            eligibility: 'expired at finalized head', status: 'failed', recoveryMethod: method,
            ...(transactionHash ? { transactionHash } : {}), estimatedFee: amountText(estimatedFeeRaw),
            updatedFreeFlop: amountText(knownFreeRaw), detail });
          console.error(`Recovery outcome remains unconfirmed after finalized-state reconciliation: channel=${current.id} tx=${transactionHash ?? 'unknown'} detail=${detail}`);
          continue;
        }
        const after = await finalizedSnapshot(rpc.api);
        const accountNow = await (after.at.query as any).system.account(pair.address);
        knownFreeRaw = BigInt(accountNow.data.free.toString());
        channels.push({ ...current, state, currentBlock: block.toString(), expiryBlock: expiry.toString(), eligible: true,
          eligibility: 'expired at finalized head', status: 'failed', recoveryMethod: method,
          estimatedFee: amountText(estimatedFeeRaw), updatedFreeFlop: amountText(knownFreeRaw), detail });
        console.error(`Recovery failed: channel=${current.id} expiry=${expiry} current=${block} multiplier=${formatFeeMultiplier(liveMultiplier)} estimatedFee=${amountText(estimatedFeeRaw)} FLOP detail=${detail}`);
      }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        channels.push({
          id: requestedId, state: 'Unknown', openedAt: '', currentBlock: 'unknown', escrow: '0', eligible: false,
          eligibility: 'channel could not be checked at finalized state', status: 'failed',
          updatedFreeFlop: amountText(knownFreeRaw), detail,
        });
        console.error(`Recovery audit failed for channel=${requestedId}; preserving other channel results: ${detail}`);
      }
    }
    let finalBlock = latest.block;
    try {
      finalBlock = (await finalizedSnapshot(rpc.api)).block;
    } catch (error) {
      if (channels.length === 0) throw error;
      console.error(`Could not read a final RPC snapshot; returning ${channels.length} per-channel recovery result(s): ${error instanceof Error ? error.message : String(error)}`);
    }
    return {
      wallet: pair.address, block: finalBlock.toString(), maxFeeMultiplier: config.FLOP_RECOVERY_MAX_FEE_MULTIPLIER,
      minimumFreeFlop: config.FLOP_RECOVERY_MIN_FREE_FLOP, channels,
    };
  } finally {
    await rpc.disconnect();
  }
}
