import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import { execFile } from 'node:child_process';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { parse } from 'dotenv';
import { discoverTestnetBrokerModels } from './broker.js';
import { inspectAgentIdentity } from './did.js';

const execFileAsync = promisify(execFile);
let terminal: ReadlineInterface | undefined;
let inputClosed = false;
let identityPathReady: string | undefined;
let baseConfigurationSaved = false;
const intentionallyClosedTerminals = new WeakSet<ReadlineInterface>();
const queuedAnswers: string[] = [];
const waitingAnswers: Array<{ resolve: (answer: string) => void; reject: (error: Error) => void }> = [];
async function main(): Promise<void> {
  console.log('FLOPPY terminal setup');
  console.log('Choose between the free, unscored Testnet broker route and paid, signed-offer Testnet inference.');

  const envText = await readFile('.env', 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const saved = parse(envText);
  const current = (name: string): string | undefined => {
    const value = process.env[name] ?? saved[name];
    return value?.trim() || undefined;
  };
  process.env.FLOP_RPC_URL = current('FLOP_RPC_URL') ?? 'wss://testnet.flop.network';
  process.env.FLOP_RPC_FALLBACK_URL = current('FLOP_RPC_FALLBACK_URL') ?? 'wss://testnet.flop.network';
  process.env.FLOP_RPC_TIMEOUT_MS = current('FLOP_RPC_TIMEOUT_MS') ?? '120000';
  const inferenceRoute = await askChoice(
    'Inference route',
    ['free', 'paid'] as const,
    current('FLOP_INFERENCE_ROUTE') === 'paid' || current('FLOP_INFERENCE_ROUTE') === 'miner' ? 'paid' : 'free',
    {
      free: 'uses a broker key; no wallet is needed; calls are unscored',
      paid: 'uses a wallet and confirms each spend before signed-offer inference',
    },
  );

  const botToken = await getBotToken(current('TELEGRAM_BOT_TOKEN'));
  const ownerIdCandidate = current('TELEGRAM_OWNER_ID');
  const ownerId = ownerIdCandidate && validTelegramOwnerId(ownerIdCandidate)
    ? ownerIdCandidate
    : await askValue('Your numeric Telegram user ID', undefined, (value) => validTelegramOwnerId(value)
      ? undefined
      : 'Enter a positive numeric Telegram user ID.');

  const brokerKey = inferenceRoute === 'free'
    ? await getBrokerKey(current('FLOP_TESTNET_BROKER_KEY'))
    : undefined;
  const brokerModels = brokerKey ? await discoverTestnetBrokerModels(brokerKey) : undefined;
  const configuredModel = current('FLOP_TESTNET_MODEL');
  const selectedModel = brokerModels
    ? brokerModels.includes(configuredModel ?? '') ? configuredModel : brokerModels[0]
    : undefined;
  if (brokerModels && !selectedModel) throw new Error('The Testnet broker catalog did not contain a selectable model.');
  if (selectedModel) {
    console.log(`Testnet broker model selected: ${selectedModel}${configuredModel === selectedModel ? ' (kept from .env)' : ' (first available in the broker catalog)'}`);
  }
  const cliEntry = current('FLOP_CLI_ENTRY') ?? join('node_modules', '@flop-labs', 'cli', 'dist', 'cli.js');

  let keystorePath: string | undefined;
  let keyPassword: string | undefined;
  let identity: Awaited<ReturnType<typeof inspectAgentIdentity>> | undefined;
  if (inferenceRoute === 'paid') {
    const defaultKeystorePath = current('FLOP_DID_KEYSTORE_PATH') ?? join('.data', 'agent-did.json');
    let walletPath = resolve(expandPath(defaultKeystorePath));
    const accountAction = await isRegularFile(walletPath) ? 'existing' : 'new';
    if (accountAction === 'new' && !(await pathDoesNotExist(walletPath))) {
      walletPath = await askValue(
        'New identity keystore path (the default path already exists)',
        join('.data', 'agent-did-2.json'),
        async (value) => await pathDoesNotExist(value)
          ? undefined
          : 'That path already exists; choose another path to avoid overwriting an account.',
      );
    }
    walletPath = resolve(expandPath(walletPath));
    const password = await getKeyPassword(current('FLOP_KEY_PASSWORD'));
    if (accountAction === 'new') {
      await generateKeystore(cliEntry, walletPath, password, 'ed25519');
      identityPathReady = walletPath;
      console.log(`Created encrypted Ed25519 agent identity: ${walletPath}`);
    } else {
      await inspectAgentIdentity(walletPath, password);
      await inspectKeystore(cliEntry, walletPath, password);
      identityPathReady = walletPath;
      console.log(`Using existing encrypted Ed25519 agent identity: ${walletPath}`);
    }
    identity = await inspectAgentIdentity(walletPath, password);
    keystorePath = walletPath;
    keyPassword = password;
    console.log(`Local agent DID ready: ${identity.did}`);
    console.log('The DID was derived from the local key; setup did not submit an on-chain registration transaction.');
    console.log(`Agent address: ${identity.address}`);
  }

  const paidMaxFlop = inferenceRoute === 'paid'
    ? await askValue('Default maximum paid Testnet escrow per request in FLOP (Telegram /infer can override this)', current('FLOP_DIRECT_MAX_FLOP') ?? '2', validateDirectEscrow)
    : undefined;
  const autoInferEnabled = inferenceRoute === 'paid'
    ? await askChoice(
      'Automatic wallet-paid inference',
      ['yes', 'no'] as const,
      current('FLOP_AUTO_INFER_ENABLED') === 'true' ? 'yes' : 'no',
      {
        yes: '3–5 random prompts daily, 08:00–22:00 machine-local time, up to 2 FLOP per run and 10 FLOP per day including estimated fees',
        no: 'only run inference when requested in Telegram',
      },
    ) === 'yes'
    : false;

  const envValues: Record<string, string> = {
    TELEGRAM_BOT_TOKEN: botToken,
    TELEGRAM_OWNER_ID: ownerId,
    FLOP_CLI_ENTRY: cliEntry,
    FLOP_RPC_URL: process.env.FLOP_RPC_URL ?? 'wss://testnet.flop.network',
    FLOP_RPC_FALLBACK_URL: process.env.FLOP_RPC_FALLBACK_URL ?? 'wss://testnet.flop.network',
    FLOP_RPC_TIMEOUT_MS: process.env.FLOP_RPC_TIMEOUT_MS ?? '120000',
    FLOP_INFERENCE_ROUTE: inferenceRoute,
    FLOP_AUTO_INFER_ENABLED: String(autoInferEnabled),
    ...(brokerKey ? { FLOP_TESTNET_BROKER_KEY: brokerKey, FLOP_TESTNET_MODEL: selectedModel! } : {}),
    ...(keystorePath && keyPassword && identity ? {
      FLOP_KEYSTORE_PATH: keystorePath,
      FLOP_DID_KEYSTORE_PATH: keystorePath,
      FLOP_DID: identity.did,
      FLOP_KEY_PASSWORD: keyPassword,
      FLOP_DIRECT_MAX_FLOP: paidMaxFlop!,
    } : {}),
  };

  await writeEnv(envText, envValues, [
    'FLOP_DIRECT_MODEL',
    'FLOP_DIRECT_AUTH_TOKEN_ENV',
    'FLOP_DIRECT_MINER_SS58',
    'FLOP_DIRECT_ENDPOINT',
  ]);
  baseConfigurationSaved = true;
  console.log(inferenceRoute === 'paid'
    ? 'Paid route settings and local identity saved. Keep the .env and .data directory private; the account secret is encrypted in the keystore.'
    : 'Free Testnet trial settings saved. No wallet or keystore was needed.');
  console.log('Setup complete. Start the bot with: npm run dev');
}

async function askValue(
  label: string,
  defaultValue: string | undefined,
  validate: (value: string) => string | undefined | Promise<string | undefined>,
  showDefault = true,
): Promise<string> {
  while (true) {
    const suffix = defaultValue && showDefault ? ` [${defaultValue}]` : '';
    const answer = (await ask(`${label}${suffix}: `)).trim() || defaultValue || '';
    const issue = await validate(answer);
    if (!issue) return answer;
    console.error(issue);
  }
}

async function getBrokerKey(existing: string | undefined): Promise<string> {
  if (existing) return existing;
  while (true) {
    const key = (await askSecret('Testnet broker key (input hidden): ')).trim();
    if (key) return key;
    console.error('A Testnet broker key is required for the free trial route.');
  }
}

function validateDirectEscrow(value: string): string | undefined {
  return /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value) && Number(value) > 0 && Number(value) <= 100
    ? undefined
    : 'Enter a decimal amount greater than 0 and no more than 100 FLOP.';
}

