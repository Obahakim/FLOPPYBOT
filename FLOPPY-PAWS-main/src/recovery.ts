import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { computeChannel, getFlopNetworkProfile } from '@flop-labs/sdk';
import { Keyring } from '@polkadot/keyring';
import { hexToU8a, u8aToHex } from '@polkadot/util';
import { cryptoWaitReady, decodeAddress } from '@polkadot/util-crypto';
import { config } from './config.js';
import { formatFeeMultiplier, selectHealthyTestnetRpc } from './rpc-pool.js';

const flopScale = 10n ** 18n;
const channelPageSize = 250;

export type RecoveryChannel = {
  id: string;
  state: string;
  openedAt: string;
  expiryBlock?: string;
  currentBlock: string;
  escrow: string;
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

function multiplierRaw(value: string): bigint {
  return amountRaw(value);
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

async function ownedChannels(
  api: Awaited<ReturnType<typeof selectHealthyTestnetRpc>>['api'],
  ownerAddress: string,
): Promise<{ block: bigint; channels: RecoveryChannel[]; at: Awaited<ReturnType<typeof finalizedSnapshot>>['at'] }> {
  const { at, block } = await finalizedSnapshot(api);
  const storage = (at.query as any).computeChannel?.channels;
  if (!storage?.entriesPaged) throw new Error('This Testnet runtime does not expose paged compute-channel storage.');
  const ownerKey = u8aToHex(decodeAddress(ownerAddress)).toLowerCase();
  const channels: RecoveryChannel[] = [];
  let scanned = 0;
  let startKey: string | undefined;
  let lastKey = '';
  for (;;) {
    const page = await storage.entriesPaged({ args: [], pageSize: channelPageSize, ...(startKey ? { startKey } : {}) }) as Array<[any, any]>;
    if (page.length === 0) break;
    for (const [key, option] of page) {
      const keyHex = key.toHex();
      if (keyHex <= lastKey || !option.isSome) continue;
      const channel = option.unwrap();
      if (channel.agentKey.toHex().toLowerCase() !== ownerKey) continue;
      const state = channel.state.type;
      const openedAt = BigInt(channel.openedAt.toString());
      const expiryBlock = channelExpiryBlock(channel, api);
      const supported = state === 'Open' || state === 'PendingAck';
      const eligible = supported && expiryBlock !== undefined && block > expiryBlock;
      channels.push({
        id: key.args[0]!.toHex(),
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
    const finalKey = page[page.length - 1]?.[0];
    scanned += page.length;
    if (scanned % 5_000 < channelPageSize || page.length < channelPageSize) {
      console.log(`Recovery scan: read ${scanned} channel records; matched ${channels.length} for ${ownerAddress}.`);
    }
    if (!finalKey || page.length < channelPageSize) break;
    lastKey = finalKey.toHex();
    startKey = finalKey.toHex();
  }
  channels.sort((a, b) => a.id.localeCompare(b.id));
  for (const channel of channels) {
    console.log(`Recovery scan: channel=${channel.id} state=${channel.state} expiry=${channel.expiryBlock ?? 'unknown'} finalized=${channel.currentBlock} result=${channel.eligibility}`);
  }
  return { block, channels, at };
}

export async function scanExpiredTestnetChannels(): Promise<{ wallet: string; block: string; channels: RecoveryChannel[] }> {
  const pair = await loadRecoverySigner();
  const profile = getFlopNetworkProfile('testnet');
  if (!profile.expectedGenesisHash) throw new Error('The Testnet profile has no pinned genesis hash.');
  const rpc = await selectHealthyTestnetRpc();
  try {
    const view = await ownedChannels(rpc.api, pair.address);
    return { wallet: pair.address, block: view.block.toString(), channels: view.channels };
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
  try {
    const latest = await finalizedSnapshot(rpc.api);
    const initialAccount = await (latest.at.query as any).system.account(pair.address);
    let knownFreeRaw = BigInt(initialAccount.data.free.toString());
    for (let index = 0; index < requestedIds.length; index += 1) {
      const requestedId = requestedIds[index]!;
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
      const ownerKey = u8aToHex(decodeAddress(pair.address)).toLowerCase();
      const openedAt = BigInt(raw.openedAt.toString());
      const expiryBlock = channelExpiryBlock(raw, rpc.api);
      const isOwned = raw.agentKey.toHex().toLowerCase() === ownerKey;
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
      if (fresh.agentKey.toHex().toLowerCase() !== u8aToHex(decodeAddress(pair.address)).toLowerCase()
        || (state !== 'Open' && state !== 'PendingAck') || expiry === undefined || block <= expiry) {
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
        const submitter = new computeChannel.FlopChainSubmitter(rpc.api, pair, true);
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
          detail: method === 'timeout' ? `Refund reported: ${amountText(recovered.refunded)} FLOP.` : `Refund reported: ${amountText(recovered.refunded)} FLOP.` });
        console.log(`Recovery ${method}: channel=${current.id} expiry=${expiry} current=${block} tx=${recovered.txHash} status=recovered free=${amountText(updatedFree)} FLOP`);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const after = await finalizedSnapshot(rpc.api);
        const accountNow = await (after.at.query as any).system.account(pair.address);
        knownFreeRaw = BigInt(accountNow.data.free.toString());
        channels.push({ ...current, state, currentBlock: block.toString(), expiryBlock: expiry.toString(), eligible: true,
          eligibility: 'expired at finalized head', status: 'failed', recoveryMethod: method,
          estimatedFee: amountText(estimatedFeeRaw), updatedFreeFlop: amountText(knownFreeRaw), detail });
        console.error(`Recovery failed: channel=${current.id} expiry=${expiry} current=${block} multiplier=${formatFeeMultiplier(liveMultiplier)} estimatedFee=${amountText(estimatedFeeRaw)} FLOP detail=${detail}`);
      }
    }
    const after = await finalizedSnapshot(rpc.api);
    return {
      wallet: pair.address, block: after.block.toString(), maxFeeMultiplier: config.FLOP_RECOVERY_MAX_FEE_MULTIPLIER,
      minimumFreeFlop: config.FLOP_RECOVERY_MIN_FREE_FLOP, channels,
    };
  } finally {
    await rpc.disconnect();
  }
}
