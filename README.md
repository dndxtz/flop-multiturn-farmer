<div align="center">

# FLOP Multi-Turn Farmer

**Standalone Node.js automation suite for high-efficiency FLOP Testnet compute channels, async faucet compounding, and permissionless escrow recovery.**

[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A518-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Python](https://img.shields.io/badge/Dependencies-Pure%20Node.js-blue)](package.json)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20Linux%20%7C%20macOS-lightgrey)](#quick-start)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

</div>

---

## Overview

**FLOP Multi-Turn Farmer** is a zero-Python, cross-platform Node.js toolkit built specifically for the FLOP Testnet `G_n`-metered voucher economy:

```text
Agent Vouchers = min(escrow, G_n processed × fixed price)
```

Instead of burning on-chain gas on low-compute single-turn channels, this toolkit batches **up to 25–30 chained long-context inference turns** inside a single `0.55 FLOP` channel on top-calibrated miners, pairing settled work with **async faucet refills** and **permissionless escrow recovery**.

### Why Turbo `G_n` Multi-Turn?

| Strategy (0.55 FLOP Escrow, `qwen/qwen3-14b`) | Turns | Initial Context | Est. Verified `G_n` | Est. Vouchers / Channel | Efficiency vs 1-Turn |
| :--- | :---: | :---: | :---: | :---: | :---: |
| Single-turn baseline | 1 | ~200 tokens | ~10,000 | ~0.0002 | 1× |
| Standard multi-turn | 15 | ~300 tokens | ~1,040,000 | ~0.021 | ~105× |
| **Balanced Turbo (default)** | **25** | **~24,000 tokens (`/no_think`)** | **~12,000,000–18,000,000+** | **~0.24–0.36+** | **~700×** |
| **High-Throughput Turbo** | **30** | **~24,000 tokens (`/no_think`)** | **~18,000,000–22,000,000+** | **~0.36–0.44+** | **~1,200×** |

> All profiles pay the **exact same** on-chain open & settle transaction fees.

---

## Architecture

```mermaid
flowchart LR
    A[Discover Miners] --> B[Pre-Flight Checks<br/>cap_gflops · nonce · HTTP ping]
    B --> C[Open 0.55 FLOP Channel]
    C --> D[25-30 Chained Turns<br/>28k Token Safety Brake]
    D --> E[Wait On-Chain Allowance<br/>cap × elapsed ≥ total_Gn]
    E --> F[Refresh Auth &<br/>Cooperative Close]
    F --> G[Settle & Mint Vouchers]
    G --> H[Async Faucet Refill<br/>Same-Nonce + Retry-After]
    H --> A
    F -. Timeout / Missing TOPLOC .-> I[Zero-Gas Skip →<br/>Auto Timeout Refund]
    I --> A
```

---

## Toolkit Components

| Script | Purpose |
| :--- | :--- |
| `init_did.mjs` | Generates an encrypted Ed25519 DID (`~/.technocore/identity.pem`) and matching Polkadot keystore (`~/.flop/keystore.json`) with `0600` permissions. |
| `claim_async.mjs` | Claims starter (`+5 FLOP`) and refill (`max(10 FLOP, 2× spend)`) grants with automatic `503 faucet_busy` same-nonce retries honoring `Retry-After` with a exact server `Retry-After` pacing (+0.5–2.5s jitter, configurable via `--min-wait`). |
| `spend_multiturn.mjs` | Executes a single hardened multi-turn compute channel with high-cap miner ranking, 15-section technical context, and automatic `28k`-token safety brake. |
| `farm_multiturn.mjs` | End-to-end automated loop orchestrating **Multi-Turn Spend ↔ Auto-Refill Faucet ↔ Permissionless Escrow Recovery**. |
| `recover.mjs` | Inspects open channels (`--status`) and executes permissionless `computeChannel.timeout` refunds for any channel past `maxDuration`. |

---

## Built-In Safeguards

- **High-Cap & Long-Duration Miner Prioritization**: Tiers active miners with `cap_gflops ≥ 140,000`, longer `maxDuration`, low in-flight load (`≤ 12`), and ample free slots (`≥ 3`), paired with ****Long-Input / Short-Output (`/no_think`, ~24k input / 16 output tokens)** + **60-minute dynamic ban** for close-failing miners** to maximize verified `G_n` per turn.
- **Zero-Gas Pre-Flight Filtering**: Verifies on-chain `minerCalibrated()`, checks `usedOfferNonces`, and pings the miner HTTPS endpoint before locking escrow.
- **Context-Window Safety Brake**: Dynamically estimates cumulative prompt + completion tokens and cleanly transitions to settlement before approaching `qwen/qwen3-14b`'s `32,768`-token ceiling.
- **Transient Fault Tolerance**: Automatically retries transient `500`/`502`/`503` queue spikes, re-opens dropped `/session/open` state, and reconnects WebSocket subscriptions during allowance waits.
- **100% Cooperative Close Only**: Refreshes `x-flop-session-challenge` prior to `/session/close`, allows a full `600s` TOPLOC upload window, checks if the miner already settled from checkpoint, and **never invokes `force-settle`** (preventing `RequiredToplocEvidenceMissing` reverts and wasted gas).
- **Anti-Loss Refund Guard (`recover.mjs`)**: Checks live `paymentInfo` gas fees before calling `computeChannel.timeout` and automatically skips any refund where `timeout fee ≥ escrow` (override with `--force`), preventing net-negative gas spend at 100× fees.
- **Circuit Breakers**: Caps consecutive failures (`3×`) and pending open channels (`≥ 3`) to protect free balance during network congestion.

---

## Requirements

- **Node.js ≥ 18** ([nodejs.org](https://nodejs.org/))
- **Git**
- Works natively on **Windows PowerShell**, **Linux / WSL Ubuntu**, and **macOS** (no Python required).

---

## Quick Start

### 1. Clone & Install

```bash
git clone https://github.com/dndxtz/flop-multiturn-farmer.git
cd flop-multiturn-farmer
npm install
```

### 2. Create Your Encrypted DID & Keystore (Run Once)

```bash
node init_did.mjs
```

> [!IMPORTANT]
> Choose a dedicated passphrase of at least **12 characters** — never reuse a mainnet seed phrase or password.
> Back up your keystore files safely:
> - **Linux / macOS / WSL**: `~/.technocore/identity.pem` and `~/.flop/keystore.json`
> - **Windows PowerShell**: `%USERPROFILE%\.technocore\identity.pem` and `%USERPROFILE%\.flop\keystore.json`

### 3. Claim Starter Testnet FLOP (`+5 FLOP`)

```bash
node claim_async.mjs --tries 120
```

Let it run until `CLAIM SUCCEEDED!`. Avoid running multiple claim terminals simultaneously from the same IP to prevent Cloudflare `429` rate limits.

### 4. Start Automated Farming

**Balanced Mode (Recommended — 25 turns, ~0.24–0.36+ vouchers/channel):**
```bash
node farm_multiturn.mjs --channels 20 --escrow 0.55 --max-fee 105 --claim-every 1
```

**High-Throughput Turbo Mode (30 turns, `max-tokens 768`, ~0.36–0.44+ vouchers/channel):**
```bash
node farm_multiturn.mjs --channels 20 --escrow 0.55 --turns 30 --max-tokens 16 --max-fee 105 --claim-every 1
```

**Low-Fee Conservative Mode (pauses whenever fee multiplier > 45×):**
```bash
node farm_multiturn.mjs --channels 20 --escrow 0.55 --max-fee 45 --claim-every 2
```

### 5. Manual Escrow Recovery (Optional)

```bash
# Read-only inspection (0 on-chain transactions)
node recover.mjs --status

# Refund all expired open channels past maxDuration
node recover.mjs
```

---

## CLI Reference

### `farm_multiturn.mjs`

| Flag | Default | Description |
| :--- | :---: | :--- |
| `--channels N` | `15` | Maximum number of successful channels to complete before exiting. |
| `--escrow FLOP` | `0.55` | Escrow locked per compute channel (min `0.51`). |
| `--turns N` | `25` | Maximum chained turns per channel (`1–40`). |
| `--max-tokens N` | `16` | Max completion tokens per turn (`8–1024`). |
| `--max-fee MULT` | `45` | Maximum acceptable `NextFeeMultiplier` ceiling (set `105` during 100× congestion). |
| `--claim-every N` | `2` | Trigger async faucet refill every `N` settled channels (`0` disables auto-refill). |
| `--claim-tries N` | `120` | Maximum `503` retry attempts per faucet refill cycle. |

### `spend_multiturn.mjs`

| Flag | Default | Description |
| :--- | :---: | :--- |
| `--escrow FLOP` | `0.55` | Channel escrow amount in FLOP. |
| `--turns N` | `25` | Target chained turns (`1–40`). |
| `--max-tokens N` | `16` | Output token budget per turn (`8–1024`). |
| `--max-fee MULT` | `45` | Fee multiplier safety ceiling. |
| `--miner SS58` | *(auto)* | Pin a specific miner SS58 address instead of auto-ranking. |

---

## Troubleshooting

| Symptom / Error | Cause | Resolution |
| :--- | :--- | :--- |
| `503 faucet_busy` | Faucet queue is saturated | Normal — `claim_async.mjs` automatically retries using the **same nonce** and a exact server `Retry-After` + `0.5–2.5s` jitter (configurable via `--min-wait`). |
| `403 agent_spend_missing` | No new settled spend (`≥ 0.50 FLOP`) since last faucet grant | Settle at least 1 channel via `spend_multiturn.mjs` or `farm_multiturn.mjs`, then claim again. |
| `429` / `ip_cooldown` | Cloudflare or daily IP grant cap (`3/24h`) reached | Stop claiming and wait for the cooldown window to reset. |
| `RequiredToplocEvidenceMissing` | Miner did not submit TOPLOC commitment within `600s` | Script skips `force-settle` to save gas; escrow is refunded automatically once `maxDuration` elapses. |
| Stuck `open` channels | Channel waiting for `openedAt + maxDuration` | Run `node recover.mjs --status` to check remaining blocks, or let `farm_multiturn.mjs` auto-recover. |

---

## Security Model

- **In-Memory Passphrases Only**: Passphrases are read via masked/hidden stdin prompts and passed to child scripts over stdin pipes — never via CLI arguments (preventing process-table exposure) and never written to disk or shell history.
- **No Shell Injection Surface**: Child processes invoke `process.execPath` directly without `shell: true`.
- **Isolated Key Storage**: Private keys are stored outside the repository (`~/.technocore/identity.pem` and `~/.flop/keystore.json`) with `0600` permissions.
- **Encrypted Transport**: All RPC, mailbox, and reader connections use `wss://` and `https://`.
- **Testnet Disclaimer**: FLOP Testnet tokens have no monetary value. Always use dedicated testnet credentials.

---

## License

Released under the [MIT License](LICENSE).
