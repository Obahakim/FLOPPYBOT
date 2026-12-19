import { Bot, InlineKeyboard, type Context } from 'grammy';
import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { config } from './config.js';
import { discoverTestnetBrokerModels, runTestnetBrokerInference } from './broker.js';
import { inspectAgentIdentity } from './did.js';
import { accountBalance, hasKeystore, networkStatus, quoteDirectMinerOpenFee, refreshManualMinerTerms, refreshReliableMinerTerms, requestFaucet, runDirectMinerInference, selectFlopMeshTestnetMiner, selectReliableTestnetMiner, selectTestnetMiner, walletAddress, type FeeQuotedTestnetMiner, type GatewayNetwork } from './flop.js';
import { inferenceStats, recordInferenceFinished, recordInferenceSettled, recordInferenceStarted, recordInferenceStuck, unsettledInferenceReports } from './usage.js';
import { getTodaySchedule, localDateKey, randomPrompt, saveTodaySchedule, type AutoInferenceDay } from './auto-infer-scheduler.js';
import { FeeMultiplierSpikeError, FEE_SPIKE_APPROVAL_RAW, formatFeeMultiplier, MAX_FEE_MULTIPLIER_RAW, selectHealthyTestnetRpc, selectOfficialTestnetWssEndpoint, selectTestnetRpcEndpoint } from './rpc-pool.js';
import { recoverExpiredTestnetChannels, scanExpiredTestnetChannels, type RecoveryRunResult } from './recovery.js';
import { awardWorkerPoints, awardWorkerPointsOnce, INFERENCE_ROLE, RECOVERY_ROLE, workerScoreSummary } from './roles.js';

const bot = new Bot(config.TELEGRAM_BOT_TOKEN);
const execFileAsync = promisify(execFile);
let paused = false;
let busy = false;
let pendingRecoveryApproval: { id: string; chatId: number; channelIds: string[]; approvedMultiplierRaw?: string } | undefined;
let dependencyUpdateRunning = false;

function startDelayedSettlementReconciliation(activityId: string, channelId: string, wallet: string, model: string): void {
  const startedAt = Date.now();
  let lastCheckedBlock: bigint | undefined;
  const poll = async (): Promise<void> => {
    if (Date.now() - startedAt >= 15 * 60_000) {
      await recordInferenceStuck(activityId, channelId);
      await awardWorkerPointsOnce(wallet, 'stuck_channel', INFERENCE_ROLE, `No finalized settlement was observed within 15 minutes; channel ${channelId} remains unresolved.`, `${activityId}:stuck`);
      return;
    }
    let rpc: Awaited<ReturnType<typeof selectHealthyTestnetRpc>> | undefined;
    try {
      rpc = await selectHealthyTestnetRpc();
      const api = rpc.api;
      const finalizedHash = await api.rpc.chain.getFinalizedHead();
      const finalizedBlock = BigInt((await api.rpc.chain.getHeader(finalizedHash)).number.toString());
      const firstBlock = lastCheckedBlock === undefined
        ? (finalizedBlock > 30n ? finalizedBlock - 30n : 0n)
        : finalizedBlock - lastCheckedBlock > 30n
          ? finalizedBlock - 30n
        : lastCheckedBlock + 1n;
      for (let number = firstBlock; number <= finalizedBlock; number += 1n) {
        const hash = number === finalizedBlock ? finalizedHash : await api.rpc.chain.getBlockHash(number);
        const events = await (api.query.system as any).events.at(hash);
        for (const record of events) {
          const event = record.event;
          const section = String(event.section ?? '').toLowerCase();
          const method = String(event.method ?? '').toLowerCase();
          if (!section.includes('computechannel') || !/(?:settled|settlementfinalized)/.test(method)) continue;
          const data = Array.from(event.data as Iterable<any>).map((value: any) => {
            try { return String(value.toHex()).toLowerCase(); } catch { return String(value.toString()).toLowerCase(); }
          });
          if (!data.includes(channelId.toLowerCase())) continue;
          let settleTx: string | undefined;
          try {
            const phase = record.phase as any;
            if (phase.isApplyExtrinsic) {
              const block = await api.rpc.chain.getBlock(hash);
              settleTx = block.block.extrinsics[phase.asApplyExtrinsic.toNumber()]?.hash.toHex();
            }
          } catch { /* Event evidence is enough even when the transaction hash read fails. */ }
          const updated = await recordInferenceSettled(activityId, channelId, settleTx);
          await awardWorkerPointsOnce(wallet, 'settled_inference', INFERENCE_ROLE, `Delayed finalized settlement for ${model}; channel ${channelId}${settleTx ? `; tx ${settleTx}` : ''}.`, `${activityId}:settled`);
          if (updated) console.info(`Delayed settlement confirmed: wallet=${wallet} channel=${channelId}${settleTx ? ` tx=${settleTx}` : ''}`);
          return;
        }
      }
      lastCheckedBlock = finalizedBlock;
    } catch (error) {
      console.warn(`Delayed settlement check failed for channel=${channelId}; will retry: ${message(error)}`);
    } finally {
      await rpc?.disconnect().catch(() => undefined);
    }
    if (Date.now() - startedAt < 15 * 60_000) {
      const timer = setTimeout(() => { void poll(); }, 30_000);
      timer.unref();
    }
  };
  const timer = setTimeout(() => { void poll(); }, 30_000);
  timer.unref();
}
let dependenciesRequireRestart = false;
let pendingDependencyUpdate: { id: string; chatId: number } | undefined;
let pendingBotRestart: { id: string; chatId: number } | undefined;
let faucetBusy = false;
let pendingFaucetId: string | undefined;
let pendingFaucetNetwork: GatewayNetwork | undefined;
type FaucetRetryMode = 'unknown' | 'refused';
type PendingFaucetRetry = {
  id: string;
  address: string;
  nonce: string;
  chatId: number;
  network: GatewayNetwork;
  attempts: number;
  mode: FaucetRetryMode;
  delaySeconds: number;
  keepTrying: boolean;
  awaitingApproval: boolean;
  stopRequested?: boolean;
  requestInProgress?: boolean;
  autoResume?: { jobIndex: number; prompt: string };
  timer?: NodeJS.Timeout;
};
let pendingFaucetRetry: PendingFaucetRetry | undefined;
let inferenceNetwork: GatewayNetwork = 'testnet';
let inferenceRoute: 'free' | 'paid' = config.FLOP_INFERENCE_ROUTE;
let pendingDirectRequest: { id: string; prompt: string; miner: FeeQuotedTestnetMiner } | undefined;
type PendingFeeOverride =
  | { id: string; kind: 'direct'; chatId: number; request: NonNullable<typeof pendingDirectRequest>; endpoint: string; multiplierRaw: string }
  | { id: string; kind: 'faucet'; chatId: number; address: string; nonce: string; network: GatewayNetwork; endpoint: string; multiplierRaw: string; retry?: PendingFaucetRetry; autoResume?: { jobIndex: number; prompt: string } }
  | { id: string; kind: 'auto'; chatId: number; jobIndex: number; prompt: string; endpoint: string; multiplierRaw: string };
type NewFeeOverride =
  | { id?: string; kind: 'direct'; chatId: number; request: NonNullable<typeof pendingDirectRequest>; endpoint: string; multiplierRaw: string }
  | { id?: string; kind: 'faucet'; chatId: number; address: string; nonce: string; network: GatewayNetwork; endpoint: string; multiplierRaw: string; retry?: PendingFaucetRetry; autoResume?: { jobIndex: number; prompt: string } }
  | { id?: string; kind: 'auto'; chatId: number; jobIndex: number; prompt: string; endpoint: string; multiplierRaw: string };
let pendingFeeOverride: PendingFeeOverride | undefined;
let setupComplete = false;
let autoInferenceTimer: NodeJS.Timeout | undefined;
let autoInferenceRunning = false;
let autoInferenceEnabled = config.FLOP_AUTO_INFER_ENABLED;
let autoInferenceFeeSpikeApproved = false;
const paidFeeReserveRaw = 3_000_000_000_000_000_000n;
const autoInferenceFeeReserveRaw = paidFeeReserveRaw;
const configuredAutoInferenceMaxRaw = flopToRaw(config.FLOP_AUTO_INFER_MAX_FLOP);
const manualOfferIncreaseTolerancePercent = BigInt(config.FLOP_MANUAL_OFFER_INCREASE_TOLERANCE_PERCENT);
const autoMinerFailureCooldownMs = 7 * 60_000;
const autoMinerFailureCooldownUntil = new Map<string, number>();
const autoInferenceFeeCeilingRaw = flopToRaw(config.FLOP_AUTO_INFER_MAX_FEE_MULTIPLIER.trim().replace(/x$/i, ''));
const paidFeeSafetyMarginPercent = 25n;
const paidFeeSafetyMarginDivisor = 100n;

bot.use(async (ctx, next) => {
  if (ctx.from?.id !== config.TELEGRAM_OWNER_ID || ctx.chat?.type !== 'private') return;
  if (dependencyUpdateRunning) {
    if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: 'The approved CLI/SDK update is still running.' });
    else await ctx.reply('The approved CLI/SDK update is still running. Please wait for its result before using the bot.');
    return;
  }
  if (dependenciesRequireRestart && !/^deps:restart:(now|later):/.test(ctx.callbackQuery?.data ?? '')) {
    if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: 'Restart FLOPPY to load the updated CLI/SDK.' });
    else await ctx.reply('The CLI/SDK update is installed, but this bot process must restart before you continue. Use the Restart now button or restart manually with `npm run dev`.');
    return;
  }
  if (!setupComplete) {
    const isStart = ctx.message?.text?.split(/\s+/, 1)[0]?.replace(/@\w+$/, '') === '/start';
    const selectionCallback = ctx.callbackQuery?.data && /^(network:set:(testnet|devnet)|route:set:(free|paid))$/.test(ctx.callbackQuery.data);
    if (!isStart && !selectionCallback) {
      if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: 'Please start the bot first: send /start and choose a network and route.' });
      else await ctx.reply('Please start the bot first by sending /start, then choose a network and inference route.');
      return;
    }
  }
  await next();
});

bot.command('start', async (ctx) => {
  clearAutoInferenceTimer();
  setupComplete = false;
  await ctx.reply(`Choose the network for wallet, faucet, balance, and status commands. Inference is available on Testnet.`, {
    reply_markup: new InlineKeyboard()
      .text('Use Testnet', 'network:set:testnet')
      .text('Use Devnet', 'network:set:devnet'),
  });
});

bot.command('help', async (ctx) => {
  await ctx.reply([
    '/workers — show role status, score ledger, and unsettled channel reports',
    `FLOPPY · active network: ${inferenceNetwork}`,
    '/status — check the selected network',
    '/wallet — show the configured wallet address (never its keys)',
    '/faucet — request funds on the selected network; after 10 confirmed queue-full refusals, approve background retries',
    '/faucet stop — stop an approved background faucet retry loop',
    '/balance — show the balance on the selected network',
    '/stats — show inference request counts',
    '/recover — scan Testnet for expired compute channels; confirm recovery before signing',
    '/pause — disable inference actions',
    '/resume — enable inference actions',
    '/infer <prompt> — request inference through the selected route',
    '/infer --max-flop <amount> <prompt> — override the default escrow maximum for one paid request (up to 100 FLOP)',
    '/models — discover models from the Testnet broker catalog',
    `Daily automatic paid Testnet inference: ${config.FLOP_AUTO_INFER_ENABLED ? 'enabled when the paid route is selected' : 'disabled'}.`,
    '/network [testnet|devnet] — select the network for wallet and status commands',
    '/route [free|paid] — select free broker trial or paid offer-based inference',
    'Only the configured Telegram owner can use this bot.',
  ].join('\n'));
});

bot.command('network', async (ctx) => {
  const requested = ctx.match.trim().toLowerCase();
  if (!requested) {
    return ctx.reply(`Active network: ${inferenceNetwork}. Choose a network:`, {
      reply_markup: new InlineKeyboard()
        .text('Testnet', 'network:set:testnet')
        .text('Devnet', 'network:set:devnet'),
    });
  }
  if (requested !== 'testnet' && requested !== 'devnet') {
    return ctx.reply('Usage: /network testnet or /network devnet');
  }
  inferenceNetwork = requested;
  await ctx.reply(`Wallet and status network set to ${inferenceNetwork}; inference route remains ${inferenceRoute} on Testnet.`);
  void armAutoInference();
});

bot.callbackQuery(/^network:set:(testnet|devnet)$/, async (ctx) => {
  const wasConfigured = setupComplete;
  inferenceNetwork = ctx.match[1] as GatewayNetwork;
  await ctx.answerCallbackQuery({ text: `Network set to ${inferenceNetwork}.` });
  await ctx.editMessageText(`Wallet and status network set to ${inferenceNetwork}.${wasConfigured ? ` Inference route remains ${inferenceRoute} on Testnet.` : ''}`);
  if (!wasConfigured) {
    const chatId = ctx.chat?.id ?? ctx.from?.id;
    if (chatId) await askInferenceRoute(chatId);
  } else {
    void armAutoInference();
  }
});

function askInferenceRoute(chatId: number): Promise<unknown> {
  return bot.api.sendMessage(chatId, 'Choose a Testnet inference route:', {
    reply_markup: new InlineKeyboard()
      .text('Free trial (unscored)', 'route:set:free')
      .text('Paid (signed offer)', 'route:set:paid'),
  });
}

async function offerCliSdkUpdate(error: unknown): Promise<boolean> {
  const reason = runtimeCompatibilityReason(error);
  if (!reason) return false;
  if (dependencyUpdateRunning) {
    await bot.api.sendMessage(config.TELEGRAM_OWNER_ID, 'The approved CLI/SDK update is already running. I will report when it finishes.');
    return true;
  }
  if (pendingDependencyUpdate) {
    await bot.api.sendMessage(config.TELEGRAM_OWNER_ID, 'A CLI/SDK update is already awaiting your approval.');
    return true;
  }

  const id = randomUUID();
  pendingDependencyUpdate = { id, chatId: config.TELEGRAM_OWNER_ID };
  await bot.api.sendMessage(
    config.TELEGRAM_OWNER_ID,
    `This error may indicate that the installed FLOP CLI or SDK is incompatible with the Testnet runtime:\n${reason}\n\nMay I run this update in the project terminal? It updates package.json, package-lock.json, and the installed packages. The failed request will not be retried automatically.`,
    {
      reply_markup: new InlineKeyboard()
        .text('Approve CLI/SDK update', `deps:update:approve:${id}`)
        .text('Cancel', `deps:update:cancel:${id}`),
    },
  );
  return true;
}

