import 'dotenv/config';
import { z } from 'zod';

const schema = z.object({
  TELEGRAM_BOT_TOKEN: z.string().min(1),
  TELEGRAM_OWNER_ID: z.coerce.number().int().positive(),
  FLOP_CLI_ENTRY: z.string().default('node_modules/@flop-labs/cli/dist/cli.js'),
  FLOP_KEYSTORE_PATH: z.string().min(1),
  FLOP_DID_KEYSTORE_PATH: z.string().min(1).optional(),
  FLOP_DID: z.string().startsWith('did:key:').optional(),
  FLOP_KEY_PASSWORD: z.string().min(1),
  FLOP_TESTNET_GATEWAY_CREDENTIAL_PATH: z.string().min(1).optional(),
  FLOP_DEVNET_GATEWAY_CREDENTIAL_PATH: z.string().min(1).optional(),
  FLOP_GATEWAY_URL: z.string().url().optional(),
  FLOP_GATEWAY_CREDENTIAL_PATH: z.string().min(1).optional(),
  FLOP_GATEWAY_MAX_COST: z.coerce.number().positive().max(100).default(0.25),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const missing = parsed.error.issues.map((issue) => issue.path.join('.')).join(', ');
  throw new Error(`Invalid configuration (${missing}). Copy .env.example to .env and fill required values.`);
}

export const config = parsed.data;
