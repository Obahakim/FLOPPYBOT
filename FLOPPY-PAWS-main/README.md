# FLOPPY Telegram agent

A local Telegram bot for two **Testnet** inference routes. Wallet, faucet, balance, and status commands can still use the selected Testnet or Devnet.

## Inference routes

### Free Testnet trial

The free route sends OpenAI-compatible requests to `https://broker.testnet.flop.network/v1` using your broker key as a bearer token. Setup discovers available models from the broker catalog and automatically selects the first available model, unless a model already saved in `.env` is still available. `/models` refreshes and displays the current catalog. These trial calls are marked **free and unscored** in the Telegram response and `/stats`. No FLOP wallet or wallet password is needed for this route.

### Paid Testnet inference

The paid route uses a local FLOP wallet and the SDK's signed-offer path. Each manual `/infer` request discovers ready miners through FLOPMesh's live community feed and checks candidates until one passes preflight. Automatic inference first checks the Testnet picker, then falls back to FLOPMesh. Before asking you to confirm a spend, FLOPPY verifies a current signed offer and checks the miner's fresh, chain-bound readiness proof against the registered model identity. FLOPMesh-discovered miners use FLOPMesh's advertised offer indexer; the Testnet picker fallback uses its configured indexer. The agent requires a matching signed offer and never falls back to a force-open.

Manual `/infer` rediscovers miners through FLOPMesh on every request, so a failed preflight can be retried without editing a miner pin or restarting the bot. It uses the verified offer's minimum escrow plus a 0.05 FLOP buffer. The default maximum is 2 FLOP and can be overridden for an individual paid request with `/infer --max-flop <amount> <prompt>`; the selected escrow still follows that request's verified offer. Before confirmation and again immediately before submission, FLOPPY checks the miner's finalized on-chain capacity reservation state, quotes the matching signed-offer open call's current network fee, and requires free balance for the escrow, that fee estimate, and a 25% safety margin. A post-confirmation fee increase of up to 0.5 FLOP is allowed; a larger increase, changed signed-offer minimum, full capacity, or insufficient balance stops submission. Capacity can still change between the read and transaction inclusion, so a last-moment D-0542 rejection remains possible and may incur a network fee. Testnet transaction fees can be significant and may change. A missing, expired, unsuitable, or unready candidate, unavailable fee quote, or insufficient balance is stopped before submission. Cooperative close can pay the full selected escrow. Successful responses include the serving miner, channel, verified turns, and settlement transaction when reported.

### Expired channel recovery

Recovery starts from FLOPScan's wallet-filtered compute-channel history for the configured signer, then queries finalized chain state only for the returned candidate channel IDs. The explorer selects candidates; the chain remains authoritative for ownership, current state, expiry, and recovery eligibility. If the explorer is unavailable, FLOPPY stops safely instead of falling back to a global storage scan. Use `/recover` to rescan; the bot asks for confirmation before submitting `timeout` or `expireForceOpen`, and never opens a new inference channel during recovery. Expiry is rechecked at finalized state immediately before each recovery call. The default fee multiplier ceiling is 50x and the default minimum free-balance reserve is 1 FLOP; configure `FLOP_RECOVERY_MAX_FEE_MULTIPLIER` and `FLOP_RECOVERY_MIN_FREE_FLOP` to change them. Above the ceiling, FLOPPY reports the channel, multiplier, and fee estimate and waits for an explicit **Proceed anyway** approval. Recovery results report the channel, expiry, transaction hash, outcome, and free balance. Recovery uses the signer in `FLOP_DID_KEYSTORE_PATH` when set, otherwise `FLOP_KEYSTORE_PATH`.

### FLOPPYBOT worker roles

FLOPPYBOT coordinates three roles for wallet `5GqvPADSLNpXXrxUmbTPowVShT8RP2YLUusgvYY4gkQutURf`: Role 1 runs manual and optionally scheduled inference, records unresolved channel IDs with model and session metadata, and respects the `FLOP_MAX_OPEN_CHANNELS` cap (default 3). Role 2 audits those channels against finalized on-chain ownership, state, expiry, block height, free gas, and the configured recovery fee ceiling before it submits a confirmed timeout or queues fee approval. Role 3 serializes wallet transactions, presents worker status without repeated Telegram updates, and stores a score ledger in `.data/worker-scores.json`. `/workers` reports role state, recent scores, and unsettled sessions. Scores increase for settled inference and successful refunds; premature timeout decisions, duplicate/stuck channels, and failed errors reduce them. The configured signer must match the wallet above before these paid inference and recovery flows run.

