import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import { execFile } from 'node:child_process';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { parse } from 'dotenv';
import { inspectAgentIdentity } from './did.js';
import { pickTestnetMiner } from './miner-picker.js';

const execFileAsync = promisify(execFile);
let terminal: ReadlineInterface | undefined;
let inputClosed = false;
let identityPathReady: string | undefined;
let baseConfigurationSaved = false;
const intentionallyClosedTerminals = new WeakSet<ReadlineInterface>();
const queuedAnswers: string[] = [];
const waitingAnswers: Array<{ resolve: (answer: string) => void; reject: (error: Error) => void }> = [];
const testnetGateway = 'https://gateway.testnet.flop.network';
type Credential = { gateway: string; key: string; model: string };

async function main(): Promise<void> {
  console.log('FLOPPY terminal setup');
  console.log('Choose an inference route. Gateway uses a gateway credential; Direct Miner uses a configured miner and wallet.');

  const envText = await readFile('.env', 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const saved = parse(envText);
  const current = (name: string): string | undefined => {
    const value = process.env[name] ?? saved[name];
    return value?.trim() || undefined;
  };
  process.env.FLOP_RPC_TIMEOUT_MS = current('FLOP_RPC_TIMEOUT_MS') ?? '30000';

  const inferenceRoute = await askChoice(
    'Inference route',
    ['gateway', 'miner'] as const,
    current('FLOP_INFERENCE_ROUTE') === 'miner' ? 'miner' : 'gateway',
    {
      gateway: 'requires an already-issued gateway credential; this setup validates Testnet credentials',
      miner: 'direct session to a reachable miner; no gateway credential enrollment',
    },
  );

  const gateway = normalizeGateway(current('FLOP_GATEWAY_URL') ?? testnetGateway);
  const gatewayIssue = validateGatewayInput(gateway);
  if (gatewayIssue) throw new Error(gatewayIssue);

  let credentialPath = current('FLOP_TESTNET_GATEWAY_CREDENTIAL_PATH')
    ?? current('FLOP_GATEWAY_CREDENTIAL_PATH')
    ?? join(homedir(), '.flop', 'testnet-wallet-agent-key.json');

  const botToken = await getBotToken(current('TELEGRAM_BOT_TOKEN'));
  const ownerIdCandidate = current('TELEGRAM_OWNER_ID');
  const ownerId = ownerIdCandidate && validTelegramOwnerId(ownerIdCandidate)
    ? ownerIdCandidate
    : await askValue('Your numeric Telegram user ID', undefined, (value) => validTelegramOwnerId(value)
      ? undefined
      : 'Enter a positive numeric Telegram user ID.');

  const defaultKeystorePath = current('FLOP_DID_KEYSTORE_PATH') ?? join('.data', 'agent-did.json');
  let keystorePath = resolve(expandPath(defaultKeystorePath));
  const accountAction = await isRegularFile(keystorePath) ? 'existing' : 'new';
  if (accountAction === 'new' && !(await pathDoesNotExist(keystorePath))) {
    keystorePath = await askValue(
      'New identity keystore path (the default path already exists)',
      join('.data', 'agent-did-2.json'),
      async (value) => await pathDoesNotExist(value)
        ? undefined
        : 'That path already exists; choose another path to avoid overwriting an account.',
    );
  }
  keystorePath = resolve(expandPath(keystorePath));

  const keyPassword = await getKeyPassword(current('FLOP_KEY_PASSWORD'));
  const cliEntry = current('FLOP_CLI_ENTRY') ?? join('node_modules', '@flop-labs', 'cli', 'dist', 'cli.js');
  const gatewayMaxCost = current('FLOP_GATEWAY_MAX_COST') ?? '0.25';
  const directConfig = inferenceRoute === 'miner' ? await askDirectMinerSettings(current) : undefined;
  const autoInferEnabled = inferenceRoute === 'miner'
    ? await askChoice(
      'Automatic wallet-paid inference',
      ['yes', 'no'] as const,
      current('FLOP_AUTO_INFER_ENABLED') === 'true' ? 'yes' : 'no',
      {
        yes: '3–5 random prompts daily, 08:00–22:00 Africa/Lagos, up to 17.5 FLOP escrow per day plus fees',
        no: 'only run inference when requested in Telegram',
      },
    ) === 'yes'
    : false;

  if (accountAction === 'new') {
    await generateKeystore(cliEntry, keystorePath, keyPassword, 'ed25519');
    identityPathReady = keystorePath;
    console.log(`Created encrypted Ed25519 agent identity: ${keystorePath}`);
  } else {
    await inspectAgentIdentity(keystorePath, keyPassword);
    await inspectKeystore(cliEntry, keystorePath, keyPassword);
    identityPathReady = keystorePath;
    console.log(`Using existing encrypted Ed25519 agent identity: ${keystorePath}`);
  }
  const identity = await inspectAgentIdentity(keystorePath, keyPassword);
  console.log(`Local agent DID ready: ${identity.did}`);
  console.log('The DID was derived from the local key; setup did not submit an on-chain registration transaction.');
  console.log(`Agent address: ${identity.address}`);

  const envValues: Record<string, string> = {
    TELEGRAM_BOT_TOKEN: botToken,
    TELEGRAM_OWNER_ID: ownerId,
    FLOP_CLI_ENTRY: cliEntry,
    FLOP_KEYSTORE_PATH: keystorePath,
    FLOP_DID_KEYSTORE_PATH: keystorePath,
    FLOP_DID: identity.did,
    FLOP_KEY_PASSWORD: keyPassword,
    FLOP_GATEWAY_MAX_COST: gatewayMaxCost,
    FLOP_GATEWAY_URL: gateway,
    FLOP_INFERENCE_ROUTE: inferenceRoute,
    ...(inferenceRoute === 'miner' ? { FLOP_AUTO_INFER_ENABLED: String(autoInferEnabled) } : {}),
  };
  if (directConfig) Object.assign(envValues, directConfig);

  await writeEnv(envText, envValues);
  baseConfigurationSaved = true;
  console.log('Local identity and route settings saved to .env before checking remote services.');

  if (inferenceRoute === 'gateway') {
    const credentialExists = await isRegularFile(credentialPath);
    let credentialSource: 'enroll' | 'file' | 'skip' = credentialExists ? 'file' : 'skip';
    if (!credentialExists) {
      credentialSource = await askChoice(
        'Gateway credential is missing',
        ['enroll', 'file', 'skip'] as const,
        'skip',
        {
          enroll: 'request or reuse a credential through the FLOP CLI',
          file: 'use a credential file you already have',
          skip: 'finish local setup and configure gateway access later',
        },
      );
    }

    if (credentialSource === 'enroll') {
      try {
        credentialPath = await enrollGatewayCredential(cliEntry);
      } catch (error) {
        credentialSource = 'skip';
        console.error(`Gateway enrollment failed: ${error instanceof Error ? error.message : 'Unknown enrollment error.'}`);
        console.log('Continuing with local setup. Gateway inference remains unavailable until a valid credential is configured.');
      }
    } else if (credentialSource === 'file' && !credentialExists) {
      credentialPath = await askValue(
        'Path to your local Testnet gateway credential file',
        undefined,
        async (value) => await isRegularFile(value) ? undefined : 'No regular credential file exists at that path.',
      );
      credentialPath = resolve(expandPath(credentialPath));
    }

    if (credentialSource !== 'skip') {
      const credential = await readCredential(credentialPath, gateway);
      await verifyGateway(gateway, credential);
      envValues.FLOP_TESTNET_GATEWAY_CREDENTIAL_PATH = credentialPath;
      console.log(`Gateway verified: ${gateway} (${credential.model})`);
    } else {
      delete envValues.FLOP_TESTNET_GATEWAY_CREDENTIAL_PATH;
      console.log('Gateway credential setup skipped. The bot and local DID are configured; Gateway inference needs a valid credential.');
    }
  } else {
    console.log('Direct Miner route selected. Gateway credential setup was skipped.');
  }

  await writeEnv(envText, envValues, inferenceRoute === 'gateway' && !envValues.FLOP_TESTNET_GATEWAY_CREDENTIAL_PATH
    ? ['FLOP_TESTNET_GATEWAY_CREDENTIAL_PATH', 'FLOP_GATEWAY_CREDENTIAL_PATH']
    : []);
  console.log(`Configured agent identity: ${identity.did}`);
  console.log('Telegram faucet confirmation signs locally with the encrypted identity keystore.');
  console.log('.env saved. Keep it and the .data directory private; the account secret is encrypted in the keystore.');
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

async function askDirectMinerSettings(current: (name: string) => string | undefined): Promise<Record<string, string>> {
  const savedMiner = current('FLOP_DIRECT_MINER_SS58');
  const savedModel = current('FLOP_DIRECT_MODEL');
  const savedEndpoint = current('FLOP_DIRECT_ENDPOINT');
  const hasConfiguredMiner = Boolean(savedMiner && savedModel && savedEndpoint);
  const choice = await askChoice(
    'Direct Miner selection',
    ['configured', 'new'] as const,
    hasConfiguredMiner ? 'configured' : 'new',
    {
      configured: hasConfiguredMiner ? 'reuse the miner saved in .env' : 'no complete miner is saved in .env',
      new: 'pick an available Testnet miner for qwen/qwen3-8b',
    },
  );

  let miner: string;
  let model: string;
  let endpoint: string;
  let maxFlop: string;
  let authTokenEnv = current('FLOP_DIRECT_AUTH_TOKEN_ENV');
  if (choice === 'new') {
    const picked = await pickTestnetMiner();
    miner = picked.miner;
    model = picked.model;
    endpoint = picked.endpoint;
    maxFlop = picked.maxFlop;
    // Do not carry a bearer-token environment variable from a different miner.
    authTokenEnv = undefined;
    console.log(`Selected Testnet miner ${miner} (${model}) at ${endpoint}; escrow ${maxFlop} FLOP.`);
  } else {
    miner = await askValue(
      'Direct Miner SS58 account',
      savedMiner,
      (value) => /^[1-9A-HJ-NP-Za-km-z]{32,50}$/.test(value)
        ? undefined
        : 'Enter the miner public SS58 account supplied by the miner operator.',
    );
    model = await askValue(
      'Exact registered model slug',
      savedModel,
      (value) => value.length >= 3 && value.length <= 200
        ? undefined
        : 'Enter the exact model slug supplied by the miner operator.',
    );
    endpoint = await askValue(
      'Miner session endpoint',
      savedEndpoint,
      validateDirectEndpoint,
    );
    maxFlop = await askValue(
      'Maximum direct session escrow in FLOP',
      current('FLOP_DIRECT_MAX_FLOP') ?? '3.5',
      validateDirectEscrow,
    );
  }
  return {
    FLOP_DIRECT_MINER_SS58: miner,
    FLOP_DIRECT_MODEL: model,
    FLOP_DIRECT_ENDPOINT: endpoint,
    FLOP_DIRECT_MAX_FLOP: maxFlop,
    ...(choice === 'new' ? { FLOP_DIRECT_AUTH_TOKEN_ENV: '' } : {}),
    ...(authTokenEnv ? { FLOP_DIRECT_AUTH_TOKEN_ENV: authTokenEnv } : {}),
  };
}

function validateDirectEscrow(value: string): string | undefined {
  return /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value) && Number(value) > 0 && Number(value) <= 100
    ? undefined
    : 'Enter a decimal amount greater than 0 and no more than 100 FLOP.';
}

function validateDirectEndpoint(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '::1'].includes(url.hostname))) {
      return 'Miner endpoints must use HTTPS (HTTP is allowed only for a loopback endpoint).';
    }
    if (url.username || url.password || url.search || url.hash) return 'Miner endpoint must not contain credentials, a query, or a fragment.';
    return undefined;
  } catch {
    return 'Enter a valid miner session endpoint URL.';
  }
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

