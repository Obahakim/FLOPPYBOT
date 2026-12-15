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
import { accountBalance, hasKeystore, networkStatus, quoteDirectMinerOpenFee, requestFaucet, runDirectMinerInference, selectFlopMeshTestnetMiner, selectTestnetMiner, walletAddress, type FeeQuotedTestnetMiner, type GatewayNetwork } from './flop.js';
import { inferenceStats, recordInferenceFinished, recordInferenceSettled, recordInferenceStarted, recordInferenceStuck, unsettledInferenceReports } from './usage.js';
import { getTodaySchedule, localDateKey, nextLocalMorning, randomPrompt, saveTodaySchedule, type AutoInferenceDay } from './auto-infer-scheduler.js';
import { FeeMultiplierSpikeError, formatFeeMultiplier, MAX_FEE_MULTIPLIER_RAW, selectHealthyTestnetRpc, selectTestnetRpcEndpoint } from './rpc-pool.js';
import { recoverExpiredTestnetChannels, scanExpiredTestnetChannels, type RecoveryRunResult } from './recovery.js';
import { awardWorkerPoints, awardWorkerPointsOnce, INFERENCE_ROLE, RECOVERY_ROLE, workerScoreSummary, withWalletTransactionLock } from './roles.js';

const bot = new Bot(config.TELEGRAM_BOT_TOKEN);
const execFileAsync = promisify(execFile);
let paused = false;
let busy = false;
let recoveryBusy = false;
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
const perAutoInferenceSpendCapFlop = '4';
const perAutoInferenceSpendCapRaw = 4_000_000_000_000_000_000n;
const autoInferenceFeeCeilingRaw = flopToRaw(config.FLOP_AUTO_INFER_MAX_FEE_MULTIPLIER.trim().replace(/x$/i, ''));
const paidFeeSafetyMarginPercent = 25n;
const paidFeeSafetyMarginDivisor = 100n;
const paidFeeExtraReserve = 20_000_000_000_000_000n;
const paidFeeIncreaseToleranceRaw = 500_000_000_000_000_000n;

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
  return config.FLOP_AUTO_INFER_ENABLED && setupComplete && !paused && !dependencyUpdateRunning && !dependenciesRequireRestart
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
    schedule.stopped = true;
    schedule.stoppedReason = 'unresolved';
    for (const job of schedule.jobs) if (job.status === 'pending') job.status = 'skipped';
    await saveTodaySchedule(schedule);
    await notifyAutoInference('A scheduled session was interrupted by a bot restart and may have reached the chain. It was not resubmitted. Automatic inference stopped for today; inspect the wallet and channel before retrying manually.');
    return;
  }
  if (schedule.stopped) {
    if (schedule.stoppedReason === 'schedule_migration') {
      if (announce) {
        await notifyAutoInference('Automatic inference is paused for today while the saved schedule is updated. The new schedule will use this machine’s local time starting tomorrow.');
      }
      const nextRun = nextLocalMorning();
      autoInferenceTimer = setTimeout(() => { void armAutoInference(); }, Math.max(1000, nextRun.getTime() - Date.now()));
      autoInferenceTimer.unref();
    }
    return;
  }

  const now = Date.now();
  let skippedMissedJobs = 0;
  for (const job of schedule.jobs) {
    if (job.status === 'pending' && Date.parse(job.at) <= now) {
      job.status = 'skipped';
      skippedMissedJobs += 1;
    }
  }
  if (skippedMissedJobs > 0) await saveTodaySchedule(schedule);

  const nextJobIndex = schedule.jobs.findIndex((job) => job.status === 'pending');
  if (nextJobIndex < 0) {
    schedule.jobs.push({ at: new Date(Date.now() + 1000).toISOString(), status: 'pending' });
    await saveTodaySchedule(schedule);
    autoInferenceTimer = setTimeout(() => { void runScheduledAutoInference(schedule.jobs.length - 1); }, 1000);
    autoInferenceTimer.unref();
    return;
  }

  if (announce) {
    const times = schedule.jobs.filter((job) => job.status === 'pending')
      .map((job) => new Date(job.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }));
    await notifyAutoInference(`Continuous automatic Testnet inference is enabled. ${times.length} run(s) remain in today's queue; each inference uses up to ${perAutoInferenceSpendCapFlop} FLOP escrow plus network fees. There is no daily spend cap.`);
  }

  const delay = Date.parse(schedule.jobs[nextJobIndex]!.at) - Date.now();
  autoInferenceTimer = setTimeout(() => { void runScheduledAutoInference(nextJobIndex); }, Math.max(1000, delay));
  autoInferenceTimer.unref();
}