async function askChoice<T extends string>(
  label: string,
  values: readonly T[],
  defaultValue: T,
  descriptions?: Partial<Record<T, string>>,
): Promise<T> {
  const options = values.map((value) => descriptions?.[value] ? `${value} (${descriptions[value]})` : value).join(' / ');
  while (true) {
    const answer = (await ask(`${label} (${options}) [${defaultValue}]: `)).trim().toLowerCase() || defaultValue;
    if (values.includes(answer as T)) return answer as T;
    console.error(`Choose one of: ${values.join(', ')}.`);
  }
}

function ask(prompt: string): Promise<string> {
  process.stdout.write(prompt);
  const queued = queuedAnswers.shift();
  if (queued !== undefined) return Promise.resolve(queued);
  if (inputClosed) return Promise.reject(new Error('Terminal input closed before setup finished.'));

  if (!terminal) {
    const activeTerminal = createInterface({ input: process.stdin, output: process.stdout });
    terminal = activeTerminal;
    activeTerminal.on('line', (answer) => {
      const waiting = waitingAnswers.shift();
      if (waiting) waiting.resolve(answer);
      else queuedAnswers.push(answer);
    });
    activeTerminal.on('close', () => {
      if (!intentionallyClosedTerminals.has(activeTerminal)) inputClosed = true;
      if (terminal === activeTerminal) terminal = undefined;
      if (inputClosed) {
        while (waitingAnswers.length > 0) waitingAnswers.shift()?.reject(new Error('Terminal input closed before setup finished.'));
      }
    });
  }
  return new Promise((resolveAnswer, rejectAnswer) => waitingAnswers.push({ resolve: resolveAnswer, reject: rejectAnswer }));
}