async function enrollGatewayCredential(cliEntry: string): Promise<string> {
  const result = await runCli(cliEntry, ['--network', 'testnet', 'agent', 'credential', '--json'], undefined, 240_000);
  let metadata: { credential_path?: unknown };
  try {
    metadata = JSON.parse(result.stdout) as { credential_path?: unknown };
  } catch {
    throw new Error('FLOP CLI returned an unexpected credential-enrollment response.');
  }
  if (typeof metadata.credential_path !== 'string' || !metadata.credential_path) {
    throw new Error('FLOP CLI did not report the local credential file path.');
  }
  return resolve(expandPath(metadata.credential_path));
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

function validateGatewayInput(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '::1'].includes(url.hostname)) {
      return 'Gateway credentials are only sent over HTTPS (or to a loopback development server).';
    }
    if (url.username || url.password || url.search || url.hash) return 'Gateway URL must not contain credentials, a query, or a fragment.';
    return undefined;
  } catch {
    return 'Enter a valid gateway URL.';
  }
}

function validTelegramOwnerId(value: string): boolean {
  return /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) > 0;
}

function normalizeGateway(value: string): string {
  const url = new URL(value);
  url.pathname = url.pathname.replace(/\/v1\/?$/, '').replace(/\/+$/, '');
  return url.toString().replace(/\/$/, '');
}