async function runScheduledAutoInference(jobIndex: number, promptOverride?: string, feeOverrideRaw?: bigint): Promise<void> {
  autoInferenceTimer = undefined;
  if (!autoInferenceEligible() || busy || faucetBusy || pendingDirectRequest || pendingFaucetId || pendingFaucetRetry) {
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
  try {
    const feeSnapshot = await selectTestnetRpcEndpoint();
    if (feeSnapshot.feeMultiplierRaw > autoInferenceFeeCeilingRaw) {
      const deferMs = 15 * 60_000;
      job.at = new Date(Date.now() + deferMs).toISOString();
      await saveTodaySchedule(schedule);
      console.warn(`Scheduled inference deferred: fee multiplier ${formatFeeMultiplier(feeSnapshot.feeMultiplierRaw)} exceeds automatic ceiling ${config.FLOP_AUTO_INFER_MAX_FEE_MULTIPLIER}.`);
      busy = false;
      await armAutoInference();
      return;
    }
    const onChain = await scanExpiredTestnetChannels();
    address = await walletAddress();
    if (address !== onChain.wallet) throw new Error(`Inference signer ${address} does not match recovery signer ${onChain.wallet}.`);
    const openChannels = onChain.channels.filter(({ state }) => state === 'Open' || state === 'PendingAck');
    if (openChannels.length >= config.FLOP_MAX_OPEN_CHANNELS) {
      schedule.stopped = true;
      schedule.stoppedReason = 'unresolved';
      job.status = 'skipped';
      await saveTodaySchedule(schedule);
      await notifyAutoInference(`Automatic inference stopped at the ${config.FLOP_MAX_OPEN_CHANNELS} open-channel limit (${openChannels.length} currently open). Inspect or recover existing channels first.`);
      busy = false;
      return;
    }
    miner = await selectTestnetMiner(perAutoInferenceSpendCapFlop, perAutoInferenceSpendCapFlop, prompt);
    escrowRaw = flopToRaw(miner.maxFlop);
    const estimatedFeeRaw = BigInt(miner.estimatedOpenFeeRaw);
    const sessionSpendRaw = escrowRaw + estimatedFeeRaw;
    if (sessionSpendRaw > perAutoInferenceSpendCapRaw) {
      schedule.stopped = true;
      schedule.stoppedReason = 'session_cap';
      job.status = 'skipped';
      await saveTodaySchedule(schedule);
      await notifyAutoInference(`Automatic inference stopped for today: the selected escrow and estimated network fee exceed the ${perAutoInferenceSpendCapFlop} FLOP per-session all-in limit.`);
      busy = false;
      return;
    }
    balance = await accountBalance(address, 'testnet');
  } catch (error) {
    schedule.stopped = true;
    schedule.stoppedReason = 'balance_check_failed';
    job.status = 'skipped';
    await saveTodaySchedule(schedule);
    await notifyAutoInference(`Automatic inference stopped for today because wallet or offer-based miner selection failed: ${message(error)}`);
    busy = false;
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
      await notifyAutoInference(`Wallet balance is low (${rawToFlop(freeRaw)} FLOP). Automatically requesting a fresh Testnet faucet grant before continuing inference.`);
      const result = await requestFaucet(address, 'testnet', claimNonce);
      if (result.finalized !== true) {
        schedule.stopped = true;
        schedule.stoppedReason = 'unresolved';
        job.status = 'skipped';
        await saveTodaySchedule(schedule);
        await queueFaucetReconciliation(config.TELEGRAM_OWNER_ID, address, result.nonce?.toString() ?? claimNonce, 'testnet', 'Faucet response was not finalized.', 'unknown');
        faucetBusy = false;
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
      if (error instanceof FeeMultiplierSpikeError && config.TELEGRAM_OWNER_ID) {
        await askFeeMultiplierOverride({ chat: { id: config.TELEGRAM_OWNER_ID } } as Context, {
          kind: 'faucet', chatId: config.TELEGRAM_OWNER_ID, address, nonce: claimNonce, network: 'testnet',
          endpoint: error.endpoint, multiplierRaw: error.multiplierRaw.toString(), autoResume: { jobIndex, prompt },
        });
        return;
      }
      faucetBusy = false;
      const output = errorOutput(error);
      const nonce = extractFaucetNonce(output) ?? claimNonce;
      if (/FAUCET_OUTCOME_UNKNOWN|outcome unknown|processing/i.test(output) && config.TELEGRAM_OWNER_ID) {
        schedule.stopped = true;
        schedule.stoppedReason = 'unresolved';
        job.status = 'skipped';
        await saveTodaySchedule(schedule);
        await queueFaucetReconciliation(config.TELEGRAM_OWNER_ID, address, nonce, 'testnet', message(error), 'unknown');
      } else {
        schedule.stopped = true;
        schedule.stoppedReason = 'low_balance';
        job.status = 'skipped';
        await saveTodaySchedule(schedule);
        await notifyAutoInference(`Automatic faucet claim failed; inference is paused until the faucet result is checked or funds arrive. ${message(error)}`);
      }
    }
    return;
  }

  // Reserve the day's budget before starting. A crash or unknown result must not
  // cause the same paid session slot to be submitted twice after restart.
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
    await notifyAutoInference(`Scheduled paid Testnet inference starting via signed offer. Selected miner: ${miner.miner} via ${miner.source}. Escrow: ${miner.maxFlop} FLOP plus fees. Prompt: ${prompt}`);
    const result = await withWalletTransactionLock(() => runDirectMinerInference(prompt, miner, undefined, feeOverrideRaw));
    channel = result.channel;
    settleTx = result.settle_tx;
    outcome = settleTx ? 'settled' : 'pending';
    if (outcome === 'settled') await awardWorkerPoints(address, 'settled_inference', INFERENCE_ROLE, `Automated inference settled for ${miner.model}; channel ${channel ?? 'unknown'}.`);
    if (outcome === 'pending') {
      schedule.stopped = true;
      schedule.stoppedReason = 'unresolved';
    }
    await notifyAutoInference(`Scheduled paid Testnet inference ${outcome === 'settled' ? 'settled' : 'has an unresolved settlement; no retry will be submitted'} via signed offer.\n${result.reply?.slice(0, 1800) ?? 'No reply text returned.'}\nMiner: ${result.miner ?? miner.miner}${channel ? `\nChannel: ${channel}` : ''}${settleTx ? `\nSettlement: ${settleTx}` : ''}${outcome === 'pending' ? '\nAutomatic inference is stopped for today. Inspect the channel before retrying.' : ''}`);
  } catch (error) {
    failure = message(error);
    await awardWorkerPoints(address, /duplicate|already exists/i.test(failure) ? 'duplicate_channel' : 'failed_error', INFERENCE_ROLE, failure);
    if (error instanceof FeeMultiplierSpikeError) {
      schedule.spentRaw = (BigInt(schedule.spentRaw) - escrowRaw - feeEstimateRaw).toString();
      job.status = 'pending';
      preservePendingJob = true;
      await saveTodaySchedule(schedule);
      if (config.TELEGRAM_OWNER_ID) {
        await askFeeMultiplierOverride({ chat: { id: config.TELEGRAM_OWNER_ID } } as Context, {
          kind: 'auto', chatId: config.TELEGRAM_OWNER_ID, jobIndex, prompt,
          endpoint: error.endpoint, multiplierRaw: error.multiplierRaw.toString(),
        });
      }
      return;
    }
    if (/\bchannel\b\s*:?\s*0x[0-9a-f]{16,}/i.test(failure) || /outcome (?:is )?unknown|unconfirmed|inspect finalized channel/i.test(failure)) {
      outcome = 'pending';
      schedule.stopped = true;
      schedule.stoppedReason = 'unresolved';
    }
    const updateRequested = outcome !== 'pending' && await offerCliSdkUpdate(error);
    if (updateRequested) {
      schedule.stopped = true;
      schedule.stoppedReason = 'dependency_update_required';
    } else {
      await notifyAutoInference(`Scheduled wallet inference ${outcome === 'pending' ? 'may be unresolved; it will not be retried' : 'failed'}: ${failure}${outcome === 'pending' ? '\nAutomatic inference is stopped for today. Inspect the channel before retrying.' : ''}`);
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
    if (!preservePendingJob) job.status = 'finished';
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
  try {
    await bot.api.sendMessage(config.TELEGRAM_OWNER_ID, text.slice(0, 3900));
  } catch (error) {
    console.error(`Could not report automatic inference to Telegram: ${message(error)}`);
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
  return escrowRaw + feeEstimateRaw + marginRaw + paidFeeExtraReserve;
}

function insufficientPaidBalanceMessage(
  freeRaw: bigint,
  requiredRaw: bigint,
  escrow: string,
  feeEstimateRaw: bigint,
): string {
  return `Insufficient free Testnet balance: ${rawToFlop(freeRaw)} FLOP available; this session needs ${escrow} FLOP escrow, a live network-fee estimate of ${rawToFlop(feeEstimateRaw)} FLOP, and a 25% fee safety margin (at least ${rawToFlop(requiredRaw)} FLOP total). Short by ${rawToFlop(requiredRaw - freeRaw)} FLOP. No paid request was submitted. Fund the wallet, then check /balance before retrying.`;
}

function paidSpendDescription(miner: FeeQuotedTestnetMiner): string {
  const feeEstimateRaw = BigInt(miner.estimatedOpenFeeRaw);
  const requiredRaw = requiredPaidBalance(flopToRaw(miner.maxFlop), feeEstimateRaw);
  const escrowBufferRaw = flopToRaw(miner.maxFlop) - flopToRaw(miner.offerMinimumFlop);
  return `Offer minimum: ${miner.offerMinimumFlop} FLOP; selected escrow: ${miner.maxFlop} FLOP (${rawToFlop(escrowBufferRaw)} above minimum). Compute plan: ${miner.model}, ${miner.plannedPromptCharacters} prompt characters, at most ${miner.plannedMaxTokens} completion tokens, ${miner.plannedGn} planned G_n, covering ${rawToFlop(BigInt(miner.plannedWorkRaw))} FLOP at the finalized model price. Live network-fee estimate: ${rawToFlop(feeEstimateRaw)} FLOP; balance check includes a 25% fee safety margin and requires ${rawToFlop(requiredRaw)} FLOP free.`;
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
  await ctx.reply('Paused. Inference requests are disabled.');
});

bot.command('resume', async (ctx) => {
  paused = false;
  let autoStatus = '';
  if (config.FLOP_AUTO_INFER_ENABLED && setupComplete && inferenceRoute === 'paid') {
    try {
      const schedule = await getTodaySchedule();
      if (schedule.stoppedReason === 'low_balance'
        || schedule.stoppedReason === 'balance_check_failed'
        || schedule.stoppedReason === 'dependency_update_required') {
        schedule.stopped = false;
        delete schedule.stoppedReason;
        await saveTodaySchedule(schedule);
        autoStatus = ' Daily automatic inference is re-armed for its remaining time slots.';
      } else if (schedule.stopped) {
        autoStatus = ' The automatic schedule remains stopped for today because its previous outcome or limit needs attention.';
      }
    } catch (error) {
      autoStatus = ` Automatic inference could not resume: ${message(error)}`;
    }
  }
  await ctx.reply(`Resumed. Inference requests are enabled on FLOP ${inferenceNetwork}.${autoStatus}`);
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
    await ctx.reply(faucetResultMessage(result));
    faucetBusy = false;
  } catch (error) {
    if (error instanceof FeeMultiplierSpikeError && address && ctx.chat) {
      return askFeeMultiplierOverride(ctx, {
        kind: 'faucet', chatId: ctx.chat.id, address, nonce: requestNonce,
        network: selectedNetwork, endpoint: error.endpoint, multiplierRaw: error.multiplierRaw.toString(),
      });
    }
    const output = errorOutput(error);
    const cliError = extractCliError(output);
    const nonce = extractFaucetNonce(output) ?? requestNonce;
    const processError = error && typeof error === 'object'
      ? error as Error & { code?: unknown; signal?: unknown }
      : undefined;
    const interrupted = processError?.code === null || typeof processError?.signal === 'string';
    if (requestStarted && interrupted && address && ctx.chat) {
      await queueFaucetReconciliation(ctx.chat.id, address, nonce, selectedNetwork, message(error), 'unknown');
      return;
    }
    if (cliError?.code === 'FAUCET_OUTCOME_UNKNOWN' && nonce && address && ctx.chat) {
      await queueFaucetReconciliation(ctx.chat.id, address, nonce, selectedNetwork, message(error), 'unknown');
    } else if (isQueueFullRefusal(cliError, output) && address && ctx.chat) {
      const suppliedNextNonce = extractNextFaucetNonce(cliError, output);
      const nextNonce = suppliedNextNonce
        ? freshFaucetRetryNonce(requestNonce, suppliedNextNonce)
        : undefined;
      if (nextNonce) {
        await queueFaucetReconciliation(ctx.chat.id, address, nextNonce, selectedNetwork, message(error), 'refused', extractFaucetRetryDelay(cliError, output));
      } else {
        await ctx.reply(`Faucet claim failed safely, but the response did not include a usable fresh nonce. Nothing was retried.\n${message(error)}`);
        faucetBusy = false;
      }
    } else if (await offerCliSdkUpdate(error)) {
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
  await ctx.reply('Approved. Every 20 seconds I’ll submit a new faucet request with a fresh, higher nonce. I’ll use a higher nonce supplied by the CLI when available, and will not reuse a nonce after a confirmed queue-full refusal. If the CLI reports an unknown/processing outcome, I’ll reconcile that same request instead of submitting another. Send `/faucet stop` at any time to cancel.');
});

async function queueFaucetReconciliation(chatId: number, address: string, nonce: string, network: GatewayNetwork, detail: string, mode: 'unknown' | 'refused', delaySeconds = 300): Promise<void> {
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
    keepTrying: false,
    awaitingApproval: false,
    timer,
  };
  await persistFaucetRetry(pendingFaucetRetry);
  const notice = mode === 'unknown'
    ? `${network} faucet result is unknown. I will reconcile the same claim in 5 minutes using nonce ${nonce} and the configured local keystore, for up to 10 attempts.`
    : `${network} faucet queue is full; the CLI confirmed nothing was paid. I will submit a new request in ${delay} second(s) using fresh nonce ${nonce}, for up to 10 retries.`;
  await bot.api.sendMessage(chatId, `${notice}${mode === 'refused' ? ' If the queue is still full after 10 retries, I will ask before continuing in the background.' : ''}\n${detail}`);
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
    `The faucet queue is still full after 10 retries. The last response confirmed nothing was paid. Continue sending a new faucet request every 20 seconds, each with a fresh higher nonce? I will use a higher nonce supplied by the CLI when available and will not reuse a nonce after a confirmed queue-full refusal.${detail ? `\n${detail}` : ''}`,
    {
      reply_markup: new InlineKeyboard()
        .text('Approve continued retries', `faucet:continue:approve:${pending.id}`)
        .text('Stop retries', `faucet:continue:cancel:${pending.id}`),
    },
  );
}

async function reconcileFaucet(chatId: number, id: string, feeOverrideMultiplierRaw?: bigint): Promise<void> {
  let pending = pendingFaucetRetry;
  if (!pending || pending.id !== id) return;
  pending.attempts += 1;
  await persistFaucetRetry(pending);
  pending.requestInProgress = true;
  try {
    const result = await requestFaucet(pending.address, pending.network, pending.nonce, feeOverrideMultiplierRaw);
    if (pendingFaucetRetry?.id === id) {
      pendingFaucetRetry = undefined;
      await clearPersistedFaucetRetry();
      faucetBusy = false;
    }
    await bot.api.sendMessage(chatId, faucetResultMessage(result));
  } catch (error) {
    if (pendingFaucetRetry?.id !== id) return;
    pending = pendingFaucetRetry;
    pending.requestInProgress = false;
    if (error instanceof FeeMultiplierSpikeError) {
      const awaitingFeeApproval: PendingFaucetRetry = {
        ...pending,
        keepTrying: false,
        awaitingApproval: false,
        timer: undefined,
      };
      pendingFaucetRetry = awaitingFeeApproval;
      await persistFaucetRetry(awaitingFeeApproval);
      const feeApprovalId = randomUUID();
      pendingFeeOverride = {
        id: feeApprovalId,
        kind: 'faucet',
        chatId,
        address: awaitingFeeApproval.address,
        nonce: awaitingFeeApproval.nonce,
        network: awaitingFeeApproval.network,
        endpoint: error.endpoint,
        multiplierRaw: error.multiplierRaw.toString(),
        retry: awaitingFeeApproval,
      };
      await bot.api.sendMessage(chatId, feeSpikeMessage(error.endpoint, error.multiplierRaw), {
        reply_markup: feeSpikeKeyboard(feeApprovalId),
      });
      return;
    }
    const cliError = extractCliError(errorOutput(error));
    const output = errorOutput(error);
    if (cliError?.code === 'FAUCET_OUTCOME_UNKNOWN') {
      if (pending.mode === 'unknown' && pending.attempts >= 10) {
        const keepTrying = pending.keepTrying;
        pendingFaucetRetry = undefined;
        faucetBusy = false;
        await clearPersistedFaucetRetry();
        await bot.api.sendMessage(chatId, `Faucet outcome is still unknown after 10 reconciliation attempts. ${keepTrying ? 'Automatic requests have stopped; do not make a new claim until you check the wallet balance and transaction status.' : 'Automatic retries have stopped.'}\n${message(error)}`);
        return;
      }
      const timer = setTimeout(() => { void reconcileFaucet(chatId, id); }, 5 * 60 * 1000);
      pendingFaucetRetry = { ...pending, attempts: pending.mode === 'unknown' ? pending.attempts : 0, mode: 'unknown', delaySeconds: 300, timer };
      await persistFaucetRetry(pendingFaucetRetry);
      await bot.api.sendMessage(chatId,
        `Faucet claim is still unresolved. I will reconcile this same request with the same nonce in 5 minutes; no new claim will be submitted while its outcome is unknown.\n${message(error)}`,
      );
      return;
    }
    if (
      cliError?.code === 'FAUCET_UNAVAILABLE'
      && pending.keepTrying
      && /before any claim was sent/i.test(output)
    ) {
      const retryNonce = freshFaucetRetryNonce(pending.nonce, pending.nonce);
      if (!retryNonce) {
        await stopFaucetContinuation();
        await bot.api.sendMessage(chatId, `The faucet limits check failed before any claim was sent, and no higher nonce is available. I stopped without reusing the nonce.\n${message(error)}`);
        return;
      }
      const retry: PendingFaucetRetry = {
        ...pending,
        nonce: retryNonce,
        mode: 'refused',
        awaitingApproval: false,
        requestInProgress: false,
        delaySeconds: 20,
        timer: undefined,
      };
      pendingFaucetRetry = retry;
      await persistFaucetRetry(retry);
      scheduleFaucetRetry(retry, 20);
      await bot.api.sendMessage(
        chatId,
        `The faucet limits check failed before any claim was sent. I will submit a new claim with fresh nonce ${retry.nonce} in 20 seconds; the previous claim was never sent.\n${message(error)}`,
      );
      return;
    }
    if (isQueueFullRefusal(cliError, output)) {
      const suppliedNextNonce = extractNextFaucetNonce(cliError, output);
      const nextNonce = suppliedNextNonce
        ? freshFaucetRetryNonce(pending.nonce, suppliedNextNonce)
        : undefined;
      if (!nextNonce) {
        await stopFaucetContinuation();
        await bot.api.sendMessage(chatId, `Faucet confirmed the request was refused because the queue is full, but no usable fresh nonce is available. I stopped without reusing a nonce.\n${message(error)}`);
        return;
      }

      const nextAttempt: PendingFaucetRetry = {
        ...pending,
        nonce: nextNonce,
        mode: 'refused',
        awaitingApproval: false,
        requestInProgress: false,
        timer: undefined,
      };
      if (nextAttempt.stopRequested) {
        await stopFaucetContinuation();
        await bot.api.sendMessage(chatId, `Background retries stopped. The faucet confirmed nothing was paid, and I did not submit the next fresh nonce.\n${message(error)}`);
        return;
      }
      if (nextAttempt.keepTrying) {
        pendingFaucetRetry = nextAttempt;
        if (nextAttempt.attempts % 5 === 0) {
          await bot.api.sendMessage(chatId, `Background faucet retries are still queue-refused (attempt ${nextAttempt.attempts}). Nothing was paid; the next new request will use fresh nonce ${nextNonce} in 20 seconds.\n${message(error)}`);
        }
        await persistFaucetRetry(nextAttempt);
        scheduleFaucetRetry(nextAttempt, 20);
        return;
      }
      if (nextAttempt.attempts >= 10) {
        pendingFaucetRetry = nextAttempt;
        await askToContinueFaucetRetries(nextAttempt, message(error));
        return;
      }
      const delay = Math.max(1, Math.min(extractFaucetRetryDelay(cliError, output), 3600));
      nextAttempt.delaySeconds = delay;
      pendingFaucetRetry = nextAttempt;
      await persistFaucetRetry(nextAttempt);
      scheduleFaucetRetry(nextAttempt, delay);
      await bot.api.sendMessage(chatId, `Faucet queue is still full (retry ${nextAttempt.attempts} of 10). Nothing was paid. I will submit a new request using fresh nonce ${nextNonce} in ${delay} second(s).\n${message(error)}`);
      return;
    }
    pendingFaucetRetry = undefined;
    await clearPersistedFaucetRetry();
    faucetBusy = false;
    await bot.api.sendMessage(chatId, `Faucet reconciliation stopped: ${message(error)}\nNo new nonce was generated. Check this result before starting another claim.`);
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
    if ((mode === 'unknown' && saved.attempts >= 10) || (awaitingApproval && (keepTrying || mode !== 'refused'))) {
      throw new Error('Saved faucet continuation state is inconsistent.');
    }
    faucetBusy = true;
    const delaySeconds = awaitingApproval ? 0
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
      keepTrying,
      awaitingApproval,
      stopRequested: saved.stopRequested === true,
    };
    pendingFaucetRetry = restored;
    if (awaitingApproval) {
      await sendFaucetContinuationApproval(restored, 'The bot restarted before you responded.');
      console.log(`Restored faucet continuation approval prompt for ${savedNetwork}.`);
      return;
    }
    scheduleFaucetRetry(restored, delaySeconds);
    console.log(keepTrying
      ? `Resuming approved faucet retries on ${savedNetwork} with the next supplied nonce ${saved.nonce}.`
      : `Resuming unresolved ${savedNetwork} faucet reconciliation with the same nonce ${saved.nonce}.`);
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

function extractFaucetNonce(output: string): string | undefined {
  const structured = extractCliError(output) as ({ nonce?: unknown } & ReturnType<typeof extractCliError>) | undefined;
  if (typeof structured?.nonce === 'number' && Number.isSafeInteger(structured.nonce)) return String(structured.nonce);
  if (typeof structured?.nonce === 'string' && /^\d+$/.test(structured.nonce)) return structured.nonce;
  const match = output.match(/\bnonce\s*[:=]?\s*(\d{10,})/i);
  return match?.[1];
}

function isQueueFullRefusal(cliError: ReturnType<typeof extractCliError>, output: string): boolean {
  if (cliError?.code !== 'FAUCET_REFUSED' || cliError.retryable !== true) return false;
  const reason = (cliError as typeof cliError & { reason?: unknown })?.reason;
  return reason === 'faucet_busy' || /reason\s+faucet_busy/i.test(output);
}

function extractNextFaucetNonce(cliError: ReturnType<typeof extractCliError>, output: string): string | undefined {
  const next = cliError?.next;
  const match = (typeof next === 'string' ? next : '').match(/--nonce\s+["']?(\d{10,})/i)
    ?? output.match(/Next:\s*[^\r\n]*?--nonce\s+["']?(\d{10,})/i);
  return match?.[1];
}

function freshFaucetRetryNonce(currentNonce: string, suggestedNonce: string): string | undefined {
  if (!/^\d+$/.test(currentNonce) || !/^\d+$/.test(suggestedNonce)) return undefined;
  const current = BigInt(currentNonce);
  const suggested = BigInt(suggestedNonce);
  const next = (suggested > current ? suggested : current + 1n).toString();
  return next.length <= 19 ? next : undefined;
}

function extractFaucetRetryDelay(cliError: ReturnType<typeof extractCliError>, output: string): number {
  const raw = (cliError as typeof cliError & { retryAfterSeconds?: unknown })?.retryAfterSeconds;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return Math.ceil(raw);
  const match = output.match(/retry\s+(?:after|in)\s+(\d+)\s*(?:s|sec(?:ond)?s?)?/i);
  return match ? Number(match[1]) : 1;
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
  if (recoveryBusy || busy) {
    await bot.api.sendMessage(chatId, 'FLOPPY is handling another paid or recovery transaction. Run /recover again shortly.');
    return;
  }
  recoveryBusy = true;
  try {
    const result = await withWalletTransactionLock(() => recoverExpiredTestnetChannels(
      channelIds,
      approvedMultiplierRaw === undefined ? undefined : BigInt(approvedMultiplierRaw),
    ));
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
  } finally {
    recoveryBusy = false;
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
    prompt = requestPrompt.trim();
  }
  if (!prompt) return ctx.reply('Usage: /infer <prompt>');
  if (prompt.length > 1500) return ctx.reply('Prompt is too long (limit: 1,500 characters).');
  if (paused) return ctx.reply('FLOPPY is paused. Use /resume first.');
  if (busy || recoveryBusy) return ctx.reply('FLOPPY is handling another paid or recovery transaction. Try again shortly.');

  if (inferenceRoute === 'paid') {
    if (!(await hasKeystore())) {
      return ctx.reply('Paid inference requires a wallet. Run `npm run setup` and select the paid route to configure one.');
    }
    busy = true;
    try {
      const miner = await selectFlopMeshTestnetMiner(escrowMaximum, prompt);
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
        return ctx.reply(insufficientPaidBalanceMessage(freeRaw, requiredRaw, miner.maxFlop, BigInt(miner.estimatedOpenFeeRaw)));
      }
      const id = randomUUID();
      pendingDirectRequest = { id, prompt, miner };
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
  await ctx.answerCallbackQuery({ text: 'Checking live RPC health and fee multiplier.' });
  await ctx.editMessageReplyMarkup();

  const current = await selectTestnetRpcEndpoint();
  if (current.feeMultiplierRaw > MAX_FEE_MULTIPLIER_RAW) {
    return askFeeMultiplierOverride(ctx, {
      kind: 'direct', chatId: ctx.chat!.id, request: pending,
      endpoint: current.endpoint, multiplierRaw: current.feeMultiplierRaw.toString(),
    });
  }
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
    else if (pending.kind === 'auto') {
      const schedule = await getTodaySchedule();
      const job = schedule.jobs[pending.jobIndex];
      if (job?.status === 'pending') job.at = new Date(Date.now() + 5 * 60 * 1000).toISOString();
      await saveTodaySchedule(schedule);
      await armAutoInference();
    } else if (pending.autoResume) {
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

  await ctx.answerCallbackQuery({ text: 'Rechecking current finalized RPC fee conditions.' });
  const current = await selectTestnetRpcEndpoint();
  const approvedRaw = BigInt(pending.multiplierRaw);
  if (current.feeMultiplierRaw > approvedRaw) {
    pendingFeeOverride = undefined;
    await ctx.editMessageReplyMarkup();
    return askFeeMultiplierOverride(ctx, {
      ...pending,
      id: randomUUID(),
      endpoint: current.endpoint,
      multiplierRaw: current.feeMultiplierRaw.toString(),
    });
  }
  pendingFeeOverride = undefined;
  await ctx.editMessageReplyMarkup();
  if (pending.kind === 'direct') {
    await runManualPaidInference(
      ctx,
      pending.request,
      current.endpoint,
      current.feeMultiplierRaw > MAX_FEE_MULTIPLIER_RAW ? approvedRaw : undefined,
    );
    return;
  }
  if (pending.kind === 'auto') {
    await ctx.reply('Proceeding with the scheduled inference using the approved fee multiplier ceiling.');
    await runScheduledAutoInference(
      pending.jobIndex,
      pending.prompt,
      current.feeMultiplierRaw > MAX_FEE_MULTIPLIER_RAW ? approvedRaw : undefined,
    );
    return;
  }
  if (pending.retry) {
    pendingFaucetRetry = pending.retry;
    await persistFaucetRetry(pending.retry);
    await reconcileFaucet(pending.chatId, pending.retry.id, approvedRaw);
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
  ctx: Context,
  pending: NewFeeOverride,
): Promise<void> {
  const id = pending.id ?? randomUUID();
  pendingFeeOverride = { ...pending, id } as PendingFeeOverride;
  const multiplierRaw = BigInt(pending.multiplierRaw);
  await ctx.reply(feeSpikeMessage(pending.endpoint, multiplierRaw), { reply_markup: feeSpikeKeyboard(id) });
}

function feeSpikeMessage(endpoint: string, multiplierRaw: bigint): string {
  return `Chain fees are spiking. Active RPC: ${endpoint}. Current multiplier: ${formatFeeMultiplier(multiplierRaw)}, above the 50x ceiling. No extrinsic was submitted, no channel was opened, and 0 FLOP has been escrowed. Do you want to force this transaction through anyway, or cancel and wait for congestion to clear?`;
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
    const feeEstimateRaw = await quoteDirectMinerOpenFee(pending.miner, rpcEndpoint);
    const confirmedFeeRaw = BigInt(pending.miner.estimatedOpenFeeRaw);
    if (feeEstimateRaw > confirmedFeeRaw + paidFeeIncreaseToleranceRaw) {
      const increaseRaw = feeEstimateRaw - confirmedFeeRaw;
      await ctx.reply(`The live network-fee estimate increased by ${rawToFlop(increaseRaw)} FLOP (from ${rawToFlop(confirmedFeeRaw)} to ${rawToFlop(feeEstimateRaw)}), above the 0.5 FLOP tolerance. No transaction was submitted. Send /infer again to review the updated spend estimate.`);
      return;
    }
    const miner = { ...pending.miner, estimatedOpenFeeRaw: feeEstimateRaw.toString() };
    const { freeRaw, requiredRaw } = await paidInferenceBalance(miner);
    if (freeRaw < requiredRaw) {
      await ctx.reply(insufficientPaidBalanceMessage(freeRaw, requiredRaw, miner.maxFlop, feeEstimateRaw));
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
    const result = await withWalletTransactionLock(() => runDirectMinerInference(pending.prompt, miner, rpcEndpoint, feeOverrideRaw));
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
    if (!(error instanceof FeeMultiplierSpikeError)) {
      if (scoringWallet) await awardWorkerPoints(scoringWallet, /duplicate|already exists/i.test(failure) ? 'duplicate_channel' : 'failed_error', INFERENCE_ROLE, failure);
    }
    if (error instanceof FeeMultiplierSpikeError && ctx.chat) {
      pendingFeeOverride = undefined;
      await askFeeMultiplierOverride(ctx, {
        kind: 'direct', chatId: ctx.chat.id, request: pending,
        endpoint: error.endpoint, multiplierRaw: error.multiplierRaw.toString(),
      });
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
    if (pendingFeeOverride?.kind !== 'direct') busy = false;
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
