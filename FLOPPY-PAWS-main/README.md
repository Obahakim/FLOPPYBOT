# FLOPPY · FLOP Testnet gateway bot

A local Telegram bot for FLOP Testnet wallet utilities and selectable Testnet/Devnet gateway inference. Each operator supplies their own bot token, identity keystore, and network-specific gateway credentials. Secrets stay on the local machine.

## Requirements

- Node.js 22 or later
- FLOP CLI 0.10.2
- An `@BotFather` token and your numeric Telegram user ID
- Testnet gateway enrollment or an existing Testnet gateway credential file

The Testnet gateway uses an issuer-provisioned allowance. Faucet funds and gateway allowance are separate.

## Setup

1. Install dependencies with `npm install`.
2. Run `npm run setup`. Setup is fixed to the official Testnet gateway. It reuses saved Telegram settings and the local identity when available.
3. On first setup, enter the bot token, Telegram user ID, and an encryption password of at least six characters. New token and password input is echoed in the local terminal. Setup creates an encrypted Ed25519 key and derives a public `did:key`; it does not submit an on-chain DID registration transaction.
4. If no gateway credential is available, choose CLI enrollment, provide a credential file path, or skip gateway access for now. Enrollment may hit FLOP's faucet or issuer limits. If it fails, the DID and base settings remain saved and local setup completes. Gateway inference stays unavailable until a valid credential is configured.
5. Start the bot with `npm run dev`, then message `/start` from the configured Telegram account.

The Testnet opening is currently unscored. FLOP says earning begins at a future announced activation block; earlier activity receives no backfill. Gateway inference responses do not establish wallet-funded settled activity, so the bot records them as gateway responses without settlement evidence. The bot cannot promise airdrop eligibility.

## Telegram commands

- `/start`, `/help` — show bot status and commands.
- `/wallet` — show the configured DID and public Testnet address.
- `/faucet` — request a signed Testnet agent claim. The Telegram button authorizes the local FLOP CLI to sign; the key and password are not sent to Telegram. If the CLI reports an unknown outcome with a nonce, the bot reconciles that same claim every five minutes for up to 10 attempts, then stops and asks you to try again later. It never generates a replacement nonce during reconciliation.
- `/balance` — check free and reserved Testnet balance through RPC.
- `/status` — check FLOP Testnet status through the CLI.
- `/network [testnet|devnet]` — switch the active FLOP network from Telegram. Inference, faucet, balance, and status use the selected network; credentials remain network specific.
- `/infer <prompt>` — submit one prompt to the selected gateway and return its response.
- `/stats` — show locally recorded attempts, failures, unresolved outcomes, and responses without wallet settlement evidence.
- `/pause`, `/resume` — pause or resume inference for this bot process.

Commands are restricted to the configured Telegram owner in a private chat. Prompts are sent to FLOP; do not submit sensitive personal information. Gateway requests are submitted once. If the network outcome is unknown, check the request ID before retrying.

The gateway cost ceiling defaults to 0.25 FLOP per request (`FLOP_GATEWAY_MAX_COST`). Usage history is stored in `.data/activity.json` and is local to this bot installation.

## Scope

Devnet inference uses `https://api.flop.network` and requires a valid Devnet credential configured with `FLOP_DEVNET_GATEWAY_CREDENTIAL_PATH` (default: `~/.flop/devnet-wallet-agent-key.json`). Testnet continues to use its own credential and `https://gateway.testnet.flop.network`. Gateway access, allowance, faucet eligibility, and network availability remain controlled by FLOP services. Faucet reconciliation remains bound to the network on which the claim started.