function closeTerminal(): void {
  if (terminal) {
    intentionallyClosedTerminals.add(terminal);
    terminal.close();
  }
  terminal = undefined;
}

async function getBotToken(existing: string | undefined): Promise<string> {
  if (existing) return existing;
  while (true) {
    const token = (await askSecret('Telegram bot token from @BotFather (visible as you type): ', true)).trim();
    if (token) return token;
    console.error('A Telegram bot token is required.');
  }
}

async function getKeyPassword(existing: string | undefined): Promise<string> {
  if (existing) return existing;

  while (true) {
    const password = await askSecret('Keystore encryption password (minimum 6 characters, visible as you type): ', true);
    if (password.length < 6) {
      console.error('Use at least 6 characters for the keystore password.');
      continue;
    }
    return password;
  }
}

function askSecret(prompt: string, visible = false): Promise<string> {
  const input = process.stdin;
  if (!input.isTTY) return Promise.reject(new Error('A real terminal is required to enter secret values.'));
  if (visible) {
    closeTerminal();
    return ask(prompt);
  }
  if (typeof input.setRawMode !== 'function') return Promise.reject(new Error('This terminal cannot hide secret input.'));
  closeTerminal();

  return new Promise((resolvePassword, rejectPassword) => {
    let password = '';
    let finished = false;
    process.stdout.write(prompt);
    input.setEncoding('utf8');
    input.setRawMode(true);
    input.resume();

    const finish = (error?: Error): void => {
      if (finished) return;
      finished = true;
      input.off('data', onData);
      input.setRawMode(false);
      process.stdout.write('\n');
      if (error) rejectPassword(error);
      else resolvePassword(password);
    };

    const onData = (chunk: string | Buffer): void => {
      for (const character of chunk.toString()) {
        if (character === '\u0003' || character === '\u0004') {
          finish(new Error('Password entry cancelled.'));
          return;
        }
        if (character === '\r' || character === '\n') {
          finish();
          return;
        }
        if (character === '\u007f' || character === '\b') {
          password = password.slice(0, -1);
        } else if (character >= ' ') {
          password += character;
        }
      }
    };

    input.on('data', onData);
  });
}

function validTelegramOwnerId(value: string): boolean {
  return /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) > 0;
}