function runtimeCompatibilityReason(error: unknown): string | undefined {
  const detail = message(error);
  const compatibilitySignals = [
    /\b(?:unsupported|incompatible)\s+(?:FLOP\s+)?(?:CLI|SDK|runtime)\b/i,
    /\b(?:runtime|metadata|spec(?:ification)? version).{0,100}\b(?:incompat(?:ible|ibility)?|mismatch|unsupported|outdated|too old)\b/i,
    /\b(?:extrinsic|runtime call)\b.{0,120}\b(?:not available on chain|not found|does not exist|not supported by runtime)\b/i,
    /\b(?:compute-channel calls|signed-offer call) are unavailable for fee quoting\b/i,
    /cannot read properties of undefined \(reading ['"](?:computeChannel|openChannelWithOffer|openChannelWithProfiledOffer)['"]\)/i,
    /\b(?:api\.tx\.)?computeChannel\.openChannelWith(?:Profiled)?Offer\b.{0,80}\bnot a function\b/i,
    /\b(?:unknown|unrecognized) command\b.{0,100}\b(?:session|offers|run)\b/i,
    /\b(?:unknown|unrecognized) option\b.{0,100}\b--(?:via|miner|model|max-flop|indexer)\b/i,
    /\b@flop-labs\/(?:cli|sdk)\b.{0,100}\b(?:incompat|version|outdated|unsupported)\b/i,
  ];
  return compatibilitySignals.some((pattern) => pattern.test(detail)) ? detail.slice(0, 700) : undefined;
}

async function runApprovedCliSdkUpdate(): Promise<void> {
  const npmArgs = ['install', '@flop-labs/cli@latest', '@flop-labs/sdk@latest'];
  const npmCli = process.env.npm_execpath;
  const command = npmCli
    ? process.execPath
    : process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const args = npmCli ? [npmCli, ...npmArgs] : npmArgs;
  const result = await execFileAsync(command, args, {
    cwd: process.cwd(),
    env: process.env,
    windowsHide: true,
    timeout: 10 * 60 * 1000,
    maxBuffer: 2 * 1024 * 1024,
    ...(!npmCli && process.platform === 'win32' ? { shell: true } : {}),
  });
  const output = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n');
  if (output) console.log(output);
}

bot.callbackQuery(/^deps:update:(approve|cancel):(.+)$/, async (ctx) => {
  const [action, id] = ctx.match.slice(1);
  const pending = pendingDependencyUpdate;
  if (!pending || pending.id !== id || pending.chatId !== ctx.chat?.id) {
    return ctx.answerCallbackQuery({ text: 'This CLI/SDK update request is no longer active.' });
  }
  pendingDependencyUpdate = undefined;
  if (action === 'cancel') {
    await ctx.answerCallbackQuery({ text: 'CLI/SDK update cancelled.' });
    await ctx.editMessageReplyMarkup();
    return ctx.reply('No dependencies were updated. The failed request was not retried.');
  }

  dependencyUpdateRunning = true;
  await ctx.answerCallbackQuery({ text: 'Running the approved update in the project terminal.' });
  await ctx.editMessageReplyMarkup();
  await ctx.reply('Running `npm install @flop-labs/cli@latest @flop-labs/sdk@latest` in the project directory. This may take several minutes.');
  try {
    await runApprovedCliSdkUpdate();
    dependenciesRequireRestart = true;
    const id = randomUUID();
    pendingBotRestart = { id, chatId: pending.chatId };
    await ctx.reply('CLI/SDK update succeeded. Restart now to load the new packages, or restart manually later. The failed request was not retried.', {
      reply_markup: new InlineKeyboard()
        .text('Restart now', `deps:restart:now:${id}`)
        .text('Later', `deps:restart:later:${id}`),
    });
  } catch (error) {
    await ctx.reply(`CLI/SDK update failed: ${message(error)}. Check the project terminal, resolve the npm error, and rerun the update command manually if needed.`);
  } finally {
    dependencyUpdateRunning = false;
  }
});

bot.callbackQuery(/^deps:restart:(now|later):(.+)$/, async (ctx) => {
  const [action, id] = ctx.match.slice(1);
  const pending = pendingBotRestart;
  if (!pending || pending.id !== id || pending.chatId !== ctx.chat?.id) {
    return ctx.answerCallbackQuery({ text: 'This restart request is no longer active.' });
  }
  pendingBotRestart = undefined;
  await ctx.answerCallbackQuery({ text: action === 'now' ? 'Restarting FLOPPY.' : 'Restart postponed.' });
  await ctx.editMessageReplyMarkup();
  if (action === 'later') {
    return ctx.reply('No restart was started. Run `npm run dev` in the project directory when you are ready; then retry your request.');
  }
  await ctx.reply('Starting `npm run dev` now. I’ll message you when the updated bot is back online.');
  setTimeout(() => { void restartBotViaNpm(pending.chatId); }, 100);
});

async function restartBotViaNpm(chatId: number): Promise<void> {
  const token = randomUUID();
  const readyFile = join(tmpdir(), `floppy-bot-restart-${token}.ready`);
  const npmArgs = ['run', 'dev'];
  const npmCli = process.env.npm_execpath;
  const command = npmCli
    ? process.execPath
    : process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const args = npmCli ? [npmCli, ...npmArgs] : npmArgs;
  let child: ReturnType<typeof spawn> | undefined;

  try {
    await bot.stop();
    child = spawn(command, args, {
      cwd: process.cwd(),
      env: {
        ...process.env,
        FLOPPY_RESTART_READY_FILE: readyFile,
        FLOPPY_RESTART_TOKEN: token,
      },
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      ...(!npmCli && process.platform === 'win32' ? { shell: true } : {}),
    });
    await new Promise<void>((resolveSpawn, rejectSpawn) => {
      child!.once('spawn', resolveSpawn);
      child!.once('error', rejectSpawn);
    });
    await waitForRestartReady(child, readyFile, token);
    await unlink(readyFile);
    child.unref();
    process.exit(0);
  } catch (error) {
    child?.kill();
    await unlink(readyFile).catch((cleanupError: NodeJS.ErrnoException) => {
      if (cleanupError.code !== 'ENOENT') console.error(`Could not remove bot restart marker: ${cleanupError.message}`);
    });
    console.error(`Could not restart FLOPPY with npm run dev: ${message(error)}`);
    try {
      await bot.api.sendMessage(chatId, `Automatic restart did not complete: ${message(error)}. I’m restoring the current bot process; you can also restart manually with \`npm run dev\`.`);
    } catch (notifyError) {
      console.error(`Could not report bot restart failure: ${message(notifyError)}`);
    }
    await bot.start({ onStart: () => console.log('FLOPPY Telegram bot resumed after an unsuccessful restart.') });
  }
}

async function waitForRestartReady(child: ReturnType<typeof spawn>, readyFile: string, token: string): Promise<void> {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    try {
      if ((await readFile(readyFile, 'utf8')) === token) return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`The replacement bot exited before becoming ready (code ${String(child.exitCode)}, signal ${String(child.signalCode)}).`);
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
  }
  throw new Error('The replacement bot did not report ready within 90 seconds.');
}

function clearAutoInferenceTimer(): void {
  if (autoInferenceTimer) clearTimeout(autoInferenceTimer);
  autoInferenceTimer = undefined;
}

function autoInferenceEligible(): boolean {
  return autoInferenceEnabled && setupComplete && !paused && !dependencyUpdateRunning && !dependenciesRequireRestart
    && inferenceRoute === 'paid';
}

async function armAutoInference(announce = false): Promise<void> {
  clearAutoInferenceTimer();
  if (!autoInferenceEligible() || autoInferenceRunning || pendingFeeOverride) return;

  let schedule: AutoInferenceDay;
  try {
    schedule = await getTodaySchedule();
  } catch (error) {
    await notifyAutoInference(`Automatic inference stopped: ${message(error)}`);
    return;
  }
  if (schedule.jobs.some((job) => job.status === 'running')) {
    for (const job of schedule.jobs) if (job.status === 'running') job.status = 'skipped';
    await saveTodaySchedule(schedule);
    await notifyAutoInference('A scheduled session was interrupted by a bot restart and may have reached the chain. That prompt will not be resubmitted. The next prompt will wait for the open-channel limit and chain state checks.');
    return;
  }
  if (schedule.stopped && ['daily_cap', 'session_cap', 'schedule_migration', 'spend_limit_migration'].includes(schedule.stoppedReason ?? '')) {
    schedule.stopped = false;
    delete schedule.stoppedReason;
    if (!schedule.jobs.some((job) => job.status === 'pending' || job.status === 'running')) {
      schedule.jobs.push({ at: new Date(Date.now() + 1000).toISOString(), status: 'pending' });
    }
    await saveTodaySchedule(schedule);
  }
  if (schedule.stopped) {
    if (schedule.stoppedReason === 'schedule_migration') {
      schedule.stopped = false;
      delete schedule.stoppedReason;
      await saveTodaySchedule(schedule);
    } else {
      return;
    }
  }

  const now = Date.now();
  const nextJobIndex = schedule.jobs.findIndex((job) => job.status === 'pending');
  if (nextJobIndex < 0) {
    schedule.jobs.push({ at: new Date(Date.now() + 1000).toISOString(), status: 'pending' });
    await saveTodaySchedule(schedule);
    autoInferenceTimer = setTimeout(() => { void runScheduledAutoInference(schedule.jobs.length - 1); }, 1000);
    autoInferenceTimer.unref();
    return;
  }

  if (announce) {
    let effectiveCapFlop = config.FLOP_AUTO_INFER_MAX_FLOP;
    let capDescription = '';
    try {
      const address = await walletAddress();
      const balance = await accountBalance(address, 'testnet');
      const freeRaw = BigInt(balance.free);
      const spendableRaw = freeRaw - autoInferenceFeeReserveRaw;
      const effectiveCapRaw = spendableRaw < configuredAutoInferenceMaxRaw ? spendableRaw : configuredAutoInferenceMaxRaw;
      effectiveCapFlop = rawToFlop(effectiveCapRaw > 0n ? effectiveCapRaw : 0n);
    } catch (error) {
      effectiveCapFlop = `up to ${config.FLOP_AUTO_INFER_MAX_FLOP}`;
      capDescription = '; the balance-adjusted cap will be checked when a session starts';
      console.warn(`Could not calculate the live automatic inference cap for the status message: ${message(error)}`);
    }
    await notifyAutoInference(`Continuous automatic Testnet inference is enabled around the clock with no daily run cap. Current per-session cap: ${effectiveCapFlop} FLOP${capDescription}, adjusted to preserve at least 3 FLOP as a fee reserve.`);
  }

  const delay = Date.parse(schedule.jobs[nextJobIndex]!.at) - Date.now();
  autoInferenceTimer = setTimeout(() => { void runScheduledAutoInference(nextJobIndex); }, Math.max(1000, delay));
  autoInferenceTimer.unref();
}

async function runScheduledAutoInference(jobIndex: number, promptOverride?: string, feeOverrideRaw?: bigint): Promise<void> {
  autoInferenceTimer = undefined;
  if (!autoInferenceEligible() || autoInferenceRunning || busy || faucetBusy || pendingDirectRequest || pendingFaucetId || pendingFaucetRetry) {
    if (autoInferenceEligible()) {
      try {
        const schedule = await getTodaySchedule();
        const job = schedule.jobs[jobIndex];
        if (job?.status === 'pending') {
          job.status = 'skipped';
          await saveTodaySchedule(schedule);
          await notifyAutoInference('A scheduled inference was skipped because FLOPPY was busy with another request. Later scheduled runs remain queued.');
        }
      } catch (error) {
        await notifyAutoInference(`Automatic inference stopped: ${message(error)}`);
      }
      await armAutoInference();
    }
    return;
  }

  let schedule: AutoInferenceDay;
  try {
    schedule = await getTodaySchedule();
  } catch (error) {
    await notifyAutoInference(`Automatic inference stopped: ${message(error)}`);
    return;
  }
  const job = schedule.jobs[jobIndex];
  if (schedule.stopped || schedule.date !== localDateKey() || job?.status !== 'pending') {
    await armAutoInference();
    return;
  }
  if (Date.parse(job.at) > Date.now()) {
    await armAutoInference();
    return;
  }

  const prompt = promptOverride ?? randomPrompt();
  busy = true;
  let miner: FeeQuotedTestnetMiner;
  let escrowRaw: bigint;
  let address: string;
  let balance: Awaited<ReturnType<typeof accountBalance>>;
  let effectiveCapFlop: string;
  let approvedFeeOverrideRaw: bigint | undefined;
  try {
    const feeSnapshot = await selectTestnetRpcEndpoint();
    if (feeSnapshot.feeMultiplierRaw > MAX_FEE_MULTIPLIER_RAW) {
      schedule.stopped = true;
      schedule.stoppedReason = 'configuration';
      job.status = 'pending';
      busy = false;
      await saveTodaySchedule(schedule);
      await notifyAutoInference(`Automatic inference stopped: fees reached ${formatFeeMultiplier(feeSnapshot.feeMultiplierRaw)}, above the 101x safety ceiling. Review the network conditions before resuming.`);
      return;
    }
    if (feeSnapshot.feeMultiplierRaw <= autoInferenceFeeCeilingRaw) autoInferenceFeeSpikeApproved = false;
    approvedFeeOverrideRaw = feeOverrideRaw
      ?? (autoInferenceFeeSpikeApproved ? MAX_FEE_MULTIPLIER_RAW : undefined);
    if (feeSnapshot.feeMultiplierRaw > autoInferenceFeeCeilingRaw && approvedFeeOverrideRaw === undefined) {
      if (config.TELEGRAM_OWNER_ID) await askFeeMultiplierOverride(config.TELEGRAM_OWNER_ID, {
        kind: 'auto', chatId: config.TELEGRAM_OWNER_ID, jobIndex, prompt,
        endpoint: feeSnapshot.endpoint, multiplierRaw: feeSnapshot.feeMultiplierRaw.toString(),
      });
      else {
        job.at = new Date(Date.now() + 5 * 60_000).toISOString();
        await saveTodaySchedule(schedule);
      }
      busy = false;
      if (!pendingFeeOverride) await armAutoInference();
      return;
    }
    const onChain = await scanExpiredTestnetChannels();
    address = await walletAddress();
    if (address !== onChain.wallet) throw new Error(`Inference signer ${address} does not match recovery signer ${onChain.wallet}.`);
    balance = await accountBalance(address, 'testnet');
    const currentFreeRaw = BigInt(balance.free);
    const spendableRaw = currentFreeRaw - autoInferenceFeeReserveRaw;
    if (spendableRaw <= 0n) {
      schedule.stopped = true;
      schedule.stoppedReason = 'low_balance';
      job.status = 'pending';
      busy = false;
      await saveTodaySchedule(schedule);
      await notifyAutoInference(`Automatic inference paused: wallet free balance is ${rawToFlop(currentFreeRaw)} FLOP, at the 3 FLOP fee reserve. Add funds, then use /resume to continue.`);
      return;
    }
    const effectiveCapRaw = spendableRaw < configuredAutoInferenceMaxRaw ? spendableRaw : configuredAutoInferenceMaxRaw;
    effectiveCapFlop = rawToFlop(effectiveCapRaw);
    const openChannels = onChain.channels.filter(({ state }) => state === 'Open' || state === 'PendingAck');
    if (openChannels.length >= config.FLOP_MAX_OPEN_CHANNELS) {
      job.at = new Date(Date.now() + 5 * 60_000).toISOString();
      busy = false;
      await saveTodaySchedule(schedule);
      await notifyAutoInference(`Automatic inference is waiting at the ${config.FLOP_MAX_OPEN_CHANNELS} open-channel limit (${openChannels.length} currently open). It will check again in 5 minutes.`);
      await armAutoInference();
      return;
    }
    miner = await selectReliableTestnetMiner(effectiveCapFlop, prompt, activeAutoMinerFailureCooldowns());
    escrowRaw = flopToRaw(miner.maxFlop);
    const estimatedFeeRaw = BigInt(miner.estimatedOpenFeeRaw);
    const sessionSpendRaw = escrowRaw + estimatedFeeRaw;
    if (sessionSpendRaw > effectiveCapRaw) {
      job.at = new Date(Date.now() + 5 * 60_000).toISOString();
      busy = false;
      await saveTodaySchedule(schedule);
      await notifyAutoInference(`Automatic inference is waiting because the selected escrow and estimated network fee exceed the current ${effectiveCapFlop} FLOP cap. It will check again in 5 minutes.`);
      await armAutoInference();
      return;
    }
  } catch (error) {
    if (isGenesisMismatch(error)) {
      schedule.stopped = true;
      schedule.stoppedReason = 'configuration';
      job.status = 'pending';
      busy = false;
      await saveTodaySchedule(schedule);
      await notifyAutoInference(`Automatic inference stopped because the RPC genesis does not match the configured Testnet. No transaction was submitted. ${message(error)}`);
      return;
    }
    job.at = new Date(Date.now() + 5 * 60_000).toISOString();
    busy = false;
    await saveTodaySchedule(schedule);
    console.warn(`Automatic inference preflight failed; retrying in 5 minutes: ${message(error)}`);
    await armAutoInference();
    return;
  }

  // Reconfirm the miner's recent success evidence and current signed-offer
  // terms immediately before any wallet transaction (including a faucet top-up).
  try {
    balance = await accountBalance(address, 'testnet');
    const refreshedFreeRaw = BigInt(balance.free);
    const refreshedSpendableRaw = refreshedFreeRaw - autoInferenceFeeReserveRaw;
    if (refreshedSpendableRaw <= 0n) {
      schedule.stopped = true;
      schedule.stoppedReason = 'low_balance';
      job.status = 'pending';
      busy = false;
      await saveTodaySchedule(schedule);
      await notifyAutoInference(`Automatic inference paused: wallet free balance is ${rawToFlop(refreshedFreeRaw)} FLOP, at the 3 FLOP fee reserve. Add funds, then use /resume to continue.`);
      return;
    }
    const refreshedCapRaw = refreshedSpendableRaw < configuredAutoInferenceMaxRaw ? refreshedSpendableRaw : configuredAutoInferenceMaxRaw;
    effectiveCapFlop = rawToFlop(refreshedCapRaw);
    const refreshed = await refreshAutoMinerWithFailover(miner, prompt, effectiveCapFlop);
    miner = refreshed.miner;
    const refreshedFeeRaw = refreshed.feeRaw;
    miner = { ...miner, estimatedOpenFeeRaw: refreshedFeeRaw.toString() };
    escrowRaw = flopToRaw(miner.maxFlop);
    const refreshedSpendRaw = escrowRaw + refreshedFeeRaw;
    if (refreshedSpendRaw > refreshedCapRaw) {
      job.at = new Date(Date.now() + 5 * 60_000).toISOString();
      busy = false;
      await saveTodaySchedule(schedule);
      await notifyAutoInference(`Automatic inference is waiting because the refreshed offer and fee quote exceed the current ${effectiveCapFlop} FLOP cap. It will check again in five minutes.`);
      await armAutoInference();
      return;
    }
    balance = await accountBalance(address, 'testnet');
    const latestFreeRaw = BigInt(balance.free);
    if (latestFreeRaw - autoInferenceFeeReserveRaw <= 0n) {
      schedule.stopped = true;
      schedule.stoppedReason = 'low_balance';
      job.status = 'pending';
      busy = false;
      await saveTodaySchedule(schedule);
      await notifyAutoInference(`Automatic inference paused: wallet free balance is ${rawToFlop(latestFreeRaw)} FLOP, at the 3 FLOP fee reserve. Add funds, then use /resume to continue.`);
      return;
    }
    const liveChannels = await scanExpiredTestnetChannels();
    if (liveChannels.wallet !== address) throw new Error(`Inference signer ${address} does not match recovery signer ${liveChannels.wallet}.`);
    const activeCount = liveChannels.channels.filter(({ state }) => state === 'Open' || state === 'PendingAck').length;
    if (activeCount >= config.FLOP_MAX_OPEN_CHANNELS) {
      job.at = new Date(Date.now() + 5 * 60_000).toISOString();
      busy = false;
      await saveTodaySchedule(schedule);
      await notifyAutoInference(`Automatic inference is waiting at the ${config.FLOP_MAX_OPEN_CHANNELS} open-channel limit (${activeCount} currently open). It will check again in five minutes.`);
      await armAutoInference();
      return;
    }
  } catch (error) {
    if (isGenesisMismatch(error)) {
      schedule.stopped = true;
      schedule.stoppedReason = 'configuration';
      job.status = 'pending';
      busy = false;
      await saveTodaySchedule(schedule);
      await notifyAutoInference(`Automatic inference stopped because the RPC genesis does not match the configured Testnet. No transaction was submitted. ${message(error)}`);
      return;
    }
    job.at = new Date(Date.now() + 5 * 60_000).toISOString();
    busy = false;
    await saveTodaySchedule(schedule);
    await notifyAutoInference(`Automatic miner and offer recheck failed before submission; no inference or faucet transaction was sent. Retrying in five minutes: ${message(error)}`);
    await armAutoInference();
    return;
  }

  const freeRaw = BigInt(balance.free);
  const feeEstimateRaw = BigInt(miner.estimatedOpenFeeRaw);
  const requiredRaw = requiredPaidBalance(escrowRaw, feeEstimateRaw);
  if (freeRaw < requiredRaw) {
    busy = false;
    const claimNonce = Date.now().toString();
    faucetBusy = true;
    try {
      await notifyAutoInference(`Wallet balance is low (${rawToFlop(freeRaw)} FLOP). Requesting a Testnet faucet grant before continuing inference.`);
      const result = await requestFaucet(address, 'testnet', claimNonce);
      if (result.finalized !== true) {
        schedule.stopped = true;
        schedule.stoppedReason = 'unresolved';
        job.status = 'skipped';
        await saveTodaySchedule(schedule);
        await queueFaucetReconciliation(config.TELEGRAM_OWNER_ID, address, claimNonce, 'testnet', 'Faucet response was not finalized.', 'unknown', 300, { jobIndex, prompt });
        return;
      }
      await notifyAutoInference(`Automatic faucet claim completed. ${faucetResultMessage(result)} Continuing the queued inference shortly.`);
      const retrySchedule = await getTodaySchedule();
      const retryJob = retrySchedule.jobs[jobIndex];
      if (retryJob?.status === 'pending') retryJob.at = new Date(Date.now() + 1000).toISOString();
      await saveTodaySchedule(retrySchedule);
      autoInferenceTimer = setTimeout(() => { void runScheduledAutoInference(jobIndex, promptOverride); }, 1000);
      autoInferenceTimer.unref();
      faucetBusy = false;
    } catch (error) {
      const output = errorOutput(error);
      const cliError = extractCliError(output);
      const processError = error && typeof error === 'object'
        ? error as Error & { code?: unknown; signal?: unknown }
        : undefined;
      const unknown = cliError?.code === 'FAUCET_OUTCOME_UNKNOWN' || processError?.code === null || typeof processError?.signal === 'string';
      if (unknown || isTransientFaucetFailure(error, cliError, output)) {
        schedule.stopped = true;
        schedule.stoppedReason = 'unresolved';
        job.status = 'skipped';
        await saveTodaySchedule(schedule);
        await queueFaucetReconciliation(
          config.TELEGRAM_OWNER_ID, address, claimNonce, 'testnet', message(error), unknown ? 'unknown' : 'refused',
          unknown ? 300 : nextFaucetRetryDelay(0, cliError, output), { jobIndex, prompt },
        );
      } else {
        faucetBusy = false;
        schedule.stopped = true;
        schedule.stoppedReason = 'low_balance';
        job.status = 'skipped';
        await saveTodaySchedule(schedule);
        await notifyAutoInference(`${isHardFaucetStop(cliError, output) ? 'Automatic faucet claim stopped on a terminal faucet limit or eligibility/spend requirement' : 'Automatic faucet claim stopped on a non-retryable local error'}; inference is paused. ${message(error)}`);
      }
    }
    return;
  }

  // Persist this session before starting so a crash cannot cause an ambiguous
  // paid request to be submitted twice after restart.
  schedule.spentRaw = (BigInt(schedule.spentRaw) + escrowRaw + feeEstimateRaw).toString();
  job.status = 'running';
  try {
    await saveTodaySchedule(schedule);
  } catch (error) {
    await notifyAutoInference(`Automatic inference stopped because its anti-duplicate schedule could not be saved: ${message(error)}`);
    busy = false;
    return;
  }
  autoInferenceRunning = true;
  let activityId: string | undefined;
  let outcome: 'settled' | 'pending' | 'failed' = 'failed';
  let failure: string | undefined;
  let channel: string | undefined;
  let settleTx: string | undefined;
  let preservePendingJob = false;
  try {
    activityId = await recordInferenceStarted('paid-offer-auto', miner.model);
    console.info(`Scheduled paid Testnet inference starting: miner=${miner.miner} model=${miner.model} escrow=${miner.maxFlop} FLOP.`);
    const result = await runDirectMinerInference(prompt, miner, undefined, approvedFeeOverrideRaw);
    channel = result.channel;
    settleTx = result.settle_tx;
    outcome = settleTx ? 'settled' : 'pending';
    if (outcome === 'settled') await awardWorkerPoints(address, 'settled_inference', INFERENCE_ROLE, `Automated inference settled for ${miner.model}; channel ${channel ?? 'unknown'}.`);
    if (outcome === 'pending') {
      job.status = 'skipped';
    }
    if (outcome === 'settled') {
      console.info(`Scheduled paid Testnet inference settled: miner=${result.miner ?? miner.miner} channel=${channel ?? 'unknown'} tx=${settleTx}.`);
      await notifyAutoInference(`Automatic inference settled. Miner: ${result.miner ?? miner.miner}${channel ? `\nChannel: ${channel}` : ''}${settleTx ? `\nSettlement: ${settleTx}` : ''}`);
    } else {
      await notifyAutoInference(`Automatic inference has an unresolved settlement; this prompt will not be resubmitted. Later prompts will continue after checking the open-channel limit.${channel ? `\nChannel: ${channel}` : ''}`);
    }
  } catch (error) {
    failure = message(error);
    if (isGenesisMismatch(error) || isAutoFeeReserveViolation(error)) {
      schedule.stopped = true;
      schedule.stoppedReason = isAutoFeeReserveViolation(error) ? 'low_balance' : 'configuration';
      job.status = 'pending';
      preservePendingJob = true;
      await saveTodaySchedule(schedule);
      await notifyAutoInference(isAutoFeeReserveViolation(error)
        ? `Automatic inference paused because the latest wallet balance would violate the 3 FLOP fee reserve. No channel was opened. ${failure}`
        : `Automatic inference stopped because the RPC genesis does not match the configured Testnet. No transaction was submitted. ${failure}`);
      return;
    }
    await awardWorkerPoints(address, /duplicate|already exists/i.test(failure) ? 'duplicate_channel' : 'failed_error', INFERENCE_ROLE, failure);
    if (error instanceof FeeMultiplierSpikeError) {
      schedule.spentRaw = (BigInt(schedule.spentRaw) - escrowRaw - feeEstimateRaw).toString();
      job.status = 'pending';
      preservePendingJob = true;
      if (error.multiplierRaw > MAX_FEE_MULTIPLIER_RAW) {
        schedule.stopped = true;
        schedule.stoppedReason = 'configuration';
        job.status = 'pending';
        preservePendingJob = true;
        await saveTodaySchedule(schedule);
        await notifyAutoInference(`Automatic inference stopped: fees reached ${formatFeeMultiplier(error.multiplierRaw)}, above the 101x safety ceiling. Review the network conditions before resuming.`);
        return;
      }
      await saveTodaySchedule(schedule);
      if (config.TELEGRAM_OWNER_ID) {
        await askFeeMultiplierOverride(config.TELEGRAM_OWNER_ID, {
          kind: 'auto', chatId: config.TELEGRAM_OWNER_ID, jobIndex, prompt,
          endpoint: error.endpoint, multiplierRaw: error.multiplierRaw.toString(),
        });
      }
      return;
    }
    const isSessionTimeout = Boolean(error && typeof error === 'object'
      && Reflect.get(error, 'code') === 'DIRECT_INFERENCE_TIMEOUT');
    const channelMatch = failure.match(/\bchannel\b\s*:?\s*(0x[0-9a-f]{64})/i);
    if (isSessionTimeout) {
      if (channelMatch) {
        channel = channelMatch[1];
        outcome = 'pending';
      }
      job.status = 'skipped';
      preservePendingJob = false;
      await notifyAutoInference(`Automatic inference reached its session timeout; this prompt will not be resubmitted. Activity recorded as ${outcome}${channel ? ` for channel ${channel}` : ' because no channel ID was reported'}. The SDK may still be completing channel cleanup. Check open channels and recovery state before retrying. ${failure}`);
    } else {
      if (/\bchannel\b\s*:?\s*0x[0-9a-f]{16,}/i.test(failure) || /outcome (?:is )?unknown|unconfirmed|inspect finalized channel/i.test(failure)) {
        outcome = 'pending';
        preservePendingJob = false;
        job.status = 'skipped';
      }
      const updateRequested = outcome !== 'pending' && await offerCliSdkUpdate(error);
      if (updateRequested) {
        schedule.stopped = true;
        schedule.stoppedReason = 'dependency_update_required';
      } else {
        if (outcome === 'pending') {
          await notifyAutoInference(`Automatic inference may have an unresolved on-chain outcome; this prompt will not be retried to avoid a duplicate. The next prompt will proceed only if the live open-channel limit allows it.\n${failure}`);
        } else {
          preservePendingJob = true;
          job.status = 'pending';
          job.at = new Date(Date.now() + 5 * 60_000).toISOString();
          console.warn(`Scheduled wallet inference failed; retrying in 5 minutes: ${failure}`);
        }
      }
    }
  } finally {
    if (activityId) {
      try {
        await recordInferenceFinished(activityId, { status: outcome, channel, settleTx, error: failure });
        if (outcome === 'pending' && channel) startDelayedSettlementReconciliation(activityId, channel, address, miner.model);
      } catch (error) {
        console.error('Could not persist automatic inference stats:', message(error));
      }
    }
    if (!preservePendingJob && job.status !== 'skipped') job.status = 'finished';
    if (!preservePendingJob) {
      const nextPending = schedule.jobs.find((candidate) => candidate.status === 'pending');
      if (nextPending) nextPending.at = new Date(Date.now() + 1000).toISOString();
    }
    try {
      await saveTodaySchedule(schedule);
    } catch (error) {
      schedule.stopped = true;
      console.error('Could not persist automatic inference schedule:', message(error));
    }
    busy = false;
    autoInferenceRunning = false;
  }
  await armAutoInference();
}

async function notifyAutoInference(text: string): Promise<void> {
  const correlationId = randomUUID().slice(0, 8);
  const messageSnippet = text.replace(/\s+/g, ' ').slice(0, 240);
  try {
    await bot.api.sendMessage(config.TELEGRAM_OWNER_ID, text.slice(0, 3900));
  } catch (error) {
    console.error(`[auto-infer:${correlationId}] Telegram delivery failed; message="${messageSnippet}"`, error);
  }
}

function flopToRaw(value: string): bigint {
  const [whole, fraction = ''] = value.split('.');
  if (fraction.length > 18 || !/^\d+$/.test(whole ?? '') || !/^\d*$/.test(fraction)) {
    throw new Error('Configured direct escrow is not a valid FLOP amount.');
  }
  return BigInt(whole!) * 10n ** 18n + BigInt((fraction + '0'.repeat(18)).slice(0, 18) || '0');
}

function rawToFlop(raw: bigint): string {
  const scale = 10n ** 18n;
  const whole = raw / scale;
  const fraction = (raw % scale).toString().padStart(18, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

async function paidInferenceBalance(miner: FeeQuotedTestnetMiner): Promise<{ freeRaw: bigint; requiredRaw: bigint }> {
  const address = await walletAddress();
  const balance = await accountBalance(address, 'testnet');
  return {
    freeRaw: BigInt(balance.free),
    requiredRaw: requiredPaidBalance(flopToRaw(miner.maxFlop), BigInt(miner.estimatedOpenFeeRaw)),
  };
}

function requiredPaidBalance(escrowRaw: bigint, feeEstimateRaw: bigint): bigint {
  const marginRaw = (feeEstimateRaw * paidFeeSafetyMarginPercent + paidFeeSafetyMarginDivisor - 1n)
    / paidFeeSafetyMarginDivisor;
  return escrowRaw + feeEstimateRaw + marginRaw + paidFeeReserveRaw;
}

function insufficientPaidBalanceMessage(
  freeRaw: bigint,
  requiredRaw: bigint,
  miner: FeeQuotedTestnetMiner,
  feeEstimateRaw: bigint,
): string {
  const minimumRaw = flopToRaw(miner.offerMinimumFlop);
  const minimumPlusBufferRaw = minimumRaw + 1_000_000_000_000_000_000n;
  return `Insufficient free Testnet balance: ${rawToFlop(freeRaw)} FLOP available. The offer minimum is ${miner.offerMinimumFlop} FLOP; minimum + 1 FLOP flexibility buffer is ${rawToFlop(minimumPlusBufferRaw)} FLOP${miner.spikeWindow ? ` before the spike-window escrow adjustment` : ''}, with final session escrow ${miner.maxFlop} FLOP. Estimated network fee: ${rawToFlop(feeEstimateRaw)} FLOP, plus a 25% fee margin and a separate 3 FLOP reserve (at least ${rawToFlop(requiredRaw)} FLOP total required). Short by ${rawToFlop(requiredRaw - freeRaw)} FLOP. No paid request was submitted. Fund the wallet, then check /balance before retrying.`;
}

function paidSpendDescription(miner: FeeQuotedTestnetMiner): string {
  const feeEstimateRaw = BigInt(miner.estimatedOpenFeeRaw);
  const requiredRaw = requiredPaidBalance(flopToRaw(miner.maxFlop), feeEstimateRaw);
  const minimumPlusBufferRaw = flopToRaw(miner.offerMinimumFlop) + 1_000_000_000_000_000_000n;
  const spikeAdjustmentRaw = flopToRaw(miner.maxFlop) - minimumPlusBufferRaw;
  const escrowCapLabel = miner.explicitEscrowCap ? 'explicit --max-flop cap' : 'configured escrow cap';
  const computePlan = miner.computePlanDeferredForSessionAuth
    ? `Compute plan: ${miner.model}, up to ${miner.plannedMaxTokens} completion tokens; the miner requires a session challenge for /v1/models, so catalog pricing could not be checked before approval.`
    : `Compute plan: ${miner.model}, ${miner.plannedPromptCharacters} prompt characters, at most ${miner.plannedMaxTokens} completion tokens, ${miner.plannedGn} planned G_n, covering ${rawToFlop(BigInt(miner.plannedWorkRaw))} FLOP at the finalized model price.`;
  return `Offer minimum: ${miner.offerMinimumFlop} FLOP; minimum + 1 FLOP flexibility buffer: ${rawToFlop(minimumPlusBufferRaw)} FLOP; final escrow: ${miner.maxFlop} FLOP${spikeAdjustmentRaw > 0n ? ` (includes ${rawToFlop(spikeAdjustmentRaw)} FLOP spike-window adjustment)` : ''}, within the ${miner.escrowCapFlop} FLOP ${escrowCapLabel}. ${computePlan} Live network-fee estimate: ${rawToFlop(feeEstimateRaw)} FLOP; required balance includes a 25% fee margin and a separate 3 FLOP reserve (${rawToFlop(requiredRaw)} FLOP free total).`;
}

function activeAutoMinerFailureCooldowns(): Set<string> {
  const now = Date.now();
  for (const [miner, until] of autoMinerFailureCooldownUntil) {
    if (until <= now) autoMinerFailureCooldownUntil.delete(miner);
  }
  return new Set(autoMinerFailureCooldownUntil.keys());
}

function coolDownAutoMiner(miner: string): void {
  autoMinerFailureCooldownUntil.set(miner, Date.now() + autoMinerFailureCooldownMs);
}

function isAutoMinerEligibilityDrift(error: unknown): boolean {
  return /3-of-5|recent settlement|last 24 hours|verified recent transaction history|capacity check rejected|capacity.{0,30}(?:rejected|no longer|unavailable)|capacity-matched|readiness|overdue|open session.{0,80}(?:beyond|expired)|no longer published|no FLOPMesh miner/i.test(message(error));
}

function isGenesisMismatch(error: unknown): boolean {
  return /genesis mismatch|GENESIS_MISMATCH|does not match.*genesis/i.test(message(error));
}

function isAutoFeeReserveViolation(error: unknown): boolean {
  return /Latest free balance .*cannot cover estimated fee, .*3000000000000000000 raw FLOP reserve/i.test(message(error));
}

async function refreshAutoMinerWithFailover(
  miner: FeeQuotedTestnetMiner,
  prompt: string,
  effectiveCapFlop: string,
): Promise<{ miner: FeeQuotedTestnetMiner; feeRaw: bigint }> {
  try {
    return { miner, feeRaw: await refreshReliableMinerTerms(miner, prompt, effectiveCapFlop) };
  } catch (error) {
    if (!isAutoMinerEligibilityDrift(error)) throw error;
    coolDownAutoMiner(miner.miner);
    const replacement = await selectReliableTestnetMiner(effectiveCapFlop, prompt, activeAutoMinerFailureCooldowns());
    try {
      const feeRaw = await refreshReliableMinerTerms(replacement, prompt, effectiveCapFlop);
      return { miner: replacement, feeRaw };
    } catch (replacementError) {
      if (isAutoMinerEligibilityDrift(replacementError)) coolDownAutoMiner(replacement.miner);
      throw replacementError;
    }
  }
}

function isManualOfferDrift(error: unknown): boolean {
  return /no current signed offer|signed offer minimum changed|offer.{0,40}(?:changed|expired|no longer valid|does not fit)|escrow terms changed|selected escrow no longer matches|no longer published in the FLOPMesh feed/i.test(message(error));
}

async function askManualSpendReconfirmation(
  ctx: Context,
  prompt: string,
  miner: FeeQuotedTestnetMiner,
  reason: string,
): Promise<void> {
  const id = randomUUID();
  pendingDirectRequest = { id, prompt, miner };
  busy = false;
  try {
    await ctx.reply(`${reason}\nUpdated quote for ${miner.miner} (${miner.model}) at ${miner.endpoint}. ${paidSpendDescription(miner)} Confirm updated spend?`, {
      reply_markup: new InlineKeyboard().text('Confirm updated spend', `direct:confirm:${id}`).text('Cancel', `direct:cancel:${id}`),
    });
  } catch (error) {
    if (pendingDirectRequest?.id === id) pendingDirectRequest = undefined;
    throw error;
  }
}

bot.command('models', async (ctx) => {
  if (!config.FLOP_TESTNET_BROKER_KEY) {
    return ctx.reply('No Testnet broker key is configured. Run `npm run setup` and select the free route first.');
  }
  try {
    const models = await discoverTestnetBrokerModels(config.FLOP_TESTNET_BROKER_KEY);
    await ctx.reply(`Available free Testnet broker models:\n${models.map((model) => `• ${model}`).join('\n')}\n\nSelected model: ${config.FLOP_TESTNET_MODEL ?? 'not configured'}. Free trial calls are unscored.`);
  } catch (error) {
    await ctx.reply(`Could not discover Testnet broker models: ${message(error)}`);
  }
});

bot.command('route', async (ctx) => {
  const requested = ctx.match.trim().toLowerCase();
  if (!requested) {
    return ctx.reply(`Inference route: ${inferenceRoute}. Choose a route:`, {
      reply_markup: new InlineKeyboard()
        .text('Free trial (unscored)', 'route:set:free')
        .text('Paid (signed offer)', 'route:set:paid'),
    });
  }
  if (requested === 'gateway') inferenceRoute = 'free';
  else if (requested === 'miner') inferenceRoute = 'paid';
  else if (requested === 'free' || requested === 'paid') inferenceRoute = requested;
  else return ctx.reply('Usage: /route free or /route paid');
  await ctx.reply(`Testnet inference route set to ${inferenceRoute === 'free' ? 'free trial (unscored)' : 'paid, signed-offer inference'}.`);
  void armAutoInference();
});

bot.callbackQuery(/^route:set:(free|paid)$/, async (ctx) => {
  inferenceRoute = ctx.match[1] as 'free' | 'paid';
  setupComplete = true;
  await ctx.answerCallbackQuery({ text: `Testnet route set to ${inferenceRoute}.` });
  await ctx.editMessageText(`Testnet inference route set to ${inferenceRoute === 'free' ? 'free, unscored broker trial' : 'paid, signed-offer routing'}. Wallet and status commands use ${inferenceNetwork}.`);
  void armAutoInference(true);
});

bot.command('pause', async (ctx) => {
  paused = true;
  clearAutoInferenceTimer();
  await ctx.reply('Automatic inference paused. No new scheduled run will start. A run already in progress will finish; manual /infer is available after it releases the transaction lock.');
});

bot.command('resume', async (ctx) => {
  paused = false;
  autoInferenceEnabled = true;
  let autoStatus = '';
  if (autoInferenceEnabled && setupComplete && inferenceRoute === 'paid') {
    try {
      const schedule = await getTodaySchedule();
      if (schedule.stoppedReason === 'low_balance'
        || schedule.stoppedReason === 'balance_check_failed'
        || schedule.stoppedReason === 'unresolved'
        || schedule.stoppedReason === 'dependency_update_required') {
        schedule.stopped = false;
        delete schedule.stoppedReason;
        await saveTodaySchedule(schedule);
        autoStatus = ' Continuous automatic inference is re-armed; each new prompt checks the live open-channel limit first.';
      } else if (schedule.stopped) {
        autoStatus = ' The automatic schedule remains stopped for today because its previous outcome or limit needs attention.';
      }
    } catch (error) {
      autoStatus = ` Automatic inference could not resume: ${message(error)}`;
    }
  }
  await ctx.reply(`Automatic inference resumed on FLOP ${inferenceNetwork}; manual /infer is available independently.${autoStatus}`);
  void armAutoInference();
});

bot.command('status', async (ctx) => {
  try {
    const status = await networkStatus(inferenceNetwork);
    await ctx.reply(`FLOP ${inferenceNetwork} CLI status:\n${status.slice(0, 3500)}`);
  } catch (error) {
    if (await offerCliSdkUpdate(error)) return;
    await ctx.reply(`Could not check FLOP network status: ${message(error)}`);
  }
});

bot.command('workers', async (ctx) => {
  try {
    const wallet = await walletAddress();
    const [unsettled, scores] = await Promise.all([unsettledInferenceReports(), workerScoreSummary(wallet)]);
    const report = unsettled.length
      ? unsettled.map((item) => `• ${item.channel ?? 'channel unknown'} · ${item.status} · model=${item.model} · started=${item.startedAt}${item.error ? ` · ${item.error}` : ''}`).join('\n')
      : 'No unsettled inference sessions.';
    await ctx.reply(`FLOPPYBOT roles\nRole 1: Inference Worker (${config.FLOP_AUTO_INFER_ENABLED ? 'continuous inference enabled by config' : 'manual inference; automation disabled'})\nRole 2: Recovery Auditor Worker (on-demand /recover, expired-state and gas checks)\nRole 3: Coordinator & Scorer (global transaction lock; max ${config.FLOP_MAX_OPEN_CHANNELS} open channels)\nWallet: ${wallet}\n\n${scores}\n\nUnsettled inference reports:\n${report}`);
  } catch (error) { await ctx.reply(`Could not read worker status: ${message(error)}`); }
});

bot.command('wallet', async (ctx) => {
  try {
    if (!(await hasKeystore())) {
      return ctx.reply('No usable wallet is configured. Run `npm run setup` and select the paid route to configure one.');
    }
    const keyPath = config.FLOP_DID_KEYSTORE_PATH ?? config.FLOP_KEYSTORE_PATH;
    const password = config.FLOP_KEY_PASSWORD;
    if (!keyPath || !password) return ctx.reply('Wallet password is not configured. Run `npm run setup` and select the paid route.');
    const address = await walletAddress();
    const identity = await inspectAgentIdentity(keyPath, password);
    await ctx.reply(`Agent DID:\n${identity.did}\n\nFLOP address:\n${address}\n\nThis command never displays private keys or recovery phrases.`);
  } catch (error) {
    if (await offerCliSdkUpdate(error)) return;
    await ctx.reply(`Could not read the wallet address: ${message(error)}`);
  }
});

bot.command('faucet', async (ctx) => {
  if (ctx.match.trim().toLowerCase() === 'stop') {
    if (!pendingFaucetRetry) {
      return ctx.reply('There is no approved background faucet retry to stop.');
    }
    const result = await requestStopFaucetContinuation();
    return ctx.reply(result);
  }
  if (ctx.match.trim()) return ctx.reply('Usage: /faucet or /faucet stop');
  if (faucetBusy) return ctx.reply('A faucet request is already being processed.');
  if (!config.FLOP_DID) return ctx.reply('No agent DID is configured. Run `npm run setup` in the local terminal to create or select an Ed25519 identity first.');
  if (!(await hasKeystore())) return ctx.reply('No agent identity keystore found. Run `npm run setup` in the local terminal first.');
  faucetBusy = true;
  pendingFaucetId = randomUUID();
  pendingFaucetNetwork = inferenceNetwork;
  await ctx.reply(
    `This will locally sign a ${pendingFaucetNetwork} faucet claim for the configured agent identity. Faucet limits depend on the selected network. Approve?`,
    { reply_markup: new InlineKeyboard().text('Sign claim locally', `faucet:confirm:${pendingFaucetId}`).text('Cancel', `faucet:cancel:${pendingFaucetId}`) },
  );
});

bot.callbackQuery(/^faucet:cancel:(.+)$/, async (ctx) => {
  if (ctx.match[1] !== pendingFaucetId) return ctx.answerCallbackQuery({ text: 'This claim request is no longer active.' });
  await ctx.answerCallbackQuery({ text: 'Claim cancelled.' });
  faucetBusy = false;
  pendingFaucetId = undefined;
  pendingFaucetNetwork = undefined;
  await ctx.editMessageReplyMarkup();
  await ctx.reply('Faucet claim cancelled.');
});

bot.callbackQuery(/^faucet:confirm:(.+)$/, async (ctx) => {
  if (!faucetBusy || ctx.match[1] !== pendingFaucetId) return ctx.answerCallbackQuery({ text: 'This claim request is no longer active.' });
  await ctx.answerCallbackQuery({ text: 'Sending the approved request to the local signer.' });
  pendingFaucetId = undefined;
  const selectedNetwork = pendingFaucetNetwork ?? inferenceNetwork;
  pendingFaucetNetwork = undefined;
  let address: string | undefined;
  const requestNonce = Date.now().toString();
  let requestStarted = false;
  try {
    if (!process.stdout.isTTY) throw new Error('The local bot terminal is unavailable; no faucet claim was signed. Start the bot from an interactive terminal.');
    address = await walletAddress();
    console.log(`Telegram owner approved a ${selectedNetwork} faucet claim for ${address}; signing locally in the FLOP CLI.`);
    await ctx.editMessageReplyMarkup();
    await ctx.reply(`Local signer is processing the claim for ${address}. The signing key and password stay on this machine.`);
    requestStarted = true;
    const result = await requestFaucet(address, selectedNetwork, requestNonce);
    if (result.finalized === true) {
      await ctx.reply(faucetResultMessage(result));
      faucetBusy = false;
    } else {
      await queueFaucetReconciliation(ctx.chat!.id, address, requestNonce, selectedNetwork, 'Faucet submission was not finalized yet.', 'unknown');
    }
  } catch (error) {
    const output = errorOutput(error);
    const cliError = extractCliError(output);
    const processError = error && typeof error === 'object'
      ? error as Error & { code?: unknown; signal?: unknown }
      : undefined;
    const interrupted = processError?.code === null || typeof processError?.signal === 'string';
    if (requestStarted && (interrupted || cliError?.code === 'FAUCET_OUTCOME_UNKNOWN') && address && ctx.chat) {
      await queueFaucetReconciliation(ctx.chat.id, address, requestNonce, selectedNetwork, message(error), 'unknown');
      return;
    }
    if (address && ctx.chat && isHardFaucetStop(cliError, output)) {
      await ctx.reply(`Faucet claim stopped because the faucet reports a limit or eligibility requirement. The same nonce was not retried.\n${message(error)}`);
      faucetBusy = false;
      return;
    }
    if (requestStarted && address && ctx.chat && isTransientFaucetFailure(error, cliError, output)) {
      await queueFaucetReconciliation(ctx.chat.id, address, requestNonce, selectedNetwork, message(error), 'refused', nextFaucetRetryDelay(0, cliError, output));
      return;
    }
    if (await offerCliSdkUpdate(error)) {
      faucetBusy = false;
    } else {
      await ctx.reply(`Faucet claim failed: ${message(error)}`);
      faucetBusy = false;
    }
  }
});

bot.callbackQuery(/^faucet:continue:(approve|cancel):(.+)$/, async (ctx) => {
  const [action, id] = ctx.match.slice(1);
  const pending = pendingFaucetRetry;
  if (!pending || pending.id !== id || pending.chatId !== ctx.chat?.id
    || !pending.awaitingApproval || pending.mode !== 'refused') {
    return ctx.answerCallbackQuery({ text: 'This faucet continuation request is no longer active.' });
  }
  if (action === 'cancel') {
    await stopFaucetContinuation();
    await ctx.answerCallbackQuery({ text: 'Background retries cancelled.' });
    await ctx.editMessageReplyMarkup();
    return ctx.reply('Background faucet retries cancelled. No further request was sent.');
  }

  const approved: PendingFaucetRetry = {
    ...pending,
    keepTrying: true,
    awaitingApproval: false,
    delaySeconds: 20,
    timer: undefined,
  };
  pendingFaucetRetry = approved;
  await ctx.answerCallbackQuery({ text: 'Background faucet retries approved.' });
  await ctx.editMessageReplyMarkup();
  await persistFaucetRetry(approved);
  if (pendingFaucetRetry !== approved) {
    await clearPersistedFaucetRetry();
    return ctx.reply('Background faucet retries were stopped before the first retry was scheduled.');
  }
  scheduleFaucetRetry(approved, 20);
  await ctx.reply(`Approved. I’ll retry the same faucet nonce ${approved.nonce} every 20 seconds until success or a terminal faucet limit. Send /faucet stop to cancel.`);
});

async function queueFaucetReconciliation(
  chatId: number,
  address: string,
  nonce: string,
  network: GatewayNetwork,
  detail: string,
  mode: 'unknown' | 'refused',
  delaySeconds = mode === 'unknown' ? 300 : 20,
  autoResume?: { jobIndex: number; prompt: string },
): Promise<void> {
  if (pendingFaucetRetry) clearTimeout(pendingFaucetRetry.timer);
  const id = randomUUID();
  const delay = mode === 'unknown' ? 300 : Math.max(1, Math.min(delaySeconds, 3600));
  const timer = setTimeout(() => { void reconcileFaucet(chatId, id); }, delay * 1000);
  pendingFaucetRetry = {
    id,
    address,
    nonce,
    chatId,
    network,
    attempts: 0,
    mode,
    delaySeconds: delay,
    keepTrying: true,
    awaitingApproval: false,
    ...(autoResume ? { autoResume } : {}),
    timer,
  };
  await persistFaucetRetry(pendingFaucetRetry);
  const notice = mode === 'unknown'
    ? `${network} faucet result is unknown. I will reconcile the same claim with nonce ${nonce} in 5 minutes and keep checking until it finalizes or the faucet reports a terminal limit.`
    : `${network} faucet hit a temporary fee, RPC, or busy-network issue. I will retry the same nonce ${nonce} in ${delay} second(s) until it succeeds or the faucet reports a terminal limit.`;
  await bot.api.sendMessage(chatId, `${notice}${autoResume ? ' Automatic inference will resume after the grant finalizes.' : ''}\n${detail}`);
}

function scheduleFaucetRetry(pending: PendingFaucetRetry, delaySeconds: number): void {
  if (pending.timer) clearTimeout(pending.timer);
  const delay = Math.max(1, delaySeconds);
  const timer = setTimeout(() => { void reconcileFaucet(pending.chatId, pending.id); }, delay * 1000);
  pendingFaucetRetry = { ...pending, delaySeconds: delay, timer };
}

async function stopFaucetContinuation(): Promise<void> {
  if (pendingFaucetRetry?.timer) clearTimeout(pendingFaucetRetry.timer);
  pendingFaucetRetry = undefined;
  faucetBusy = false;
  await clearPersistedFaucetRetry();
}

async function requestStopFaucetContinuation(): Promise<string> {
  const pending = pendingFaucetRetry;
  if (!pending) return 'There is no active background faucet retry to stop.';
  if (pending.requestInProgress || pending.mode === 'unknown') {
    if (pending.timer) clearTimeout(pending.timer);
    const stopped: PendingFaucetRetry = {
      ...pending,
      keepTrying: false,
      awaitingApproval: false,
      stopRequested: true,
      timer: undefined,
    };
    pendingFaucetRetry = stopped;
    await persistFaucetRetry(stopped);
    if (!stopped.requestInProgress) scheduleFaucetRetry(stopped, 300);
    return stopped.requestInProgress
      ? 'Future background retries stopped. The current request is still in progress; I will report its outcome and will not submit another request.'
      : 'Future background retries stopped. The claim outcome is unknown, so I will only reconcile that same nonce to avoid accidentally submitting a duplicate.';
  }
  await stopFaucetContinuation();
  return 'Background faucet retries stopped. No request is currently in progress.';
}

async function askToContinueFaucetRetries(pending: PendingFaucetRetry, detail: string): Promise<void> {
  const awaitingApproval: PendingFaucetRetry = {
    ...pending,
    keepTrying: false,
    awaitingApproval: true,
    delaySeconds: 20,
    timer: undefined,
  };
  pendingFaucetRetry = awaitingApproval;
  await persistFaucetRetry(awaitingApproval);
  await sendFaucetContinuationApproval(awaitingApproval, detail);
}

async function sendFaucetContinuationApproval(pending: PendingFaucetRetry, detail: string): Promise<void> {
  await bot.api.sendMessage(
    pending.chatId,
    `The faucet request is still temporarily unavailable. Continue retrying the same nonce ${pending.nonce} every 20 seconds until success or a terminal faucet limit?${detail ? `\n${detail}` : ''}`,
    {
      reply_markup: new InlineKeyboard()
        .text('Approve continued retries', `faucet:continue:approve:${pending.id}`)
        .text('Stop retries', `faucet:continue:cancel:${pending.id}`),
    },
  );
}

async function resumeAutomaticInferenceAfterFaucet(autoResume: { jobIndex: number; prompt: string }): Promise<void> {
  const schedule = await getTodaySchedule();
  const job = schedule.jobs[autoResume.jobIndex];
  if (!job || schedule.date !== localDateKey()) return;
  schedule.stopped = false;
  schedule.stoppedReason = undefined;
  job.status = 'pending';
  job.at = new Date(Date.now() + 1_000).toISOString();
  await saveTodaySchedule(schedule);
  autoInferenceTimer = setTimeout(() => { void runScheduledAutoInference(autoResume.jobIndex, autoResume.prompt); }, 1_000);
  autoInferenceTimer.unref();
}

async function reconcileFaucet(chatId: number, id: string): Promise<void> {
  let pending = pendingFaucetRetry;
  if (!pending || pending.id !== id) return;
  pending.attempts += 1;
  pending.requestInProgress = true;
  await persistFaucetRetry(pending);
  try {
    const result = await requestFaucet(pending.address, pending.network, pending.nonce);
    if (result.finalized !== true) {
      pending.mode = 'unknown';
      pending.requestInProgress = false;
      pending.delaySeconds = 300;
      pendingFaucetRetry = pending;
      await persistFaucetRetry(pending);
      scheduleFaucetRetry(pending, 300);
      if (pending.attempts === 1 || pending.attempts % 5 === 0) {
        await bot.api.sendMessage(chatId, `Faucet nonce ${pending.nonce} is submitted but not finalized. I will keep reconciling this same nonce; no new claim nonce will be created.`);
      }
      return;
    }
    const autoResume = pending.autoResume;
    if (pendingFaucetRetry?.id === id) {
      pendingFaucetRetry = undefined;
      await clearPersistedFaucetRetry();
      faucetBusy = false;
    }
    await bot.api.sendMessage(chatId, faucetResultMessage(result));
    if (autoResume) await resumeAutomaticInferenceAfterFaucet(autoResume);
  } catch (error) {
    if (pendingFaucetRetry?.id !== id) return;
    pending = pendingFaucetRetry;
    pending.requestInProgress = false;
    const output = errorOutput(error);
    const cliError = extractCliError(output);
    if (cliError?.code === 'FAUCET_OUTCOME_UNKNOWN') {
      pending.mode = 'unknown';
      pending.delaySeconds = 300;
      pendingFaucetRetry = pending;
      await persistFaucetRetry(pending);
      scheduleFaucetRetry(pending, 300);
      if (pending.attempts === 1 || pending.attempts % 5 === 0) {
        await bot.api.sendMessage(chatId, `Faucet outcome is unknown. I will keep reconciling nonce ${pending.nonce} in 5 minutes; no different nonce will be submitted.\n${message(error)}`);
      }
      return;
    }
    if (isHardFaucetStop(cliError, output)) {
      const autoResume = pending.autoResume;
      pendingFaucetRetry = undefined;
      await clearPersistedFaucetRetry();
      faucetBusy = false;
      if (autoResume) {
        const schedule = await getTodaySchedule();
        const job = schedule.jobs[autoResume.jobIndex];
        if (job) job.status = 'skipped';
        schedule.stopped = true;
        schedule.stoppedReason = 'low_balance';
        await saveTodaySchedule(schedule);
      }
      await bot.api.sendMessage(chatId, `Faucet retry stopped because the faucet reports a terminal limit or eligibility/spend requirement. Nonce ${pending.nonce} was retained for all retries.\n${message(error)}`);
      return;
    }
    if (isTransientFaucetFailure(error, cliError, output)) {
      pending.mode = 'refused';
      pending.delaySeconds = nextFaucetRetryDelay(pending.attempts, cliError, output);
      pendingFaucetRetry = pending;
      await persistFaucetRetry(pending);
      scheduleFaucetRetry(pending, pending.delaySeconds);
      if (pending.attempts === 1 || pending.attempts % 5 === 0) {
        await bot.api.sendMessage(chatId, `Faucet retry ${pending.attempts} hit a temporary fee, RPC, or busy-network error. I will retry the same nonce ${pending.nonce} in ${pending.delaySeconds} seconds.\n${message(error)}`);
      }
      return;
    }
    const autoResume = pending.autoResume;
    pendingFaucetRetry = undefined;
    await clearPersistedFaucetRetry();
    faucetBusy = false;
    if (autoResume) {
      const schedule = await getTodaySchedule();
      const job = schedule.jobs[autoResume.jobIndex];
      if (job) job.status = 'skipped';
      schedule.stopped = true;
      schedule.stoppedReason = 'low_balance';
      await saveTodaySchedule(schedule);
    }
    await bot.api.sendMessage(chatId, `Faucet retry stopped on a non-retryable local or request error. Nonce ${pending.nonce} was not changed.\n${message(error)}`);
  }
}

const faucetRetryPath = join(process.cwd(), '.data', 'faucet-reconciliation.json');

async function persistFaucetRetry(pending: NonNullable<typeof pendingFaucetRetry>): Promise<void> {
  await mkdir(join(process.cwd(), '.data'), { recursive: true });
  await writeFile(faucetRetryPath, JSON.stringify({
    id: pending.id,
    address: pending.address,
    nonce: pending.nonce,
    chatId: pending.chatId,
    network: pending.network,
    attempts: pending.attempts,
    mode: pending.mode,
    delaySeconds: pending.delaySeconds,
    keepTrying: pending.keepTrying,
    awaitingApproval: pending.awaitingApproval,
    stopRequested: pending.stopRequested === true,
    ...(pending.autoResume ? { autoResume: pending.autoResume } : {}),
  }), {
    encoding: 'utf8',
    mode: 0o600,
  });
}

async function clearPersistedFaucetRetry(): Promise<void> {
  await unlink(faucetRetryPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

async function resumeFaucetReconciliation(): Promise<void> {
  try {
    const saved = JSON.parse(await readFile(faucetRetryPath, 'utf8')) as {
      id?: unknown;
      address?: unknown;
      nonce?: unknown;
      chatId?: unknown;
      network?: unknown;
      attempts?: unknown;
      mode?: unknown;
      delaySeconds?: unknown;
      keepTrying?: unknown;
      awaitingApproval?: unknown;
      stopRequested?: unknown;
      autoResume?: unknown;
    };
    const savedNetwork = saved.network ?? 'testnet';
    if (typeof saved.id !== 'string' || typeof saved.address !== 'string' || typeof saved.nonce !== 'string'
        || !/^\d+$/.test(saved.nonce) || typeof saved.chatId !== 'number' || !Number.isSafeInteger(saved.chatId)
        || (savedNetwork !== 'testnet' && savedNetwork !== 'devnet')
        || typeof saved.attempts !== 'number' || !Number.isSafeInteger(saved.attempts) || saved.attempts < 0
        || (saved.mode !== 'refused' && saved.mode !== 'unknown')
        || (saved.keepTrying !== undefined && typeof saved.keepTrying !== 'boolean')
        || (saved.awaitingApproval !== undefined && typeof saved.awaitingApproval !== 'boolean')
        || (saved.stopRequested !== undefined && typeof saved.stopRequested !== 'boolean')) {
      throw new Error('Saved faucet reconciliation state is invalid.');
    }
    const mode = saved.mode;
    const keepTrying = saved.keepTrying === true;
    const awaitingApproval = saved.awaitingApproval === true;
    const autoResume = saved.autoResume && typeof saved.autoResume === 'object'
      ? saved.autoResume as { jobIndex?: unknown; prompt?: unknown }
      : undefined;
    if ((saved.autoResume !== undefined && (!autoResume || typeof autoResume.jobIndex !== 'number'
      || !Number.isSafeInteger(autoResume.jobIndex) || typeof autoResume.prompt !== 'string'))
      || (awaitingApproval && mode !== 'refused')) {
      throw new Error('Saved faucet continuation state is inconsistent.');
    }
    faucetBusy = true;
    const delaySeconds = awaitingApproval ? 20
      : mode === 'unknown' ? 300
        : keepTrying ? 20
          : typeof saved.delaySeconds === 'number' ? Math.max(1, Math.min(saved.delaySeconds, 3600)) : 1;
    const restored: PendingFaucetRetry = {
      id: saved.id,
      address: saved.address,
      nonce: saved.nonce,
      chatId: saved.chatId,
      network: savedNetwork,
      attempts: saved.attempts,
      mode,
      delaySeconds,
      keepTrying: keepTrying || awaitingApproval,
      awaitingApproval: false,
      stopRequested: saved.stopRequested === true,
      ...(autoResume ? { autoResume: { jobIndex: autoResume.jobIndex as number, prompt: autoResume.prompt as string } } : {}),
    };
    pendingFaucetRetry = restored;
    if (awaitingApproval) await persistFaucetRetry(restored);
    scheduleFaucetRetry(restored, delaySeconds);
    console.log(`Resuming ${savedNetwork} faucet retries with the same nonce ${saved.nonce}.`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error(`Could not resume faucet reconciliation: ${message(error)}`);
    }
  }
}

function faucetResultMessage(result: Awaited<ReturnType<typeof requestFaucet>>): string {
  const amount = result.amount === undefined ? '' : ` Amount reported: ${result.amount} FLOP.`;
  const status = result.finalized === true
    ? 'Faucet claim finalized.'
    : 'Faucet claim submitted but not yet finalized; the balance is not confirmed yet.';
  return `${status}${amount}${result.tx_hash ? `\nTransaction: ${result.tx_hash}` : ''}${result.nonce !== undefined ? `\nClaim nonce: ${result.nonce}` : ''}`;
}

function errorOutput(error: unknown): string {
  if (!error || typeof error !== 'object') return String(error ?? '');
  const processError = error as Error & { stdout?: unknown; stderr?: unknown };
  return [processError.message, processError.stdout, processError.stderr]
    .filter((part): part is string => typeof part === 'string')
    .join('\n');
}

function isHardFaucetStop(cliError: ReturnType<typeof extractCliError>, output: string): boolean {
  const reason = String(cliError?.reason ?? '').toLowerCase();
  const code = cliError?.code?.toUpperCase();
  if (code === 'RATE_LIMITED' && (reason === 'ip_limit' || /ip.{0,30}(?:limit|cap)|(?:limit|cap).{0,30}ip/i.test(output))) return true;
  if (code === 'FAUCET_REFUSED' && cliError?.retryable !== true) return true;
  if (/^(?:ip_limit|wallet_limit|minimum_spend|inference_spend_required|not_eligible)$/.test(reason)) return true;
  return /(?:ip.{0,30}(?:limit|cap)|(?:limit|cap).{0,30}ip|wallet.{0,30}(?:limit|cap|not eligible|ineligible)|(?:limit|cap).{0,30}wallet|wallet.{0,30}rolling 24.hour|minimum spend|settled inference.{0,30}(?:required|minimum)|spend.{0,30}(?:required|minimum)|not eligible|no more grants|grant limit)/i.test(output);
}

function isTransientFaucetFailure(error: unknown, cliError: ReturnType<typeof extractCliError>, output: string): boolean {
  if (isHardFaucetStop(cliError, output)) return false;
  if (error instanceof FeeMultiplierSpikeError || cliError?.code === 'FAUCET_OUTCOME_UNKNOWN') return true;
  if (cliError?.retryable === true) return true;
  return /(?:fee multiplier|transaction fee|rpc|http\s*(?:429|5\d\d)|rate limit|too many requests|network|busy|queue|timeout|timed out|econnreset|econnrefused|etimedout|ehostunreach|enetunreach|service unavailable|fetch failed|outcome unknown|process.*(?:terminated|interrupted|killed))/i.test(output);
}

function nextFaucetRetryDelay(attempts: number, cliError: ReturnType<typeof extractCliError>, output: string): number {
  const raw = (cliError as typeof cliError & { retryAfterSeconds?: unknown })?.retryAfterSeconds;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.min(Math.ceil(raw), 3600);
  const match = output.match(/retry\s+(?:after|in)\s+(\d+)\s*(?:s|sec(?:ond)?s?)?/i);
  if (match) return Math.max(1, Math.min(Number(match[1]), 3600));
  const exponent = Math.min(4, Math.max(0, Math.floor(attempts / 5)));
  return Math.min(20 * (2 ** exponent), 300);
}

bot.command('recover', async (ctx) => {
  if (ctx.match.trim() && ctx.match.trim().toLowerCase() !== 'scan') {
    return ctx.reply('Usage: /recover or /recover scan. Recovery always asks for confirmation before signing.');
  }
  await sendRecoveryScan(ctx.chat.id);
});

async function sendRecoveryScan(chatId: number): Promise<void> {
  try {
    const scan = await scanExpiredTestnetChannels();
    const reports = await unsettledInferenceReports();
    const open = scan.channels.filter(({ state }) => state === 'Open' || state === 'PendingAck');
    const eligible = open.filter(({ eligible }) => eligible);
    const reconciled = reports.flatMap((report) => report.channel
      ? [{ report, channel: scan.channels.find(({ id }) => id.toLowerCase() === report.channel!.toLowerCase()) }]
      : []);
    const lines = open.slice(0, 24).map((channel) => (
      `${channel.id} · ${channel.state} · expiry ${channel.expiryBlock ?? 'unknown'} · head ${channel.currentBlock} · ${channel.eligibility}`
    ));
    const unresolvedWithoutId = reports.filter(({ channel }) => !channel);
    const reconciledLines = reconciled.filter(({ channel }) => channel && channel.state !== 'Open' && channel.state !== 'PendingAck' && channel.state !== 'OwnerMismatch').slice(0, 8)
      .map(({ report, channel }) => `Reconciled ${report.channel} · model=${report.model} · chain=${channel!.state} · ${channel!.eligibility}`);
    const noIdLines = unresolvedWithoutId.slice(0, 8)
      .map((report) => `No channel ID persisted · session=${report.id} · model=${report.model} · status=${report.status} · started=${report.startedAt}${report.error ? ` · ${report.error}` : ''}`);
    const ownerMismatchLines = reconciled.filter(({ channel }) => channel?.state === 'OwnerMismatch').slice(0, 8)
      .map(({ report, channel }) => `Explorer/on-chain owner mismatch · channel=${report.channel} · on-chain owner=${channel!.owner ?? 'could not decode account key'}`);
    if (open.length > lines.length) lines.push(`…and ${open.length - lines.length} more open channel(s).`);
    const body = [
      `Testnet recovery scan for ${scan.wallet} at finalized block ${scan.block}.`,
      `Open channels found on-chain: ${open.length}; expired and eligible: ${eligible.length}.`,
      `Free FLOP gas balance: ${scan.freeFlop} FLOP. Minimum recovery reserve: ${config.FLOP_RECOVERY_MIN_FREE_FLOP} FLOP.`,
      `Role 1 unsettled reports: ${reports.length}; with channel IDs: ${reconciled.length}; matched to on-chain records: ${reconciled.filter(({ channel }) => channel).length}.`,
      ...reconciled.filter(({ channel }) => channel?.state === 'Open' || channel?.state === 'PendingAck').slice(0, 8)
        .map(({ report, channel }) => `Reported ${report.channel} · model=${report.model} · session=${report.id} · chain=${channel!.state}, expiry=${channel!.expiryBlock ?? 'unknown'}, head=${channel!.currentBlock}, ${channel!.eligibility}`),
      ...reconciledLines,
      ...ownerMismatchLines,
      ...noIdLines,
      ...lines,
      eligible.length
        ? 'Recovery will only timeout channels that are still open and strictly past expiry. No new inference channel will be opened.'
        : `No ownership-verified open channel is currently past expiry. ${reconciled.filter(({ channel }) => channel?.state === 'OwnerMismatch' || channel?.state === 'NotFoundAtRPC').length} explorer candidate(s) failed finalized RPC ownership or existence checks; no recovery transaction was submitted.`,
    ].join('\n');
    if (eligible.length) {
      const id = randomUUID();
      pendingRecoveryApproval = { id, chatId, channelIds: eligible.map(({ id: channelId }) => channelId) };
      await bot.api.sendMessage(chatId, body, {
        reply_markup: new InlineKeyboard()
          .text(`Recover ${eligible.length} expired channel(s)`, `recovery:confirm:${id}`)
          .text('Cancel', `recovery:cancel:${id}`),
      });
    } else {
      await bot.api.sendMessage(chatId, body);
    }
  } catch (error) {
    const detail = message(error);
    console.error(`Testnet recovery scan failed: ${detail}`);
    await bot.api.sendMessage(chatId, `Testnet recovery scan failed: ${detail}`);
  }
}

function recoveryResultText(result: RecoveryRunResult): string {
  const rows = result.channels.map((channel) => [
    `${channel.id}: ${channel.status}`,
    `state=${channel.state || 'unknown'}`,
    `expiry=${channel.expiryBlock ?? 'unknown'}`,
    `head=${channel.currentBlock}`,
    channel.transactionHash ? `tx=${channel.transactionHash}` : undefined,
    channel.estimatedFee ? `estimatedFee=${channel.estimatedFee} FLOP` : undefined,
    channel.updatedFreeFlop ? `free=${channel.updatedFreeFlop} FLOP` : undefined,
    channel.detail,
  ].filter(Boolean).join(' · '));
  return [
    `Testnet channel recovery for ${result.wallet} at finalized block ${result.block}.`,
    `Fee ceiling=${result.maxFeeMultiplier}x; protected free-balance reserve=${result.minimumFreeFlop} FLOP.`,
    ...(rows.length ? rows : ['No requested channels were eligible at the latest finalized state.']),
  ].join('\n');
}

async function executeRecovery(chatId: number, channelIds: string[], approvedMultiplierRaw?: string): Promise<void> {
  try {
    const result = await recoverExpiredTestnetChannels(
      channelIds,
      approvedMultiplierRaw === undefined ? undefined : BigInt(approvedMultiplierRaw),
    );
    for (const channel of result.channels.filter(({ status }) => status === 'recovered')) {
      await awardWorkerPoints(result.wallet, 'successful_refund', RECOVERY_ROLE, `Recovered ${channel.id} via ${channel.recoveryMethod ?? 'timeout'}.`);
    }
    for (const channel of result.channels.filter(({ status }) => status === 'not_expired')) {
      await awardWorkerPoints(result.wallet, 'premature_timeout', RECOVERY_ROLE, `Recovery rejected nonexpired channel ${channel.id}.`);
    }
    await bot.api.sendMessage(chatId, recoveryResultText(result));
    if (result.feeApproval) {
      const id = randomUUID();
      pendingRecoveryApproval = {
        id,
        chatId,
        channelIds: result.feeApproval.remainingChannelIds,
        approvedMultiplierRaw: result.feeApproval.multiplierRaw,
      };
      await bot.api.sendMessage(
        chatId,
        `Recovery is paused before signing. Channel ${result.feeApproval.channelId}; fee multiplier ${result.feeApproval.multiplier}; estimated fee ${result.feeApproval.estimatedFee} FLOP. The configured ceiling is ${result.maxFeeMultiplier}x. Proceed at this observed multiplier?`,
        { reply_markup: new InlineKeyboard().text('Proceed anyway', `recovery-fee:proceed:${id}`).text('Cancel / wait', `recovery-fee:cancel:${id}`) },
      );
    }
  } catch (error) {
    const detail = message(error);
    try { await awardWorkerPoints(await walletAddress(), 'failed_error', RECOVERY_ROLE, detail); } catch { /* Preserve the recovery error report if wallet lookup also fails. */ }
    console.error(`Testnet channel recovery failed: ${detail}`);
    await bot.api.sendMessage(chatId, `Testnet channel recovery failed: ${detail}`);
  }
}

bot.callbackQuery(/^recovery:(confirm|cancel):(.+)$/, async (ctx) => {
  const [, action, id] = ctx.match;
  const pending = pendingRecoveryApproval;
  if (!pending || pending.id !== id || pending.chatId !== ctx.chat?.id || pending.approvedMultiplierRaw !== undefined) {
    return ctx.answerCallbackQuery({ text: 'This recovery approval is no longer active.' });
  }
  pendingRecoveryApproval = undefined;
  if (action === 'cancel') {
    await ctx.answerCallbackQuery({ text: 'Recovery cancelled; no transaction was submitted.' });
    await ctx.editMessageReplyMarkup();
    return ctx.reply('Recovery cancelled. No transaction was submitted.');
  }
  await ctx.answerCallbackQuery({ text: 'Rechecking finalized channel state and recovery fees.' });
  await ctx.editMessageReplyMarkup();
  await executeRecovery(pending.chatId, pending.channelIds);
});

bot.callbackQuery(/^recovery-fee:(proceed|cancel):(.+)$/, async (ctx) => {
  const [, action, id] = ctx.match;
  const pending = pendingRecoveryApproval;
  if (!pending || pending.id !== id || pending.chatId !== ctx.chat?.id || pending.approvedMultiplierRaw === undefined) {
    return ctx.answerCallbackQuery({ text: 'This recovery fee approval is no longer active.' });
  }
  pendingRecoveryApproval = undefined;
  if (action === 'cancel') {
    await ctx.answerCallbackQuery({ text: 'Recovery cancelled; no transaction was submitted.' });
    await ctx.editMessageReplyMarkup();
    return ctx.reply('Recovery cancelled. No transaction was submitted.');
  }
  const approvedRaw = pending.approvedMultiplierRaw;
  await ctx.answerCallbackQuery({ text: 'Rechecking fees; higher fees require another approval.' });
  await ctx.editMessageReplyMarkup();
  const approvedWithTolerance = (BigInt(approvedRaw) * 105n / 100n).toString();
  await executeRecovery(pending.chatId, pending.channelIds, approvedWithTolerance);
});

bot.command('balance', async (ctx) => {
  try {
    if (!(await hasKeystore())) {
      return ctx.reply('No usable wallet is configured. Run `npm run setup` and select the paid route to configure one.');
    }
    const address = await walletAddress();
    const balance = await accountBalance(address, inferenceNetwork);
    const balanceLines = [`Free: ${formatFlop(balance.free)} FLOP`, `Reserved: ${formatFlop(balance.reserved)} FLOP`, `Source: ${inferenceNetwork} RPC`];
    await ctx.reply([
      `FLOP ${inferenceNetwork} balance`,
      ...balanceLines,
      `Address: ${address}`,
    ].join('\n'));
  } catch (error) {
    if (await offerCliSdkUpdate(error)) return;
    await ctx.reply(`Could not check the wallet balance: ${message(error)}`);
  }
});

bot.command('stats', async (ctx) => {
  try {
    const stats = await inferenceStats();
    await ctx.reply([
      'Inference requests recorded on this bot',
      `Attempts: ${stats.attempts}`,
      `Paid offer sessions with settlement reported (scoring eligibility is set by FLOP): ${stats.settled}`,
      `Failed sessions: ${stats.failed}`,
      `Pending settlement or interrupted: ${stats.pending}`,
      `Free Testnet trial calls (free, unscored): ${stats.freeUnscored}`,
      `Legacy nonqualifying gateway responses: ${stats.nonqualifying}`,
      `Last started: ${stats.lastStartedAt ?? 'never'}`,
    ].join('\n'));
  } catch (error) {
    await ctx.reply(`Could not read inference stats: ${message(error)}`);
  }
});

bot.command('infer', async (ctx) => {
  let prompt = ctx.match.trim();
  let escrowMaximum = config.FLOP_DIRECT_MAX_FLOP;
  let explicitEscrowMaximum = false;
  if (inferenceRoute === 'paid' && /^--max-flop(?:\s|=)/i.test(prompt)) {
    const match = prompt.match(/^--max-flop(?:\s+|=)(\S+)\s+([\s\S]+)$/i);
    if (!match) {
      return ctx.reply('Usage: /infer --max-flop <amount up to 100> <prompt>');
    }
    const requestedMaximum = match[1];
    const requestPrompt = match[2];
    if (!requestedMaximum || !requestPrompt) {
      return ctx.reply('Usage: /infer --max-flop <amount up to 100> <prompt>');
    }
    if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(requestedMaximum) || Number(requestedMaximum) <= 0 || Number(requestedMaximum) > 100) {
      return ctx.reply('The per-request escrow maximum must be greater than 0 and no more than 100 FLOP.');
    }
    escrowMaximum = requestedMaximum;
    explicitEscrowMaximum = true;
    prompt = requestPrompt.trim();
  }
  if (!prompt) return ctx.reply('Usage: /infer <prompt>');
  if (prompt.length > 1500) return ctx.reply('Prompt is too long (limit: 1,500 characters).');
  if (busy) return ctx.reply('An inference is already in progress. Try again when it finishes.');
  if (pendingDirectRequest) return ctx.reply('A manual paid inference is awaiting spend confirmation. Confirm or cancel it before starting another request.');
  if (pendingFeeOverride?.kind === 'direct') return ctx.reply('A manual paid inference is awaiting fee approval. Approve or cancel it before starting another request.');

  if (inferenceRoute === 'paid') {
    if (!(await hasKeystore())) {
      return ctx.reply('Paid inference requires a wallet. Run `npm run setup` and select the paid route to configure one.');
    }
    busy = true;
    try {
      const miner = await selectFlopMeshTestnetMiner(escrowMaximum, prompt, explicitEscrowMaximum);
      const chain = await scanExpiredTestnetChannels();
      const configuredWallet = await walletAddress();
      if (configuredWallet !== chain.wallet) throw new Error(`Inference signer ${configuredWallet} does not match recovery signer ${chain.wallet}.`);
      const activeChannels = chain.channels.filter(({ state }) => state === 'Open' || state === 'PendingAck');
      if (activeChannels.length >= config.FLOP_MAX_OPEN_CHANNELS) {
        busy = false;
        await ctx.reply(`Inference paused by the active channel limit: ${activeChannels.length}/${config.FLOP_MAX_OPEN_CHANNELS} open channels for ${chain.wallet}. Resolve or recover an existing channel before opening another.`);
        return;
      }
      const { freeRaw, requiredRaw } = await paidInferenceBalance(miner);
      if (freeRaw < requiredRaw) {
        busy = false;
        return ctx.reply(insufficientPaidBalanceMessage(freeRaw, requiredRaw, miner, BigInt(miner.estimatedOpenFeeRaw)));
      }
      const id = randomUUID();
      pendingDirectRequest = { id, prompt, miner };
      busy = false;
      return await ctx.reply(
        `Paid Testnet inference via signed offer. ${miner.source} selected ${miner.miner} (${miner.model}). FLOPPY verified a current signed offer and a fresh readiness proof for that miner before confirmation. ${paidSpendDescription(miner)} A refreshed network-fee estimate may increase the total cost by up to 0.5 FLOP; larger increases or an insufficient balance cancel without submission. A cooperative close can pay the full escrow. Confirm spend?`,
        { reply_markup: new InlineKeyboard().text('Confirm spend', `direct:confirm:${id}`).text('Cancel', `direct:cancel:${id}`) },
      );
    } catch (error) {
      busy = false;
      if (await offerCliSdkUpdate(error)) return;
      return ctx.reply(`Could not prepare paid Testnet inference: ${message(error)}`);
    }
  }

  if (!config.FLOP_TESTNET_BROKER_KEY || !config.FLOP_TESTNET_MODEL) {
    return ctx.reply('The free Testnet trial is not configured. Run `npm run setup` and select the free route.');
  }
  busy = true;
  let activityId: string | undefined;
  let outcome: 'settled' | 'pending' | 'failed' | 'nonqualifying' | 'free' = 'failed';
  let failure: string | undefined;
  try {
    activityId = await recordInferenceStarted('testnet-broker-free', config.FLOP_TESTNET_MODEL);
    await ctx.reply(`Starting a free Testnet broker trial with ${config.FLOP_TESTNET_MODEL}. This call is free and unscored.`);
    const result = await runTestnetBrokerInference(config.FLOP_TESTNET_BROKER_KEY, config.FLOP_TESTNET_MODEL, prompt);
    outcome = 'free';
    await ctx.reply(`Free Testnet trial result (FREE · UNSCORED · not eligible for paid inference scoring):\n${result.slice(0, 3300)}`);
  } catch (error) {
    failure = message(error);
    await ctx.reply(`Free, unscored Testnet broker request failed: ${failure}`);
  } finally {
    if (activityId) {
      try {
        await recordInferenceFinished(activityId, { status: outcome, error: failure });
      } catch (error) {
        console.error('Could not persist inference stats:', message(error));
      }
    }
    busy = false;
  }
});

bot.callbackQuery(/^direct:cancel:(.+)$/, async (ctx) => {
  if (!pendingDirectRequest || ctx.match[1] !== pendingDirectRequest.id) {
    return ctx.answerCallbackQuery({ text: 'This paid request is no longer active.' });
  }
  pendingDirectRequest = undefined;
  busy = false;
  await ctx.answerCallbackQuery({ text: 'Paid request cancelled.' });
  await ctx.editMessageReplyMarkup();
  await ctx.reply('Paid Testnet request cancelled. No transaction was submitted.');
});

bot.callbackQuery(/^direct:confirm:(.+)$/, async (ctx) => {
  const pending = pendingDirectRequest;
  if (!pending || ctx.match[1] !== pending.id) {
    return ctx.answerCallbackQuery({ text: 'This paid request is no longer active.' });
  }
  pendingDirectRequest = undefined;
  try {
    await ctx.answerCallbackQuery({ text: 'Checking live RPC health and fee multiplier.' });
    await ctx.editMessageReplyMarkup();
  } catch (error) {
    busy = false;
    return ctx.reply(`Could not continue the confirmation check; no inference transaction was submitted. Retry /infer. ${message(error)}`);
  }

  let current: Awaited<ReturnType<typeof selectOfficialTestnetWssEndpoint>>;
  try {
    current = await selectOfficialTestnetWssEndpoint();
  } catch (error) {
    busy = false;
    return ctx.reply(`Could not check live RPC fees; no inference transaction was submitted. You can retry /infer. ${message(error)}`);
  }
  if (current.feeMultiplierRaw > FEE_SPIKE_APPROVAL_RAW) {
    if (current.feeMultiplierRaw > MAX_FEE_MULTIPLIER_RAW) {
      pendingDirectRequest = undefined;
      busy = false;
      return ctx.reply(`Paid inference cancelled before submission: ${formatFeeMultiplier(current.feeMultiplierRaw)} exceeds the 101x safety ceiling. No channel was opened and no FLOP was escrowed.`);
    }
    try {
      busy = false;
      return await askFeeMultiplierOverride(ctx, {
        kind: 'direct', chatId: ctx.chat!.id, request: pending,
        endpoint: current.endpoint, multiplierRaw: current.feeMultiplierRaw.toString(),
      });
    } catch (error) {
      pendingFeeOverride = undefined;
      busy = false;
      return ctx.reply(`Could not create the fee approval prompt; no inference transaction was submitted. Retry /infer. ${message(error)}`);
    }
  }
  busy = true;
  await runManualPaidInference(ctx, pending, current.endpoint);
});

bot.callbackQuery(/^fee-override:(proceed|cancel):(.+)$/, async (ctx) => {
  const [action, id] = ctx.match.slice(1);
  const pending = pendingFeeOverride;
  if (!pending || pending.id !== id || pending.chatId !== ctx.chat?.id) {
    return ctx.answerCallbackQuery({ text: 'This fee approval is no longer active.' });
  }
  if (action === 'cancel') {
    pendingFeeOverride = undefined;
    if (pending.kind === 'direct') busy = false;
    if (pending.kind === 'auto') {
      const schedule = await getTodaySchedule();
      const job = schedule.jobs[pending.jobIndex];
      if (job?.status === 'pending') job.at = new Date(Date.now() + 5 * 60 * 1000).toISOString();
      await saveTodaySchedule(schedule);
      await armAutoInference();
    } else if (pending.kind === 'faucet' && pending.autoResume) {
      const schedule = await getTodaySchedule();
      const job = schedule.jobs[pending.autoResume.jobIndex];
      if (job?.status === 'pending') job.at = new Date(Date.now() + 5 * 60 * 1000).toISOString();
      await saveTodaySchedule(schedule);
      await armAutoInference();
      faucetBusy = false;
    } else {
      faucetBusy = false;
    }
    await ctx.answerCallbackQuery({ text: 'Cancelled; no transaction was submitted.' });
    await ctx.editMessageReplyMarkup();
    return ctx.reply('Cancelled and waiting for fee conditions to clear. No transaction was submitted and 0 FLOP was escrowed.');
  }

  try {
    await ctx.answerCallbackQuery({ text: 'Rechecking current finalized RPC fee conditions.' });
  } catch (error) {
    pendingFeeOverride = undefined;
    if (pending.kind === 'direct') busy = false;
    if (pending.kind === 'faucet') faucetBusy = false;
    return ctx.reply(`Could not continue fee approval; no transaction was submitted. ${message(error)}`);
  }
  let current: Awaited<ReturnType<typeof selectTestnetRpcEndpoint>>;
  try {
    current = pending.kind === 'direct'
      ? await selectOfficialTestnetWssEndpoint()
      : await selectTestnetRpcEndpoint();
  } catch (error) {
    pendingFeeOverride = undefined;
    if (pending.kind === 'direct') busy = false;
    if (pending.kind === 'auto') {
      try {
        const schedule = await getTodaySchedule();
        const job = schedule.jobs[pending.jobIndex];
        if (job?.status === 'pending') job.at = new Date(Date.now() + 5 * 60_000).toISOString();
        await saveTodaySchedule(schedule);
        await armAutoInference();
      } catch (scheduleError) {
        console.error(`Could not reschedule automatic inference after fee recheck failed: ${message(scheduleError)}`);
      }
    } else faucetBusy = false;
    await ctx.editMessageReplyMarkup().catch(() => undefined);
    return ctx.reply(`Could not recheck live RPC fees; no transaction was submitted. Retry when the RPC is available. ${message(error)}`);
  }
  const approvedRaw = BigInt(pending.multiplierRaw);
  if (current.feeMultiplierRaw > MAX_FEE_MULTIPLIER_RAW) {
    pendingFeeOverride = undefined;
    if (pending.kind === 'direct') busy = false;
    await ctx.editMessageReplyMarkup();
    await ctx.reply(`Cancelled before submission: current fees ${formatFeeMultiplier(current.feeMultiplierRaw)} exceed the 101x safety ceiling. No channel was opened and no FLOP was escrowed.`);
    if (pending.kind === 'auto') {
      const schedule = await getTodaySchedule();
      const job = schedule.jobs[pending.jobIndex];
      if (job?.status === 'pending') job.at = new Date(Date.now() + 5 * 60_000).toISOString();
      await saveTodaySchedule(schedule);
      await armAutoInference();
    }
    return;
  }
  if (current.feeMultiplierRaw > approvedRaw && pending.kind !== 'auto') {
    pendingFeeOverride = undefined;
    await ctx.editMessageReplyMarkup().catch(() => undefined);
    try {
      return await askFeeMultiplierOverride(ctx, {
        ...pending,
        id: randomUUID(),
        endpoint: current.endpoint,
        multiplierRaw: current.feeMultiplierRaw.toString(),
      });
    } catch (error) {
      pendingFeeOverride = undefined;
      if (pending.kind === 'direct') busy = false;
      if (pending.kind === 'faucet') faucetBusy = false;
      return ctx.reply(`Could not create an updated fee approval prompt; no transaction was submitted. ${message(error)}`);
    }
  }
  pendingFeeOverride = undefined;
  await ctx.editMessageReplyMarkup();
  if (pending.kind === 'direct') {
    busy = true;
    await runManualPaidInference(
      ctx,
      pending.request,
      current.endpoint,
      approvedRaw,
    );
    return;
  }
  if (pending.kind === 'auto') {
    // One approval disables the configured auto-inference threshold until fees
    // return below it. The hard 101x ceiling still applies to every session.
    autoInferenceFeeSpikeApproved = true;
    await ctx.reply('Proceeding with the scheduled inference using the approved fee multiplier ceiling.');
    await runScheduledAutoInference(
      pending.jobIndex,
      pending.prompt,
      MAX_FEE_MULTIPLIER_RAW,
    );
    return;
  }
  if (pending.retry) {
    pendingFaucetRetry = pending.retry;
    await persistFaucetRetry(pending.retry);
    await reconcileFaucet(pending.chatId, pending.retry.id);
    return;
  }
  try {
    const result = await requestFaucet(pending.address, pending.network, pending.nonce, approvedRaw);
    faucetBusy = false;
    await ctx.reply(faucetResultMessage(result));
    if (pending.autoResume) {
      await ctx.reply('Continuing the queued automatic inference.');
      await runScheduledAutoInference(pending.autoResume.jobIndex, pending.autoResume.prompt);
    }
  } catch (error) {
    if (error instanceof FeeMultiplierSpikeError) {
      return askFeeMultiplierOverride(ctx, {
        kind: 'faucet', chatId: pending.chatId, address: pending.address, nonce: pending.nonce,
        network: pending.network, endpoint: error.endpoint, multiplierRaw: error.multiplierRaw.toString(), autoResume: pending.autoResume,
      });
    }
    faucetBusy = false;
    await ctx.reply(`Faucet request failed: ${message(error)}`);
  }
});

async function askFeeMultiplierOverride(
  ctxOrChatId: Context | number,
  pending: NewFeeOverride,
): Promise<void> {
  const id = pending.id ?? randomUUID();
  pendingFeeOverride = { ...pending, id } as PendingFeeOverride;
  const multiplierRaw = BigInt(pending.multiplierRaw);
  const chatId = typeof ctxOrChatId === 'number' ? ctxOrChatId : ctxOrChatId.chat?.id;
  if (chatId === undefined) throw new Error('Cannot send fee approval without a chat ID.');
  await bot.api.sendMessage(chatId, feeSpikeMessage(pending.endpoint, multiplierRaw), { reply_markup: feeSpikeKeyboard(id) });
}

function feeSpikeMessage(endpoint: string, multiplierRaw: bigint): string {
  const configuredThreshold = config.FLOP_AUTO_INFER_MAX_FEE_MULTIPLIER.trim().replace(/x$/i, '');
  return `Chain fees are spiking. Active RPC: ${endpoint}. Current multiplier: ${formatFeeMultiplier(multiplierRaw)}. This crosses the applicable fee approval threshold${configuredThreshold ? ` (automatic inference threshold: ${configuredThreshold}x)` : ''}; the hard safety ceiling is 101x. No extrinsic was submitted, no channel was opened, and 0 FLOP has been escrowed. Do you want to proceed at this observed multiplier?`;
}

function feeSpikeKeyboard(id: string): InlineKeyboard {
  return new InlineKeyboard()
    .text('Proceed anyway', `fee-override:proceed:${id}`)
    .text('Cancel / wait', `fee-override:cancel:${id}`);
}

async function runManualPaidInference(
  ctx: Context,
  pending: NonNullable<typeof pendingDirectRequest>,
  rpcEndpoint: string,
  feeOverrideRaw?: bigint,
): Promise<void> {

  let activityId: string | undefined;
  let scoringWallet: string | undefined;
  let outcome: 'settled' | 'pending' | 'failed' = 'failed';
  let failure: string | undefined;
  let channel: string | undefined;
  let settleTx: string | undefined;
  try {
    scoringWallet = await walletAddress();
    let refreshedMiner: FeeQuotedTestnetMiner;
    try {
      refreshedMiner = await refreshManualMinerTerms(pending.miner, pending.prompt);
    } catch (error) {
      if (!isManualOfferDrift(error)) throw error;
      try {
        const updatedMiner = await selectFlopMeshTestnetMiner(
          pending.miner.escrowCapFlop,
          pending.prompt,
          pending.miner.explicitEscrowCap,
        );
        await askManualSpendReconfirmation(
          ctx,
          pending.prompt,
          updatedMiner,
          'The confirmed miner offer changed or is no longer available. Review this updated signed-offer quote before submission.',
        );
      } catch (quoteError) {
        if (quoteError === error) throw error;
        await ctx.reply(`The confirmed miner offer changed and no transaction was submitted. FLOPPY could not obtain a replacement quote: ${message(quoteError)}`);
      }
      return;
    }

    const confirmedTotalRaw = flopToRaw(pending.miner.maxFlop) + BigInt(pending.miner.estimatedOpenFeeRaw);
    const increaseLimitRaw = (confirmedTotalRaw * manualOfferIncreaseTolerancePercent + 99n) / 100n;
    const refreshedTotalRaw = flopToRaw(refreshedMiner.maxFlop) + BigInt(refreshedMiner.estimatedOpenFeeRaw);
    const increaseRaw = refreshedTotalRaw > confirmedTotalRaw ? refreshedTotalRaw - confirmedTotalRaw : 0n;
    const sameMinerIdentity = refreshedMiner.miner === pending.miner.miner
      && refreshedMiner.endpoint === pending.miner.endpoint
      && refreshedMiner.model === pending.miner.model
      && refreshedMiner.modelHash?.toLowerCase() === pending.miner.modelHash?.toLowerCase();
    const refreshedBalance = await paidInferenceBalance(refreshedMiner);
    if (refreshedBalance.freeRaw < refreshedBalance.requiredRaw) {
      await ctx.reply(insufficientPaidBalanceMessage(
        refreshedBalance.freeRaw,
        refreshedBalance.requiredRaw,
        refreshedMiner,
        BigInt(refreshedMiner.estimatedOpenFeeRaw),
      ));
      return;
    }
    if (!sameMinerIdentity || increaseRaw > increaseLimitRaw) {
      const reason = !sameMinerIdentity
        ? 'The miner endpoint, model, or agent changed after confirmation.'
        : `The updated escrow and fee quote increased by ${rawToFlop(increaseRaw)}, above the allowed ${config.FLOP_MANUAL_OFFER_INCREASE_TOLERANCE_PERCENT}% tolerance.`;
      await askManualSpendReconfirmation(ctx, pending.prompt, refreshedMiner, `${reason} No transaction was submitted.`);
      return;
    }
    pending = { ...pending, miner: refreshedMiner };
    let feeEstimateRaw: bigint;
    try {
      feeEstimateRaw = await quoteDirectMinerOpenFee(pending.miner, rpcEndpoint);
    } catch (error) {
      if (!isManualOfferDrift(error)) throw error;
      const updatedMiner = await selectFlopMeshTestnetMiner(
        pending.miner.escrowCapFlop,
        pending.prompt,
        pending.miner.explicitEscrowCap,
      );
      await askManualSpendReconfirmation(
        ctx,
        pending.prompt,
        updatedMiner,
        'The signed offer changed during its final fee check. Review this updated quote before submission.',
      );
      return;
    }
    const minerWithLiveFee = { ...pending.miner, estimatedOpenFeeRaw: feeEstimateRaw.toString() };
    const liveFeeTotalRaw = flopToRaw(minerWithLiveFee.maxFlop) + feeEstimateRaw;
    const liveFeeBalance = await paidInferenceBalance(minerWithLiveFee);
    if (liveFeeBalance.freeRaw < liveFeeBalance.requiredRaw) {
      await ctx.reply(insufficientPaidBalanceMessage(
        liveFeeBalance.freeRaw,
        liveFeeBalance.requiredRaw,
        minerWithLiveFee,
        feeEstimateRaw,
      ));
      return;
    }
    if (liveFeeTotalRaw > confirmedTotalRaw + increaseLimitRaw) {
      const increaseRaw = liveFeeTotalRaw > confirmedTotalRaw ? liveFeeTotalRaw - confirmedTotalRaw : 0n;
      await askManualSpendReconfirmation(
        ctx,
        pending.prompt,
        minerWithLiveFee,
        `The live escrow and fee total changed by ${rawToFlop(increaseRaw)} FLOP. No transaction was submitted; this is above the allowed ${config.FLOP_MANUAL_OFFER_INCREASE_TOLERANCE_PERCENT}% tolerance.`,
      );
      return;
    }
    pending = { ...pending, miner: minerWithLiveFee };
    const miner = { ...pending.miner, estimatedOpenFeeRaw: feeEstimateRaw.toString() };
    const { freeRaw, requiredRaw } = await paidInferenceBalance(miner);
    if (freeRaw < requiredRaw) {
      await ctx.reply(insufficientPaidBalanceMessage(freeRaw, requiredRaw, miner, feeEstimateRaw));
      return;
    }
    const liveChannels = await scanExpiredTestnetChannels();
    if (liveChannels.wallet !== scoringWallet) throw new Error(`Inference signer ${scoringWallet} does not match recovery signer ${liveChannels.wallet}.`);
    const openCount = liveChannels.channels.filter(({ state }) => state === 'Open' || state === 'PendingAck').length;
    if (openCount >= config.FLOP_MAX_OPEN_CHANNELS) {
      await ctx.reply(`Paid inference cancelled before submission: ${openCount}/${config.FLOP_MAX_OPEN_CHANNELS} channels are currently open for ${liveChannels.wallet}.`);
      return;
    }
    activityId = await recordInferenceStarted('paid-offer', miner.model);
    await ctx.reply(`Submitting once to the selected Testnet miner ${miner.miner} via signed offer. ${paidSpendDescription(miner)}`);
    const result = await runDirectMinerInference(pending.prompt, miner, rpcEndpoint, feeOverrideRaw);
    channel = result.channel;
    settleTx = result.settle_tx;
    outcome = result.settle_tx ? 'settled' : 'pending';
    if (outcome === 'settled' && scoringWallet) await awardWorkerPoints(scoringWallet, 'settled_inference', INFERENCE_ROLE, `Settled model ${miner.model}; channel ${result.channel ?? 'unknown'}.`);
    const details = [
      result.miner ? `Miner: ${result.miner}` : undefined,
      result.channel ? `Channel: ${result.channel}` : undefined,
      result.verified_turns !== undefined ? `Verified turns: ${result.verified_turns}` : undefined,
      result.settle_tx ? `Settlement: ${result.settle_tx}` : 'Settlement transaction was not reported; inspect channel state before retrying.',
    ].filter(Boolean).join('\n');
    await ctx.reply(`Paid Testnet inference${outcome === 'settled' ? ' (settlement reported)' : ' (settlement pending)'}:\n${(result.reply ?? 'The CLI returned no reply text.').slice(0, 2500)}\n\n${details}`);
  } catch (error) {
    failure = message(error);
    const timeoutChannel = failure.match(/\bchannel\b\s*:?\s*(0x[0-9a-f]{64})/i)?.[1];
    if (error && typeof error === 'object' && Reflect.get(error, 'code') === 'DIRECT_INFERENCE_TIMEOUT') {
      if (timeoutChannel) channel = timeoutChannel;
      outcome = timeoutChannel ? 'pending' : 'failed';
    }
    if (!(error instanceof FeeMultiplierSpikeError)) {
      if (scoringWallet) await awardWorkerPoints(scoringWallet, /duplicate|already exists/i.test(failure) ? 'duplicate_channel' : 'failed_error', INFERENCE_ROLE, failure);
    }
    if (error instanceof FeeMultiplierSpikeError && ctx.chat) {
      pendingFeeOverride = undefined;
      if (error.multiplierRaw > MAX_FEE_MULTIPLIER_RAW) {
        await ctx.reply(`Paid inference cancelled before submission: fees reached ${formatFeeMultiplier(error.multiplierRaw)}, above the 101x safety ceiling. No channel was opened and no FLOP was escrowed.`);
        return;
      }
      try {
        await askFeeMultiplierOverride(ctx, {
          kind: 'direct', chatId: ctx.chat.id, request: pending,
          endpoint: error.endpoint, multiplierRaw: error.multiplierRaw.toString(),
        });
      } catch (approvalError) {
        pendingFeeOverride = undefined;
        await ctx.reply(`Could not create the fee approval prompt; no transaction was submitted. ${message(approvalError)}`);
      }
      return;
    }
    if (/\bchannel\b\s*:?\s*0x[0-9a-f]{16,}/i.test(failure)
      || /outcome unknown|unconfirmed|reconcile finalized state|process.*(?:terminated|interrupted|killed)/i.test(failure)) outcome = 'pending';
    if (outcome !== 'pending' && await offerCliSdkUpdate(error)) return;
    await ctx.reply(activityId
      ? `${outcome === 'pending' ? 'Paid Testnet result may be unresolved; inspect the reported channel before retrying' : 'Paid Testnet request failed'}: ${failure}`
      : `Paid Testnet request was not submitted: ${failure}`);
  } finally {
    if (activityId) {
      try {
        await recordInferenceFinished(activityId, { status: outcome, channel, settleTx, error: failure });
        if (outcome === 'pending' && channel && scoringWallet) startDelayedSettlementReconciliation(activityId, channel, scoringWallet, pending.miner.model);
      } catch (error) {
        console.error('Could not persist direct inference stats:', message(error));
      }
    }
    busy = false;
  }
}

function formatFlop(raw: string): string {
  const value = BigInt(raw);
  const scale = 10n ** 18n;
  const whole = value / scale;
  const fraction = (value % scale).toString().padStart(18, '0').slice(0, 6).replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

function message(error: unknown): string {
  if (error && typeof error === 'object') {
    const processError = error as Error & { stderr?: unknown; stdout?: unknown; code?: unknown; signal?: unknown; killed?: unknown };
    const stdout = typeof processError.stdout === 'string' ? processError.stdout.trim() : '';
    const stderr = typeof processError.stderr === 'string' ? processError.stderr.trim() : '';
    for (const candidate of [stdout, stderr]) {
      const structured = extractCliError(candidate);
      if (structured?.message) {
        const code = structured.code ? `${structured.code}: ` : '';
        const next = structured.next ? ` Next: ${structured.next}` : '';
        const retryable = structured.retryable ? ' This error is retryable.' : '';
        const channel = structured.channel ? ` Channel: ${structured.channel}.` : '';
        const recovery = structured.recovery ? ` Recovery: ${structured.recovery}.` : '';
        return `${code}${structured.message}${channel}${recovery}${next}${retryable}`.slice(0, 1000);
      }
    }
    const output = stderr || stdout;
    if (output) {
      const sanitized = config.FLOP_KEY_PASSWORD
        ? output.replaceAll(config.FLOP_KEY_PASSWORD, '[redacted]')
        : output;
      const redacted = config.FLOP_TESTNET_BROKER_KEY
        ? sanitized.replaceAll(config.FLOP_TESTNET_BROKER_KEY, '[redacted]')
        : sanitized;
      return redacted.replace(/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[redacted]').slice(0, 1000);
    }
    if (processError.code === null || processError.code === 'null') {
      const signal = typeof processError.signal === 'string' ? ` by ${processError.signal}` : '';
      const killed = processError.killed === true ? ' was killed' : ' was interrupted';
      return `FLOP CLI process${killed}${signal}; it may have been terminated before returning its own error.`;
    }
    if (processError.code !== undefined) return `FLOP CLI exited with code ${String(processError.code)}.`;
    if (error instanceof Error) return error.message.slice(0, 1000);
  }
  return 'Unknown error';
}

function extractCliError(output: string): { code?: string; message?: string; next?: string; retryable?: boolean; channel?: string; recovery?: string; reason?: string; retryAfterSeconds?: number } | undefined {
  for (let start = output.indexOf('{'); start >= 0; start = output.indexOf('{', start + 1)) {
    let depth = 0;
    let quoted = false;
    let escaped = false;
    for (let end = start; end < output.length; end += 1) {
      const char = output[end];
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') quoted = false;
        continue;
      }
      if (char === '"') quoted = true;
      else if (char === '{') depth += 1;
      else if (char === '}') {
        depth -= 1;
        if (depth === 0) {
          try {
            const parsed = JSON.parse(output.slice(start, end + 1)) as { ok?: boolean; code?: string; message?: string; next?: string; retryable?: boolean; channel?: string; recovery?: string; reason?: string; retryAfterSeconds?: number };
            if (parsed.ok === false) return parsed;
          } catch {
            break;
          }
        }
      }
    }
  }
  return undefined;
}

bot.catch((error) => console.error('Telegram bot error:', error.message));
await resumeFaucetReconciliation();
await bot.start({
  onStart: async () => {
    console.log('FLOPPY Telegram bot started (network selected in Telegram).');
    void sendRecoveryScan(config.TELEGRAM_OWNER_ID);
    const readyFile = process.env.FLOPPY_RESTART_READY_FILE;
    const restartToken = process.env.FLOPPY_RESTART_TOKEN;
    if (!readyFile || !restartToken) return;
    await writeFile(readyFile, restartToken, { encoding: 'utf8', flag: 'wx' });
    delete process.env.FLOPPY_RESTART_READY_FILE;
    delete process.env.FLOPPY_RESTART_TOKEN;
    try {
      await bot.api.sendMessage(config.TELEGRAM_OWNER_ID, 'FLOPPY restarted successfully with the updated CLI/SDK. Send /start to select the network and route again, then retry the failed request; it was not automatically resubmitted.');
    } catch (error) {
      console.error(`Updated FLOPPY is running, but its restart confirmation could not be sent: ${message(error)}`);
    }
  },
});
