# FLOPPY Telegram agent

A local Telegram bot for FLOP Testnet and Devnet. Choose a network and then an inference route in Telegram. The bot supports gateway inference when a valid gateway credential is available, or direct inference to a configured miner. Faucet, balance, and status commands use the selected network.

## Current FLOP access status

New agent gateway enrollment is currently disabled by FLOP. The Gateway option in `npm run setup` retains its CLI enrollment step for when the service enables it; while enrollment is disabled, that attempt may fail and setup will continue so the user can skip gateway setup or use a credential already issued by FLOP. Gateway inference requires a valid credential with an active allowance for that network. Faucet funds and gateway allowances are separate.

The Direct Miner route does not use a gateway credential. It requires a funded wallet, a miner registered for the selected network and model, and a session endpoint reachable from the computer running FLOPPY. Availability depends on the miner and network.

## Requirements

- Windows, macOS, or Linux
- Node.js 22 or later and npm
- A Telegram bot token from BotFather
- Your numeric Telegram user ID
- For Direct Miner: a reachable miner SS58 address, exact model slug, and session endpoint

The FLOP CLI and client are installed from the versions pinned in `package-lock.json`.

## Telegram credentials

1. Open Telegram and message [@BotFather](https://t.me/BotFather).
2. Send `/newbot`, follow its prompts, and copy the bot token. Keep the token private; anyone with it can control your bot.
3. Get your numeric Telegram user ID. One common option is to message [@userinfobot](https://t.me/userinfobot) and use the numeric ID it returns. It is a third-party bot, not FLOP or Telegram support. Do not send it your BotFather token.
4. FLOPPY accepts commands only from the configured owner ID in a private chat.

## Install and set up

Run these commands from the cloned project directory:

```powershell
npm install
Copy-Item .env.example .env
npm run setup
```

On macOS or Linux, use `cp .env.example .env` instead of `Copy-Item`.

Setup asks whether the user intends to use Gateway or Direct Miner, then asks for the Telegram token, numeric owner ID, and a password for the encrypted wallet keystore. It creates or reuses a local agent identity. The chosen route is saved as the startup default; `/start` still asks the user to choose a network and route for the current run. Gateway setup offers CLI enrollment, an existing Testnet credential file, or skip. Enrollment may currently be unavailable under FLOP's issuer policy; if so, setup continues and the user can skip gateway access. Direct Miner setup collects the miner SS58 address, exact model slug, reachable endpoint, and escrow amount; it does not request a gateway credential.

The `.env` file and `.data` directory contain private, machine-specific configuration and wallet files. They are Git-ignored. Do not commit or share them. Each person cloning the repository must create their own local files.

## Configure gateway credentials

Gateway credentials are separate for Testnet and Devnet. Add the credential file paths to `.env` only if FLOP has issued credentials for those networks:

```dotenv
FLOP_TESTNET_GATEWAY_CREDENTIAL_PATH=C:/path/to/testnet-credential.json
FLOP_DEVNET_GATEWAY_CREDENTIAL_PATH=C:/path/to/devnet-wallet-agent-key.json
```

On Windows, forward slashes work in dotenv paths. Devnet defaults to `~/.flop/devnet-wallet-agent-key.json`; Testnet defaults to `~/.flop/testnet-wallet-agent-key.json`. A file existing locally does not mean its allowance is active. An expired, exhausted, or revoked allowance must be addressed by the issuer; re-enrollment does not renew it.

## Configure a Direct Miner

Direct Miner needs the miner's public SS58 account, the exact admitted model slug, and a session endpoint reachable from this computer. Add values to `.env`:

```dotenv
FLOP_DIRECT_MINER_SS58=miner-ss58-address
FLOP_DIRECT_MODEL=exact/registered-model-slug
FLOP_DIRECT_ENDPOINT=https://miner.example.com
FLOP_DIRECT_MAX_FLOP=0.01
```

Set the endpoint to the miner's published HTTPS URL, or `http://127.0.0.1:8645` when FLOPPY runs on the miner host. Some older miner endpoints may require a bearer token; store it in a private environment variable and set `FLOP_DIRECT_AUTH_TOKEN_ENV` to that variable's name. Do not put the bearer value in this README or commit it.

**Direct sessions spend from the selected network wallet.** Each `/infer` request asks for confirmation and displays the configured escrow first. A cooperative close pays the miner the full escrow; unused escrow is not refunded, and chain transaction fees are additional. Choose `FLOP_DIRECT_MAX_FLOP` carefully. The chain and miner may require a larger minimum than the example. Check the wallet balance and miner readiness before submitting. FLOP's [specific-miner guide](https://docs.flop.network/docs/send-to-specific-miner) describes the current requirements and recovery steps.

## Start the bot

```powershell
npm run dev
```

Open a private chat with your bot and send `/start` each time the bot process starts. Select Testnet or Devnet; then select **Direct Miner** or that network's **Gateway**. Other bot commands stay locked until both choices are made. The network selection controls inference, faucet, balance, and status. The route selection controls inference only. Choices reset to Testnet and the configured default route when the bot restarts.

For a production-style compiled launch, run `npm run build` followed by `npm start`.

## Telegram commands

- `/start` — choose the active network, then choose its inference route.
- `/network [testnet|devnet]` — change the active network while keeping the current inference route.
- `/route [gateway|miner]` — change the inference route.
- `/infer <prompt>` — use the selected route. Direct Miner requests require a separate spend confirmation.
- `/faucet` — request funds on the selected network. The bot asks before signing locally.
- `/balance` — read the wallet balance on the selected network.
- `/status` — show CLI status for the selected network.
- `/wallet` — show the configured DID and public wallet address.
- `/stats` — show locally recorded request outcomes.
- `/pause` and `/resume` — pause or resume inference actions.

## Faucet retry behavior

After the local signer submits a faucet request, the CLI may report `FAUCET_OUTCOME_UNKNOWN` with a nonce. In that case FLOPPY saves the network, wallet address, and nonce in `.data/faucet-reconciliation.json`. It retries reconciliation every five minutes using the **same nonce and keystore**, up to 10 attempts, then stops and asks you to try again later. It resumes the bounded retry schedule after a bot restart.

This automatic retry is only for an ambiguous submitted request with a reported nonce. It does not retry signer limitations such as a missing keystore, a wrong password, or an unavailable interactive terminal. It also does not automatically retry ordinary rate limits, faucet cooldowns, or clear service refusals; follow the retry time in those errors and issue a new `/faucet` request only when the previous outcome is resolved.

## Safety and limits

- Keep `.env`, `.data`, wallet keystores, gateway credentials, and miner bearer tokens private.
- Prompts are sent to the selected FLOP service or miner. Do not send sensitive personal information.
- Gateway inference uses the gateway's issuer-provided allowance and configured cost ceiling; it does not spend directly from the local wallet.
- Direct Miner inference uses on-chain escrow and transaction fees from the selected network wallet.
- Testnet and Devnet can have different miners, models, faucet rules, gateway credentials, and availability.
