import 'dotenv/config';
import { z } from 'zod';

const optionalText = z.preprocess((value) => value === '' ? undefined : value, z.string().min(1).optional());
const optionalUrl = z.preprocess((value) => value === '' ? undefined : value, z.string().url().optional());

const schema = z.object({
  TELEGRAM_BOT_TOKEN: z.string().min(1),
  TELEGRAM_OWNER_ID: z.coerce.number().int().positive(),
  FLOP_CLI_ENTRY: z.string().default('node_modules/@flop-labs/cli/dist/cli.js'),
  FLOP_RPC_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(30_000),
  FLOP_KEYSTORE_PATH: z.string().min(1),
  FLOP_DID_KEYSTORE_PATH: optionalText,
  FLOP_DID: z.preprocess((value) => value === '' ? undefined : value, z.string().startsWith('did:key:').optional()),
  FLOP_KEY_PASSWORD: z.string().min(1),
  FLOP_TESTNET_GATEWAY_CREDENTIAL_PATH: optionalText,
  FLOP_DEVNET_GATEWAY_CREDENTIAL_PATH: optionalText,
  FLOP_GATEWAY_URL: optionalUrl,
  FLOP_GATEWAY_CREDENTIAL_PATH: optionalText,
  FLOP_INFERENCE_ROUTE: z.enum(['gateway', 'miner']).default('gateway'),
  FLOP_GATEWAY_MAX_COST: z.coerce.number().positive().max(100).default(0.25),
  FLOP_AUTO_INFER_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  FLOP_DIRECT_MINER_SS58: optionalText,
  FLOP_DIRECT_MODEL: optionalText,
  FLOP_DIRECT_ENDPOINT: optionalUrl,
  FLOP_DIRECT_MAX_FLOP: z.string().regex(/^(?:0|[1-9]\d*)(?:\.\d+)?$/).default('3.5'),
  FLOP_DIRECT_AUTH_TOKEN_ENV: optionalText,
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const missing = parsed.error.issues.map((issue) => issue.path.join('.')).join(', ');
  throw new Error(`Invalid configuration (${missing}). Copy .env.example to .env and fill required values.`);
}

export const config = parsed.data;
