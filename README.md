<div align="center">

# FLOP Multi-Turn Farmer

**Standalone Node.js automation suite for high-efficiency FLOP Testnet compute channels, async faucet compounding, and permissionless escrow recovery.**

[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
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

Instead of burning on-chain gas on low-compute single-turn channels, this toolkit batches **up to 25 chained (configurable to 40) long-context inference turns** inside a single `0.55 FLOP` channel on top-calibrated miners, pairing settled work with **async faucet refills** and **permissionless escrow recovery**.

### Why Turbo `G_n` Multi-Turn?

| Strategy (0.55 FLOP Escrow, `qwen/qwen3-14b`) | Turns | Initial Context | Est. Verified `G_n` | Est. Vouchers / Channel | Efficiency vs 1-Turn |
| :--- | :---: | :---: | :---: | :---: | :---: |
| Single-turn baseline | 1 | ~200 tokens | ~10,000 | ~0.0002 | 1× |
| Standard multi-turn | 15 | ~300 tokens | ~1,040,000 | ~0.021 | ~105× |
| **Balanced Turbo (default)** | **25** | **38,889 chars, roughly 10–12k tokens depending on tokenizer (`/no_think`)** | **~9,000,000** | **~0.18** | **~900×** |
| **High-Throughput Turbo** | **35–40** | **same dossier (`/no_think`)** | **~12,500,000–14,500,000** | **~0.25–0.29** | **~1,350×** |

> All profiles pay the **exact same** on-chain open & settle transaction fees.
>
> **These `G_n` and voucher figures are estimates from observed testnet runs, not guarantees.** Metering, voucher, faucet, and fee rules can change; miner behavior and calibration also affect results. This toolkit is not production software and has not been audited.

---

## Architecture

```mermaid
flowchart LR
    A[Discover Miners] --> B[Pre-Flight Checks<br/>cap_gflops · nonce · HTTP ping]
    B --> C[Open 0.55 FLOP Channel]
    C --> D[Chained Turns<br/>~31.2k Token Safety Brake]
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
| `claim_async.mjs` | Claims starter (`+5 FLOP`) and refill (`max(10 FLOP, 2× spend)`) grants via the async claim lane (`async: true` + receipt polling, receipt persisted for resume; with a saved receipt each session first sends one identical re-POST — same address+nonce+signature, idempotent per the official SDK/llms.txt contract, never pays twice — to reconcile before polling) with SDK-mirroring outcome handling: only `queue:"busy"` retries the same nonce, other `faucet_busy` advances nonce+1, definitive unpaid failures take a fresh nonce, and ambiguous outcomes stop with state preserved for reconciliation. |
| `spend_multiturn.mjs` | Executes a single hardened multi-turn compute channel with high-cap miner ranking, a 6-section / 36-appendix technical dossier (38,889 chars, `lib/dossier.mjs`), and an automatic ~31.2k-token safety brake. |
| `farm_multiturn.mjs` | End-to-end automated loop orchestrating **Multi-Turn Spend ↔ Auto-Refill Faucet ↔ Permissionless Escrow Recovery**. |
| `recover.mjs` | Inspects open channels (`--status`) and executes permissionless `computeChannel.timeout` refunds for any channel past `maxDuration`. |
| `supervisor.py` | Optional 24/7 orchestration: up to 3 parallel recipe workers (escrow 0.69, 30k repeat prompt, 8 turns, `max_tokens 8`), 5 FLOP reserve gate, miner cap/close-margin gate, per-worker journals, staggered opens, claim after settle, and reserve/retry claims that re-check balance inside the claim lock so stale queued claims never fire. Configured entirely via env vars (see §4); no address or secret is baked in. |

---

## Built-In Safeguards

- **Allowance-Cap Miner Ranking**: Miners are ranked by settlement allowance cap (Gn/block) first — explicit allowance fields when the directory provides them, otherwise the observed `cap_gflops/20` proxy (cap_gflops 167,818 → snapshotCap 8,390 Gn/block on 2026-12-21) — then `cap_gflops ≥ 140,000` tier, longer `maxDuration`, low load, and free slots. Allowance cap, not raw compute cap, decides whether verified turns can settle inside the channel window.
- **Zero-Gas Pre-Flight Filtering**: Verifies on-chain `minerCalibrated()`, checks `usedOfferNonces`, and pings the miner HTTPS endpoint before locking escrow.
- **Context-Window Safety Brake**: Dynamically estimates cumulative prompt + completion tokens and cleanly transitions to settlement before approaching `qwen/qwen3-14b`'s `32,768`-token ceiling.
- **Transient Fault Tolerance**: Automatically retries transient `500`/`502`/`503` queue spikes and re-opens dropped `/session/open` state during turns. Allowance waits poll snapshots over **HTTPS RPC only** (WSS disconnects `1006` on this machine and killed an allowance wait mid-flight on 2026-12-21); HTTPS snapshot failures retry/reconnect without killing the process or re-running turns.
- **100% Cooperative Close Only**: Refreshes `x-flop-session-challenge` prior to `/session/close`, allows a full `600s` TOPLOC upload window, checks if the miner already settled from checkpoint, and **never invokes `force-settle`** (preventing `RequiredToplocEvidenceMissing` reverts and wasted gas).
- **Anti-Loss Refund Guard (`recover.mjs`)**: Checks live `paymentInfo` gas fees before calling `computeChannel.timeout` and automatically skips any refund where `timeout fee ≥ escrow` (override with `--force`), preventing net-negative gas spend at 100× fees.
- **Infrastructure Preflight Gate**: Before opening any new channel, an RPC leg (WSS **or** HTTPS — HTTPS is the automatic fallback on hosts where WSS disconnects repeatedly, observed `1006` on 2026-12-21 while HTTPS answered balance/fee/reconciliation) must connect and answer a query, pending/open state must be proven either by a reader returning valid compute-channels data **or** by the write-ahead journal gate (which runs before preflight and stops on any unproven open) plus computeChannel storage readable at a finalized head over HTTPS RPC (readers are flaky from some hosts — observed valid one minute, down the next on 2026-12-21, and a full channels storage scan is impractical: state discarded mid-scan; reader down with chain storage readable is a warning, both down fail-closes), and faucet `/health` must report `ready` — unless the balance already covers escrow + a 1.25 FLOP fee buffer (observed open fee ~1.16 FLOP at ~100×), in which case faucet health is a warning because no claim is needed to fund this channel. RPC and pending-channel proof always fail-closed for new escrow. Any required leg failing (or unverifiable) means no channel is opened; the farm waits and re-checks every 60s. Refill claims may still run — only escrow is gated. Resuming a journal-proven open channel opens no new escrow, so faucet/reader failures are warnings there; the RPC leg still fail-closes resume. `--skip-preflight` is the explicit emergency override and logs what it skipped.
- **Session Stage Budget**: SDK 0.17.2 hardcodes 60s aborts in its direct-session runtime (info/open/turn) with no configuration option. Idempotent session stages (resolve-identity, snapshot, session-info, session-open, turns) log timestamped start/ok/fail lines and retry transient timeout/network errors inside an overall budget (default 300s; `--session-timeout MS` or `FLOP_SESSION_TIMEOUT_MS`, clamped 60s–900s), so slow-but-alive hosts are not killed by a single 60s abort and the next timeout shows exactly which stage stopped.
- **Write-Ahead Open Journal (core invariant)**: No second value-moving transaction while the previous outcome is unproven. Opens use the SDK's journaled mortal-era `prepare()`; before broadcast, `~/.flop/open-journal.json` (`0600`) records the SessionKey seed, txHash, accountNonce, and era. Unknown outcomes exit with code **75** and the farm stops total (no retry). The next run reconciles from chain storage / tx scan / accountNonce+era expiry: proven open resumes turns from the journal seed, provably dead (nonce unconsumed past era, or dispatch failed) clears, anything else stays stopped. `--clear-pending` is operator-only after manual verification.
- **Channel Duration**: Default `maxDuration` is 1800s (was 900s): session-open stalls observed on this machine (146s) plus the 300s session budget, turns, allowance, and cooperative close must fit inside the channel window, or the channel retires (409) before settle. Offer filtering still requires the miner's signed offer `maxDuration` to support the requested duration; override with `--max-duration`. Escrow stays locked until expiry if a channel fails, so longer duration trades slower recovery for a completable window.
- **Allowance-Safe Turn Budget (machine profile)**: Total verified Gn is braked at `min(snapshotCap, currentCap) × 650` blocks, not a fixed 25 turns. Two channels on 2026-12-21 verified 24–25 turns (~365k Gn/turn, ~9M Gn) at caps 7,419/8,390 Gn/block, needing ~1,089–1,182 allowance blocks; both retired (409) before cooperative close. At those caps the 650-block budget is ~4.82M/5.45M Gn, about **13–14 effective turns**. The pre-turn brake projects the next turn from the observed average and stops to settle before exceeding the budget.
- **Verified-Turn Checkpoint Resume**: Every verified turn durably checkpoints `{turnsOk, totalGn, finalRoot, claimedMeasuredRoot, stage: allowance_close}` into the open journal before its ack. Resume of such a journal goes straight to allowance/cooperative close for the same channel (claim re-signed from the journal seed) and never calls `/session/open` again. Logs print `[channel-window]` evidence (`openedAt`, `authoredOpenedAt`, `maxDuration`, `snapshotCap`, `currentCap`, finalized block, wall-clock) at open, turns-done, and during allowance so the retirement window is proven from data.
- **Allowance Cap Fallback**: Later channel snapshots can report `snapshotCap=0` (observed 2026-12-22); the binding cap is the one at open, so it is persisted into the journal at open and used as the allowance fallback. Resuming after an unknown open (journal never stored it) estimates `snapshotCap = currentCap/32` (observed 167,818 → 5,244 Gn/block). Without this the allowance looks instantly satisfied and cooperative close hangs on the miner until its 600s timeout.
- **Retired cap0 Channel**: A channel whose open snapshot reports `snapshotCap=0`, whose `/session/open` immediately returns `409 channel retirement requires reconciliation`, and which has zero verified turns and no checkpoint (observed 2026-12-22, escrow 0.69, `lockedComputeConsumed=0` on chain) can never earn a voucher; resuming it loops the same 409 and blocks the worker slot. Only that full proven pattern marks the journal `retired-cap0` (channelId, escrow, openedAt, maxDuration, expiryBlock recorded for refund tracking after expiry; evidence is kept, not deleted) and frees the slot. `snapshotCap=0` alone never retires (healthy later snapshots report it), and 409 after verified turns stays on the checkpoint allowance/close path. The supervisor treats `retired-cap0` as terminal, like `dead`/`settled`.
- **Era-Bounded Tx Reconciliation**: The journaled open tx is scanned inside its mortal-era window `[eraBirth, eraBirth+eraPeriod]`, not only the last 90 blocks — an older open otherwise stays `unknown` forever and resume loops without progress (observed 2026-12-22).
- **Circuit Breakers**: Caps consecutive failures (`3×`) and pending open channels (new escrow stops when recent open channels exceed `--max-parallel`, default 3, so the intended 3 parallel workers can open; resuming a journal-proven channel is never blocked by that count). An unreconciled open stops the whole farm (no 30s retry into a second escrow), and a balance drop beyond `--max-loss` (default `2× escrow + 0.5 FLOP`) with no channel settled in the run also stops it. The checkpoint records `pendingOpen`/`stopReason` so resume cannot repeat the loss blind.

> **Status (2026-12-22):** Safeguards above are implemented and covered by unit tests (`npm test` 70/70, `npm run check` clean). Proven live on this machine: journaled `prepare()` opens, unknown-outcome reconciliation from chain, checkpoint resume to allowance/cooperative close, and settled channels (recipe below: 7 turns / 7,587,706 Gn / ~0.152 vouchers, then 8/8 turns / 8,671,664 Gn per channel in 3-parallel operation). Failure mode remains fail-closed (`unknown` → stop/resume), never a second escrow.

---

## Requirements

- **Node.js ≥ 22** (required by the pinned `@flop-labs/cli`) ([nodejs.org](https://nodejs.org/))
- **Git**
- Works natively on **Windows PowerShell**, **Linux / WSL Ubuntu**, and **macOS** (no Python required).

---

## Quick Start

### 1. Clone & Install

```bash
git clone https://github.com/dndxtz/flop-multiturn-farmer.git
cd flop-multiturn-farmer
npm ci   # exact pinned dependencies from the committed package-lock.json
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

The claim nonce is persisted to `~/.flop/claim-state.json` (`0600`) **before** the first POST and updated after each attempt. If the process is killed during `faucet_busy` retries, rerunning `claim_async.mjs` (or the farm) automatically resumes the saved nonce and, if a receipt is present, first sends ONE identical re-POST (same address+nonce+signature+`async: true`; idempotent per the official SDK/`llms.txt` contract — repeating it never pays twice, and a fresh nonce is only taken after a final outcome) to reconcile, then polls the receipt status. This un-sticks claims whose receipt-status endpoint returns gateway `502`s while the claim record is still reconcilable (observed 2026-12-22); `faucet_busy` with `queue:"busy"` (or `signing_held`) repeats the identical re-POST after exactly `Retry-After` within the tries budget — the POST route answers definitively even while receipt-status stays gateway-`502`, so status polling must not block that retry lane — while gateway/unknown re-POST outcomes keep the receipt and state untouched and resume polling after exactly `Retry-After`, `502 transfer_failed` takes a fresh nonce, and `429` stops. The re-POST happens at most once per attempt, never per poll; on definitive success the state is marked `finalized` so the next claim takes a fresh nonce (the SDK nonce is per-claim; same-nonce retry is only for unknown outcomes — a nonce already paid by the faucet must never be reused, including when the grant was finalized outside this script, e.g. a manual curl loop, in which case mark the state finalized from the receipt evidence), cleared on definitive rejection, and kept on busy/unknown/`429` outcomes. Use `--state PATH` to relocate it or `--fresh` to ignore a saved nonce. `node claim_async.mjs --status --address <SS58>` is read-only and needs no passphrase.

### 4. Start Automated Farming

**Balanced Mode (Recommended — 25 turns, estimated ~0.18 vouchers/channel):**
```bash
node farm_multiturn.mjs --channels 20 --escrow 0.55 --max-fee 105 --claim-every 1
```

**Repeat-Prompt Recipe (observed ~0.15–0.17 vouchers/channel, 2026-12-22):** a ~30k-token prompt repeated as fresh context every turn, 8 turns, `max_tokens 8` + `/no_think`, ~1,083,958 Gn/turn (~8.54M Gn/channel target). The allowance brake is widened to `--safe-blocks 1750` so all 8 turns fit at snapshotCap ~5,244 Gn/block, and the channel window is requested at `--max-duration 2400`:

```bash
node spend_multiturn.mjs --escrow 1.18 --turns 8 --max-tokens 8 --max-fee 105 \
  --safe-blocks 1750 --prompt-tokens 30000 --repeat-prompt \
  --max-duration 2400 --max-parallel 3 --journal ~/.flop/journal-w0.json
```

Escrow must clear the miner's live `minEscrow`: the original 0.69 FLOP recipe escrow had **no matching miner** on 2026-12-22 (lowest `minEscrow` 0.96, high-cap miners 1.18), so operations fell back to **1.18 FLOP** on high-cap miners rather than forcing an unopenable channel. Parallel operation runs up to **3 workers**, each with its own `--journal` file (per-worker write-ahead journal + checkpoint), opens staggered so account nonces never race, a **5 FLOP balance reserve** kept untouched, and a faucet refill claim immediately after each settle. That supervisor orchestration is `supervisor.py` in this repo; the flags above are the per-worker contract it drives.

Farm progress is checkpointed atomically to `~/.flop/farm-state.json` (`0600`) after each settled channel and successful claim. Rerunning with the same address and parameters resumes an incomplete run; a completed run (or `--fresh`) starts over. Use `--state PATH` to relocate the checkpoint.

**Supervisor 24/7 (`supervisor.py`, optional):** fill in your own configuration via environment variables — nothing personal is baked into the script. `FLOP_ADDRESS` (your testnet SS58 address) is required and the supervisor refuses to start without it. Your passphrase stays in a local file (`0600`) and is only ever fed to child processes over stdin; it is never committed, logged, or sent anywhere.

```bash
# 1. Put your testnet passphrase in a local file (never commit it):
#    ~/.flop/passphrase   (chmod 600)
# 2. Run with your own address:
FLOP_ADDRESS=5YourOwnTestnetAddress... python3 supervisor.py
# detached: FLOP_ADDRESS=5... setsid nohup python3 supervisor.py >> supervisor.out 2>&1 &
```

| Env var | Default | Meaning |
| :--- | :--- | :--- |
| `FLOP_ADDRESS` | — (required) | Your testnet SS58 address. |
| `FLOP_PASSPHRASE_FILE` | `~/.flop/passphrase` | Local passphrase file, read on this machine only. |
| `FLOP_ESCROW` | `0.69` | Escrow per channel (FLOP). Must clear live miner `minEscrow`. |
| `FLOP_MAX_PARALLEL` | `3` | Parallel workers, each with its own journal. |
| `FLOP_RESERVE` | `5.0` | Balance reserve (FLOP) never spent on channels. |
| `FLOP_REPO_DIR` | supervisor.py's directory | Repo checkout the workers run from. |
| `FLOP_SUPERVISOR_DIR` | `~/.flop-supervisor` | Supervisor state/log/segment/lock directory. |
| `FLOP_HOME` | `~/.flop` | Per-worker journals + miner bans directory. |

Individual paths can be overridden with `FLOP_FARM_LOG`, `FLOP_SUPERVISOR_LOG`, `FLOP_SEGMENT_DIR`, `FLOP_SUPERVISOR_STATE`, `FLOP_SUPERVISOR_METRICS`, and `FLOP_SUPERVISOR_LOCK`. Supervisor state/logs/segments are gitignored. Testnet only — never point this at a mainnet wallet or reuse a mainnet passphrase.

**Dry run (validate keystore, balance, fee, pending channels, and miner discovery; no claim, channel, or transaction):**
```bash
node farm_multiturn.mjs --channels 20 --escrow 0.55 --max-fee 105 --claim-every 1 --dry-run
node spend_multiturn.mjs --dry-run
```

**High-Throughput Turbo Mode (40 turns, `max-tokens 16`, estimated ~0.25–0.29 vouchers/channel):**
```bash
node farm_multiturn.mjs --channels 20 --escrow 0.55 --turns 40 --max-tokens 16 --max-fee 105 --claim-every 1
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
| `--state PATH` | `~/.flop/farm-state.json` | Checkpoint file for resume. |
| `--fresh` | off | Ignore any existing checkpoint and start from channel 0. |
| `--dry-run` | off | Validate only; send no claim, channel, or transaction. |
| `--skip-preflight` | off | Emergency override of the infrastructure preflight gate (logged). |
| `--session-timeout MS` | `300000` | Overall retry budget for idempotent session stages (SDK hardcodes 60s aborts). |
| `--max-loss FLOP` | `2× escrow + 0.5` | Circuit breaker: stop if balance drops more than this with no channel settled this run. |
| `--keystore` / `--key PATH` | `~/.flop/keystore.json` / `~/.technocore/identity.pem` | Keystore and DID identity paths. |

### `spend_multiturn.mjs`

| Flag | Default | Description |
| :--- | :---: | :--- |
| `--escrow FLOP` | `0.55` | Channel escrow amount in FLOP. |
| `--turns N` | `25` | Target chained turns (`1–40`). |
| `--max-tokens N` | `16` | Output token budget per turn (`8–1024`). |
| `--max-fee MULT` | `45` | Fee multiplier safety ceiling. |
| `--miner SS58` | *(auto)* | Pin a specific miner SS58 address instead of auto-ranking. |
| `--dry-run` | off | Validate balance/fee/pending/miner reachability; open no channel. |
| `--skip-preflight` | off | Emergency override of the infrastructure preflight gate (logged). |
| `--session-timeout MS` | `300000` | Overall retry budget for idempotent session stages (SDK hardcodes 60s aborts). |
| `--clear-pending` | off | Clear a saved unreconciled-open marker after manual verification. |
| `--max-parallel N` | `3` | Intended parallel workers; new escrow stops when recent open channels exceed this. Resume is never blocked by the count. |
| `--max-duration SEC` | `1800` | Requested channel window; miner offer must support it (supervisor recipe uses `2400`). |
| `--safe-blocks N` | `650` | Allowance brake width: total Gn target = cap × N blocks (recipe uses `1750`). |
| `--prompt-tokens N` | `0` | With `--repeat-prompt`, target prompt size in tokens (clamped ≤ 31000). |
| `--repeat-prompt` | off | Repeat the ~30k-token dossier as fresh context every turn (`/no_think`). |
| `--journal PATH` | `~/.flop/open-journal.json` | Per-worker journal path for parallel operation; pending marker derives from it. |

---

## Configuration

Endpoints default to the public FLOP testnet services and can be overridden by environment or CLI flags (CLI wins). Comma-separated values are accepted where a list makes sense.

| Env | CLI | Default |
| :--- | :--- | :--- |
| `FLOP_RPC_URLS` / `FLOP_RPC_URL` | `--rpc` | `wss://testnet.flop.network,https://testnet.flop.network` (HTTPS fallback) |
| `FLOP_SESSION_TIMEOUT_MS` | `--session-timeout` | `300000` (session-stage retry budget, clamped 60s–900s) |
| `FLOP_READER_URLS` / `FLOP_READER_URL` | `--reader` | `https://testnet-reader.flop.network`, `https://testnet.flopscan.io` (claim) |
| `FLOP_FAUCET_URL` | `--faucet` (claim/farm) | `https://faucet.flop.network` |
| `FLOP_FLOPMESH_MINERS_URL` | `--flopmesh-miners` | `https://flopmesh.com/api/miners` |
| `FLOP_INDEXER_URL` | `--indexer` | `https://flopmesh.com` |
| `FLOP_MINER_BLACKLIST` | `--blacklist` | built-in blacklist plus your additions |
| `FLOP_DEBUG=1` | — | Log otherwise-swallowed errors to stderr. |

## Dependencies & SDK Limitation

Dependencies are **exact-pinned** in `package.json` with a committed `package-lock.json` (`@flop-labs/cli` 0.12.4, `@flop-labs/sdk` 0.17.2, `@polkadot/keyring`/`util`/`util-crypto` 14.0.3); install with `npm ci`.

The compute-channel session machinery this toolkit needs is **not** part of `@flop-labs/sdk`'s public package exports (only `connectFlopApi` is). Those internal `dist/compute-channel/*` modules are therefore loaded through `lib/sdk.mjs`, which verifies the installed SDK is exactly the pinned/tested version and that every required export exists, failing with a clear compatibility error otherwise. Upgrading the SDK requires re-testing and updating that adapter.

## Tests

```bash
npm test        # node:test suite: prompt/line-reader, miner ranking, claim/recover/guard
                # decisions, BigInt amounts, state resume, SDK pin
npm run check   # node --check on every .mjs file
```

## Troubleshooting

| Symptom / Error | Cause | Resolution |
| :--- | :--- | :--- |
| `503 faucet_busy` | Claim capacity full | Normal — with `queue:"busy"` the attempt was not forwarded and `claim_async.mjs` retries the **same nonce**; without it the nonce advances by 1 (it may be recorded as failed). Both wait exactly `Retry-After` with no added jitter/backoff (extra wait after retry loses the queue slot; min-wait floor still applies). Ambiguous 5xx/network outcomes stop as `unknown` with state preserved — reconcile, never blindly re-claim with a fresh nonce. With a saved async receipt, the next session reconciles via one identical re-POST (idempotent, same nonce) before resuming receipt polling. |
| `403 agent_spend_missing` | No new settled spend (`≥ 0.50 FLOP`) since last faucet grant | Settle at least 1 channel via `spend_multiturn.mjs` or `farm_multiturn.mjs`, then claim again. |
| `429` / `ip_cooldown` | Cloudflare or daily IP grant cap (`3/24h`) reached | Stop claiming and wait for the cooldown window to reset. |
| `RequiredToplocEvidenceMissing` | Miner did not submit TOPLOC commitment within `600s` | Script skips `force-settle` to save gas; escrow is refunded automatically once `maxDuration` elapses. |
| Stuck `open` channels | Channel waiting for `openedAt + maxDuration` | Run `node recover.mjs --status` to check remaining blocks, or let `farm_multiturn.mjs` auto-recover. |

---

## Security Model

- **Passphrase Handling**: The passphrase is entered once via a masked/hidden prompt — or supplied as one stdin line with `FLOP_PASSPHRASE_STDIN=1` (e.g. `FLOP_PASSPHRASE_STDIN=1 node farm_multiturn.mjs ... < ~/.flop/passphrase`) — and kept in memory by the farm. Child scripts receive it over a **stdin pipe** with `FLOP_PASSPHRASE_STDIN=1`; it is never placed in child argv or child environment. Legacy `FLOP_KPASS` / `TECHNOCORE_PASS` environment variables are still accepted when you run a script manually, but the farm never sets them. The scripts themselves never write the passphrase to disk; if you keep a passphrase file, protect it with `0600` and never commit it.
- **No Shell Injection Surface**: Child processes invoke `process.execPath` directly without `shell: true`.
- **Isolated Key Storage**: Private keys are stored outside the repository (`~/.technocore/identity.pem` and `~/.flop/keystore.json`) with `0600` permissions.
- **State Files**: `~/.flop/claim-state.json` and `~/.flop/farm-state.json` contain address, nonce/progress, and parameters. The open journal (`~/.flop/open-journal.json`, or per-worker `--journal` paths such as `~/.flop/journal-w0.json`) additionally contains the channel **SessionKey seed — treat it as a secret**: never commit, share, or copy it into chat/logs. All state files are written atomically with `0600` permissions, and `.gitignore` covers claim/farm state, journals (`open-journal.json`, `journal-*.json`), and pending markers.
- **Encrypted Transport**: Default RPC, mailbox, and reader connections use `wss://` and `https://`. If you override endpoints, keep them encrypted and trusted.
- **Testnet Disclaimer**: FLOP Testnet tokens have no monetary value. Always use dedicated testnet credentials.

---

## License

Released under the [MIT License](LICENSE).