async function readCredential(path: string, gateway: string): Promise<Credential> {
  const credentialPath = expandPath(path);
  let fileInfo;
  try {
    fileInfo = await lstat(credentialPath);
  } catch {
    throw new Error(`Gateway credential file not found: ${credentialPath}. Obtain a credential for ${gateway} through FLOP enrollment and retry setup.`);
  }
  if (!fileInfo.isFile() || fileInfo.isSymbolicLink()) throw new Error('Gateway credential path must be a regular local file, not a symlink.');

  let value: Partial<Credential>;
  try {
    value = JSON.parse(await readFile(credentialPath, 'utf8')) as Partial<Credential>;
  } catch {
    throw new Error('Gateway credential file is unreadable or invalid JSON.');
  }
  if (value.gateway !== gateway || typeof value.key !== 'string' || !value.key.startsWith('flop_') || typeof value.model !== 'string' || !value.model) {
    throw new Error('Credential does not match the selected FLOP Testnet gateway.');
  }
  return value as Credential;
}

async function verifyGateway(gateway: string, credential: Credential): Promise<void> {
  const catalogResponse = await fetch(`${gateway}/v1/models`, {
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {
    throw new Error(`Could not reach gateway model catalog at ${gateway}. Check the URL and network connection.`);
  });
  if (!catalogResponse.ok) throw new Error(`Gateway model catalog returned HTTP ${catalogResponse.status}.`);
  const catalog = await catalogResponse.json() as { data?: unknown };
  if (!catalog || !Array.isArray(catalog.data) || catalog.data.length === 0) throw new Error('Gateway returned no available models.');

  const keyResponse = await fetch(`${gateway}/v1/keys/me`, {
    headers: { Authorization: `Bearer ${credential.key}` },
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  }).catch(() => {
    throw new Error('Could not validate the gateway credential. Check the credential file and network connection.');
  });
  if (!keyResponse.ok) throw new Error(`Gateway rejected the credential (HTTP ${keyResponse.status}). Use a valid credential already issued for this network.`);
  const status = await keyResponse.json() as {
    model_allowlist?: unknown;
    scope?: { model_allowlist?: unknown };
    remaining_quota?: unknown;
    expires_at?: unknown;
  };
  const allowlist = status.model_allowlist ?? status.scope?.model_allowlist;
  if (!Array.isArray(allowlist) || !allowlist.includes(credential.model)) {
    throw new Error(`Credential is not authorized for its configured model (${credential.model}).`);
  }
  if (typeof status.remaining_quota !== 'number' || !Number.isFinite(status.remaining_quota) || status.remaining_quota <= 0) {
    throw new Error('Gateway credential has no remaining quota.');
  }
  if (status.expires_at !== undefined && status.expires_at !== null
      && (typeof status.expires_at !== 'number' || !Number.isFinite(status.expires_at) || status.expires_at <= Date.now())) {
    throw new Error('Gateway credential has expired.');
  }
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
    return await execFileAsync(process.execPath, [entry, '--rpc-timeout', process.env.FLOP_RPC_TIMEOUT_MS ?? '30000', ...args], {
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
    console.error('Your DID and base settings were saved. Rerun setup to finish gateway credential validation.');
  } else if (identityPathReady) {
    console.error(`The identity keystore exists at ${identityPathReady}, but .env was not saved. Rerun setup to complete configuration.`);
  }
  process.exitCode = 1;
}).finally(closeTerminal);
