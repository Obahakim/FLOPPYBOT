import 'dotenv/config';
import { z } from 'zod';

const optionalText = z.preprocess((value) => value === '' ? undefined : value, z.string().min(1).optional());
const optionalUrl = z.preprocess((value) => value === '' ? undefined : value, z.string().url().optional());

const schema = z.object({
  TELEGRAM_BOT_TOKEN: z.string().min(1),
  TELEGRAM_OWNER_ID: z.coerce.number().int().positive(),
  FLOP_CLI_ENTRY: z.string().default('node_modules/@flop-labs/cli/dist/cli.js'),
  FLOP_RPC_URL: optionalUrl,
  FLOP_RPC_FALLBACK_URL: optionalUrl,
  FLOP_RPC_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(120_000),
  FLOP_INFERENCE_TIMEOUT_MS: z.coerce.number().int().min(60_000).max(3_600_000).default(720_000),
  FLOP_TRANSACTION_LOCK_TTL_MS: z.coerce.number().int().min(60_000).max(86_400_000).default(600_000),
  FLOP_RECOVERY_MAX_FEE_MULTIPLIER: z.string().regex(/^(?:0|[1-9]\d*)(?:\.\d+)?x?$/i).default('50'),
  FLOP_RECOVERY_MIN_FREE_FLOP: z.string().regex(/^(?:0|[1-9]\d*)(?:\.\d+)?$/).default('1'),
  FLOP_MAX_OPEN_CHANNELS: z.coerce.number().int().min(1).max(100).default(3),
  FLOP_KEYSTORE_PATH: optionalText,
  FLOP_DID_KEYSTORE_PATH: optionalText,
  FLOP_DID: z.preprocess((value) => value === '' ? undefined : value, z.string().startsWith('did:key:').optional()),
  FLOP_KEY_PASSWORD: optionalText,
  FLOP_TESTNET_BROKER_KEY: optionalText,
  FLOP_TESTNET_MODEL: optionalText,
  FLOP_INFERENCE_ROUTE: z.preprocess(
    (value) => value === 'gateway' ? 'free' : value === 'miner' ? 'paid' : value,
    z.enum(['free', 'paid']).default('free'),
  ),
  FLOP_AUTO_INFER_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  FLOP_AUTO_INFER_MAX_FLOP: z.string()
    .regex(/^(?:0|[1-9]\d*)(?:\.\d+)?$/)
    .refine((value) => Number(value) > 0 && Number(value) <= 100)
    .default('100'),
  FLOP_AUTO_INFER_MAX_FEE_MULTIPLIER: z.string().regex(/^(?:0|[1-9]\d*)(?:\.\d+)?x?$/i).default('40'),
  FLOP_DIRECT_MAX_FLOP: z.string()
    .regex(/^(?:0|[1-9]\d*)(?:\.\d+)?$/)
    .refine((value) => Number(value) > 0 && Number(value) <= 100)
    .default('2'),
  FLOP_MANUAL_OFFER_INCREASE_TOLERANCE_PERCENT: z.coerce.number().int().min(0).max(10).default(10),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const missing = parsed.error.issues.map((issue) => issue.path.join('.')).join(', ');
  throw new Error(`Invalid configuration (${missing}). Copy .env.example to .env and fill required values.`);
}

export const config = parsed.data;