**Testnet phase notice:** the official Testnet status currently describes an unscored opening with voucher earning and trading disabled. Paid and settled inference can exercise the agent's settlement path, but it does not earn voucher/airdrop credit until FLOP announces the scored phase. See the [official Testnet status](https://flop.finance/testnet/).

## Requirements

- Windows, macOS, or Linux
- Node.js 22 or later and npm
- A Telegram bot token from BotFather and your numeric Telegram user ID
- A Testnet broker key for the free route, or a funded Testnet wallet for paid inference

The FLOP CLI and client are installed from the versions pinned in `package-lock.json`. The CLI is pinned to 0.12.0 for the signed-offer session route.
Before each Testnet operation, FLOPPY probes the official RPC first, then PublicNode, configured candidates, and live RPC URLs discovered from FLOPAgent/Gridnode pages. It filters unhealthy or syncing endpoints and falls back when the official endpoint is unavailable. Manual inference is pinned to the official WSS endpoint selected at confirmation. Inference fees above the configured approval threshold require explicit Telegram approval, are rechecked before signing, and cannot exceed 101x. Recovery keeps its separate 50x default ceiling. Transaction/session submissions are not replayed after an unknown outcome; `/resume` re-enables continuous inference, and each subsequent prompt checks open channels before proceeding. `FLOP_RPC_URL` and `FLOP_RPC_FALLBACK_URL` are optional extra candidates, not primary endpoints.
If FLOPPY detects an error that looks like a CLI/SDK runtime incompatibility, it asks before updating. Approval runs this command from the project root:

```powershell
npm install @flop-labs/cli@latest @flop-labs/sdk@latest
```

The update changes `package.json`, `package-lock.json`, and installed packages. After it succeeds, choose **Restart now** in Telegram to start `npm run dev` with the updated packages; the bot confirms when it is back online. You can choose **Later** and restart from the terminal instead. The failed inference is never automatically retried; send `/start` after restart and retry it yourself.

To manually update the FLOP CLI and SDK from the project root at any time, run:

```powershell
npm install @flop-labs/cli@latest @flop-labs/sdk@latest
```

## Install and set up

Run these commands from the cloned project directory:

```powershell
npm install
Copy-Item .env.example .env
npm run setup
```

On macOS or Linux, use `cp .env.example .env` instead of `Copy-Item`.

Setup asks which route you plan to use. For the free route, first get a Testnet broker key as described below, then provide it to setup; setup queries the broker's `/v1/models` catalog and saves the first available model automatically. If a previously configured model is still in the live catalog, setup keeps it. To change the model, set `FLOP_TESTNET_MODEL` in `.env` to an available model ID; `/models` shows the current catalog. Setup does not create broker keys or automatically enroll with the broker. If `FLOP_TESTNET_BROKER_KEY` is already set in `.env`, setup reuses it and does not prompt for the key again.

To get a free Testnet broker key:

1. Open the [FLOP Testnet broker quickstart](https://broker.testnet.flop.network/) in a browser and complete the browser check.
2. Generate a key and copy it before leaving or refreshing the page; the key is shown only once and cannot be retrieved later.
3. Run `npm run setup`, select the free route, and paste the key at the hidden prompt. Setup saves it to `.env` and discovers the available models.

The broker currently allows one key per network per 24 hours. Keep using the same key: its free allowance renews automatically. The documented allowance is up to 10 FLOP per rolling 24 hours, subject to the broker's shared daily pool and request limits. See the broker page for current limits and availability.

The `.env` file and `.data` directory contain private, machine-specific configuration and wallet files. They are Git-ignored. Do not commit or share them.

## Configuration

The `.env.example` lists the supported settings. The main route values are:

```dotenv
FLOP_INFERENCE_ROUTE=free
FLOP_TESTNET_BROKER_KEY=your-broker-key
FLOP_TESTNET_MODEL=model-id-selected-during-setup
```

`FLOP_TESTNET_BROKER_KEY` is sent only to the fixed HTTPS Testnet broker origin. Keep it private.

Paid inference requires an encrypted keystore and its password:

```dotenv
FLOP_KEYSTORE_PATH=.data/agent-did.json
FLOP_DID_KEYSTORE_PATH=.data/agent-did.json
FLOP_DID=did:key:...
FLOP_KEY_PASSWORD=your-local-keystore-password
FLOP_DIRECT_MAX_FLOP=2
```

The setup program creates these wallet values when you choose the paid route. `FLOP_DIRECT_MAX_FLOP` is the default maximum escrow allowed for a manual request (2 FLOP by default, up to 100 FLOP); `/infer --max-flop <amount> <prompt>` overrides it for one request. The bot selects the current verified offer's minimum plus 0.05 FLOP, so the escrow can vary as offers and requests change. Automatic inference runs continuously, selects offers up to 4 FLOP escrow per session, and has no daily spend cap. It requests detailed answers with a 2,500-token output limit and automatically requests a faucet grant when balance is too low. Fees are estimates and may change before inclusion; balance checks retain a 25% fee safety margin. Review the offer minimum, selected escrow, and fee estimate before confirming. The wallet also supports `/faucet`, `/balance`, and `/wallet`.

## Start the bot

```powershell
npm run dev
```

Open a private chat with your bot and send `/start`. Select a network for wallet/status commands, then select **Free trial** or **Paid** for Testnet inference. Choices reset when the bot restarts; `/start` is required after each restart.

For a production-style compiled launch, run `npm run build` followed by `npm start`.

## Telegram commands

- `/start` — select a wallet/status network and Testnet inference route.
- `/route [free|paid]` — switch inference routes.
- `/models` — discover and display available models from the Testnet broker catalog.
- `/infer <prompt>` — send a prompt through the selected route. Paid inference requires per-request spend confirmation.
- `/infer --max-flop <amount> <prompt>` — override the default escrow maximum for one paid request; the amount must be greater than 0 and no more than 100 FLOP.
- `/network [testnet|devnet]` — select the network for wallet, faucet, balance, and status commands.
- `/faucet` — request funds on the selected network; requires a wallet and local signing confirmation. After 10 queue-full refusals that confirm nothing was paid, the bot asks before continuing retries every 20 seconds.
- `/faucet stop` — stop an approved background retry loop.
- `/balance` — read the configured wallet balance on the selected network.
- `/status` — show CLI status for the selected network.
- `/wallet` — show the configured DID and public wallet address.
- `/stats` — show local inference outcomes, including the free/unscored trial count.
- `/pause` and `/resume` — pause or resume inference actions.

When `FLOP_AUTO_INFER_ENABLED=true`, or after `/resume` enables it for the current bot process, FLOPPY runs paid Testnet inference continuously with no daily run cap and up to 4 FLOP escrow per session. Each session checks that the wallet can cover the escrow and estimated fees while retaining a 3 FLOP free-balance reserve. The worker pauses when the balance reaches that reserve; after adding funds, use `/resume` to continue. It asks for approval when the live fee multiplier exceeds `FLOP_AUTO_INFER_MAX_FEE_MULTIPLIER` (default 40x), permits approved inference up to the 101x safety ceiling, and retries safely above that ceiling. Manual paid inference uses the official Testnet WSS endpoint shown at confirmation and the same 101x safety ceiling. When balance is above the reserve but too low for a session, the worker requests a faucet grant and resumes after confirmation. Failed jobs are reported and retried after five minutes. A job with an uncertain outcome is never resubmitted; subsequent prompts continue only after the live open-channel limit check.

## Safety and limits

- Keep `.env`, `.data`, wallet keystores, broker keys, and wallet passwords private.
- Prompts are sent to the selected Testnet service or miner. Do not send sensitive personal information.
- Free broker trial calls are free and unscored; they do not spend from the local wallet.
- Paid offer-based inference spends from the Testnet wallet. Signed-offer routing does not fall back to force-open, but a cooperative close can pay the full escrow. Fees are quoted before confirmation and can change before inclusion; a post-confirmation increase up to 0.5 FLOP is allowed if the refreshed balance check passes. Keep the required safety margin available.
- An offer may be unavailable even when the picker returns a miner. Review the confirmation details and do not retry an unresolved channel until you inspect its state.
- Testnet and Devnet can have different faucet rules, RPC availability, and wallet balances. The inference routes described here are Testnet-only.
- Approved background faucet retries submit a new claim with a fresh, higher nonce after each confirmed queue-full refusal, using a higher nonce supplied by the CLI when available. If the faucet limits check times out before any claim is sent, the bot submits a new claim with a fresh, higher nonce after 20 seconds. Only an unknown or processing outcome is reconciled with the same nonce; the bot does not issue another claim until that outcome is resolved. Retries stop when the faucet accepts/processes a claim or reports a different refusal; use `/faucet stop` to cancel.