async function generateKeystore(cliEntry: string, outputPath: string, password: string, type: 'sr25519' | 'ed25519'): Promise<void> {
  const destination = expandPath(outputPath);
  await mkdir(dirname(destination), { recursive: true });
  await runCli(cliEntry, [
    'keys', 'generate',
    '--type', type,
    '--out', destination,
    '--password-env', 'FLOP_KEY_PASSWORD',
    '--json',
  ], password);
  if (!await isRegularFile(destination)) throw new Error('FLOP CLI did not create the requested keystore file.');
  await inspectKeystore(cliEntry, destination, password);
}

async function inspectKeystore(cliEntry: string, path: string, password: string): Promise<void> {
  const result = await runCli(cliEntry, ['keys', 'inspect', expandPath(path), '--json'], password);
  let metadata: { address?: unknown };
  try {
    metadata = JSON.parse(result.stdout) as { address?: unknown };
  } catch {
    throw new Error('FLOP CLI could not verify the keystore metadata.');
  }
  if (typeof metadata.address !== 'string' || !metadata.address) throw new Error('Keystore did not contain a public account address.');
}

async function runCli(
  cliEntry: string,
  args: string[],
  password?: string,
  timeout = 60_000,
): Promise<{ stdout: string; stderr: string }> {
  const entry = resolve(cliEntry);
  try {
    return await execFileAsync(process.execPath, [
      entry,
      '--rpc', process.env.FLOP_RPC_URL ?? 'wss://testnet.flop.network',
      '--rpc-timeout', process.env.FLOP_RPC_TIMEOUT_MS ?? '120000',
      ...args,
    ], {
      env: { ...process.env, ...(password ? { FLOP_KEY_PASSWORD: password } : {}) },
      windowsHide: true,
      timeout,
      maxBuffer: 1024 * 1024,
    });
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'unknown';
    const output = error && typeof error === 'object'
      ? ['stderr', 'stdout'].map((key) => {
        const value = Reflect.get(error, key);
        return typeof value === 'string' ? value.trim() : '';
      }).filter(Boolean).join('\n')
      : '';
    const safeOutput = output
      .replace(/flop_[A-Za-z0-9._~+/-]+=*/gi, '[redacted]')
      .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[redacted]')
      .replace(password ?? '', password ? '[redacted]' : '')
      .slice(0, 800);
    throw new Error(`FLOP CLI failed (exit ${code})${safeOutput ? `: ${safeOutput}` : '. Confirm dependencies are installed and the keystore password is correct.'}`);
  }
}

async function writeEnv(existingText: string, values: Record<string, string>, unset: string[] = []): Promise<void> {
  const lineEnding = existingText.includes('\r\n') ? '\r\n' : '\n';
  const unsetPatterns = unset.map((name) => new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`));
  const lines = existingText
    ? existingText.split(/\r?\n/).filter((line) => !unsetPatterns.some((pattern) => pattern.test(line)))
    : [];
  for (const [name, value] of Object.entries(values)) {
    const matcher = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`);
    const index = lines.findIndex((line) => matcher.test(line));
    const nextLine = `${name}=${JSON.stringify(value)}`;
    if (index >= 0) lines[index] = nextLine;
    else lines.push(nextLine);
  }
  await writeFile('.env', `${lines.filter((line, index) => index < lines.length - 1 || line !== '').join(lineEnding)}${lineEnding}`, {
    encoding: 'utf8',
    mode: 0o600,
  });
}

async function isRegularFile(path: string): Promise<boolean> {
  try {
    const info = await lstat(expandPath(path));
    return info.isFile() && !info.isSymbolicLink();
  } catch {
    return false;
  }
}

async function pathDoesNotExist(path: string): Promise<boolean> {
  try {
    await lstat(expandPath(path));
    return false;
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return true;
    throw error;
  }
}

function expandPath(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith(`~${process.platform === 'win32' ? '\\' : '/'}`)) return join(homedir(), path.slice(2));
  return isAbsolute(path) ? path : resolve(path);
}

main().catch((error: unknown) => {
  console.error(`Setup could not finish: ${error instanceof Error ? error.message : 'Unknown error.'}`);
  if (baseConfigurationSaved) {
    console.error('Base settings were saved. Rerun setup to change or complete route configuration.');
  } else if (identityPathReady) {
    console.error(`The identity keystore exists at ${identityPathReady}, but .env was not saved. Rerun setup to complete configuration.`);
  }
  process.exitCode = 1;
}).finally(closeTerminal);
