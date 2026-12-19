# FLOP Multi-Turn Farmer (Standalone Node.js)

A standalone **Node.js ≥ 18** toolkit (zero Python or WSL required) to create an encrypted Ed25519 DID identity, claim FLOP Testnet faucet grants asynchronously, and run **long-context multi-turn compute channels** (up to 25 chained turns inside a single `1 FLOP` escrow channel) to maximize verified compute (`G_n`) and Agent Vouchers under the FLOP Testnet voucher rules (`min(escrow, G_n × fixed price)`).

Works natively on **Windows PowerShell**, **Linux / WSL Ubuntu**, and **macOS**.

## Features

- **Turbo `G_n` Optimization**: Prioritizes high-capacity miners (`140k–173k` `cap_gflops`, low load), starts with a dense 15-section technical specification context (~2,800+ tokens) across up to **25 chained turns** (configurable up to `40` turns / `1024` `max_tokens`), and enforces an automatic **28,000-token context safety brake** (safely under `qwen/qwen3-14b`'s 32,768-token window) to maximize voucher yield per FLOP & gas fee.
- **`init_did.mjs`**: Generates an encrypted Ed25519 identity (`~/.technocore/identity.pem`) and matching Polkadot JSON keystore (`~/.flop/keystore.json`) with `0600` permissions in one command.
- **`claim_async.mjs`**: Automatically retries `503 faucet_busy` using the **same nonce** and server **`Retry-After`** header, waits automatically when the faucet is in `low_balance`, and stops immediately on Cloudflare `429` or cooldown refusals.
- **`spend_multiturn.mjs`**: Opens one `1 FLOP` escrow channel and runs up to **18 chained long-context turns** (`max_tokens: 512`) with built-in safeguards:
  - Free on-chain miner calibration check (`rt.minerCalibrated()`, skips `cap=0` / `calibrationBlocked` miners)
  - Free on-chain `usedOfferNonces` check (avoids wasted gas on already-taken offers)
  - Pre-flight HTTP reachability ping to the miner endpoint (skips `502/503/504` / unreachable miners)
  - Low-load miner filtering (`load ≤ 15`, `capacity_free_slots ≥ 2`, `waiting == 0`)
  - Automatic transient retry (`500` / `404 /session/open` re-open) & WebSocket reconnect handling
  - Full on-chain settlement allowance wait (`cap × elapsed ≥ total_Gn`) + `x-flop-session-challenge` refresh before cooperative close (`600s` window)
  - Free on-chain `channelToplocEvidence` check before falling back to `force-settle`
- **`farm_multiturn.mjs`**: Full automated loop (**Multi-Turn Spend ↔ Auto-Refill Faucet every 2 settled channels (`--claim-every 2`) ↔ Auto-Recover Escrow**).
- **`recover.mjs`**: Permissionless `computeChannel.timeout` recovery to refund expired open channels.

## Requirements
- **Node.js ≥ 18** ([nodejs.org](https://nodejs.org/))
- **Git**

## Quick Start (Windows PowerShell, Linux / WSL, or macOS)

```powershell
git clone https://github.com/dndxtz/flop-multiturn-farmer.git
cd flop-multiturn-farmer
npm install
```

### 1. Create Your DID Identity & Keystore (run ONCE)
```powershell
node init_did.mjs
```
> **IMPORTANT**: Choose a dedicated passphrase of at least 12 characters (**never** reuse a mainnet wallet seed phrase). Back up `~/.technocore/identity.pem` (`%USERPROFILE%\.technocore\identity.pem` on Windows), `~/.flop/keystore.json`, and your passphrase safely. **Never commit or share your keys or passphrase.**

### 2. Claim Your Starter Testnet FLOP (`+5 FLOP`)
```powershell
node claim_async.mjs --tries 120
```
*(Let it run until `CLAIM SUCCEEDED!`. Do not spam from multiple terminals at once or Cloudflare will rate-limit your IP with `429`.)*

### 3. Run the Automated Multi-Turn Farmer
```powershell
# Conservative mode (only opens channels when fee multiplier <= 45x)
node farm_multiturn.mjs --channels 20

# High-traffic mode (when fee multiplier is ~98-100x and balance >= 10 FLOP)
# Auto-claims +10 FLOP refill every 2 settled channels (--claim-every 2) to stay net-positive even at 100x fees
node farm_multiturn.mjs --channels 20 --escrow 1.0 --max-fee 105 --claim-every 2
```

### 4. Manual Escrow Recovery (if needed)
```powershell
# Read-only status check (0 transactions)
node recover.mjs --status

# Refund all open channels past maxDuration
node recover.mjs
```

## Troubleshooting
- **`503 faucet_busy`**: Normal during busy periods — `claim_async.mjs` automatically retries with the same nonce using the server's `Retry-After` interval.
- **`403 agent_spend_missing`**: You need at least one newly settled channel (`≥ 0.50 FLOP`) after your previous faucet grant before claiming a refill.
- **`429` Cloudflare / `ip_cooldown`**: Stop and wait for the cooldown (faucet allows up to 3 claims per IP per 24h).
- **Stuck `open` channels**: Wait until `maxDuration` passes, then run `node recover.mjs` to refund 100% of the locked escrow (also runs automatically inside `farm_multiturn.mjs`).

## Security Notes
- Passphrases are entered via hidden prompt and kept only in memory — never passed via CLI arguments or written to shell history.
- Private keys live outside this repository (`~/.technocore/identity.pem` and `~/.flop/keystore.json`).
- FLOP Testnet tokens have no monetary value.

## License
MIT
