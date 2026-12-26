<div align="center">

# FLOP Multi-Turn Farmer

**Node.js automation suite (plus an optional Python 3 supervisor) for high-efficiency FLOP Testnet compute channels, async faucet compounding, and permissionless escrow recovery.**

[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Supervisor](https://img.shields.io/badge/Supervisor-Optional%20Python%203-blue)](supervisor.py)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20Linux%20%7C%20macOS-lightgrey)](#quick-start)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

</div>

> [!WARNING]
> **Testnet only.** FLOP Testnet tokens have no monetary value. Use a dedicated testnet identity and passphrase — never reuse a mainnet seed phrase, password, or wallet. This toolkit is not production software and has not been formally audited.

## Table of Contents

- [Overview](#overview)
- [Architecture](#architecture)
- [Components](#components)
- [Safety and Reliability](#safety-and-reliability)
- [Requirements](#requirements)
- [Quick Start](#quick-start)
- [CLI Reference](#cli-reference)
- [Configuration](#configuration)
- [Dependencies and SDK Limitation](#dependencies-and-sdk-limitation)
- [Tests](#tests)
- [Troubleshooting](#troubleshooting)
- [Security Model](#security-model)
- [Prompt Mode](#prompt-mode)
- [License](#license)

---

## Overview

**FLOP Multi-Turn Farmer** is a cross-platform Node.js toolkit (with an optional Python 3 supervisor for 24/7 operation) built specifically for the FLOP Testnet `G_n`-metered voucher economy:

```text
Agent Vouchers = min(escrow, G_n processed × fixed price)
```

The current proven recipe repeats a **~31k-token prompt as fresh context every turn**, adaptive **8-40 turns** (`max_tokens 8` + `/no_think`; allowance/window/tariff brakes stop weaker channels near the floor) inside a single escrow channel (**adaptive tiers `0.8 -> 0.96 -> 1.18 FLOP`**, tiers are escrow **ceilings** — escrow is job-sized at signing (`planned escrow is canonical-job-sized at signing (approximately min(ceiling, max(minEscrow, ceil(voucherEst/0.75))), then tariff-brake/turn-shrink, close-margin replan, planned-escrow floor, and exact slot-target rules apply)`, 0.27 at the floor), chosen across tiers mainly by expected voucher per capital (with a roomy-pool exception and tier-offset escalation after pre-open failure) (planned escrow + open-path fee + tip) per allowance-hour with a bounded finish-tier factor, voucher floor **0.20 first pass, 0.09 fallback same scan** only when nothing serves at 0.20 (`FLOP_MIN_VOUCHER_EST` / `--min-voucher-est` set the first-pass floor; 0 disables)), runs up to **2 channels in parallel** by default (**one active/PendingAck/closing channel per operator**; parallel means different operators), uses a **5 FLOP reserve gate for new opens** (not an absolute guarantee that balance can never fall below 5 from fees, already-open channels, or manual actions), and runs a claim cycle: spend -> cooperative settle -> accumulate reader settled spend >=8.5 (gross escrow >=10) -> start one background claim session once estimated refill reaches the **20 threshold** (often 20-30 in practice, but 30 is not a code cap) before balance reaches reserve pressure -> spend again (minimum unlock 0.425 / minimum refill 10 is only the eligibility floor, not the target; escrow stays job-sized, no forced escrow floor). `supervisor.py` drives that full orchestration by default; bare `spend_multiturn.mjs` shares the single-channel prompt/turn defaults but is one channel with a 0.8 escrow ceiling and does not itself provide supervisor tier selection, reserve gating, background claims, slot targets, or operator reservation.

**Simple -> run -> adapt -> stay consistent -> succeed.** Idle mints voucher 0, so the gate is a simple two-pass scan: jobs expecting >=0.20 voucher first, and only if none passes the core gate in the same scan, a small fallback job >=0.09 (the band that settled 3/3 cooperatively at voucher 0.091/0.137/0.109, escrow 0.13/0.19/0.15) with job-sized escrow. Core safety is unchanged at both passes — calibration ACTIVE on-chain, fresh queue/session evidence pre-sign, third-party miner, operator diversification, allowance fit, disproportionate big-escrow rejection, supervisor unknown-miner planned-escrow cap, reserve/circuit-breaker brakes — and the supervisor passes the exact floor it picked at to spend, so pick and pre-sign never flap against each other. Adapt from settled evidence, stay consistent, accumulate voucher.

### The agent loop (2026-12-23)

```text
spend escrow (job-sized) on a miner that is actually serving
-> cooperative settle (agent + miner both sign)
-> verify on-chain: Agent voucher mint delta / 2e-8 = aggregateGn
   (settle counts only when mintDelta > 0)
-> accumulate reader settled spend >= 8.5 across settles (gross escrow >= 10)
-> claim once estimated refill reaches the 20 threshold at a favorable faucet window
   (floor(2 x gross settled escrow; reader settled spend is 85% of escrow), minimum 10 eligibility floor,
   cap 100 / rolling 24h; do not wait for 30 at refill 20-29,
   a larger accumulated refill may exceed 30 subject to the rolling cap; queue
   admission is never guaranteed — busy_queue can still reject)
-> spend again
```

Balance is fuel, voucher is score. Balance falls from open fees
(~1.2 FLOP at ~100x fee multiplier, temporary) plus escrow
distribution at settle; vouchers only mint, in full per completed
job (`min(escrow, aggregateGn x 2e-8)`), and never decrease.
Holding faucet balance earns nothing: settled spend unlocks the
next refill, and only cooperative settlement counts as settled.
Timeout, forced, or own-channel settlement earns the miner
nothing and mints no agent voucher.

Selection is serving-first, announcement last:

- **Pre-sign serving gate**: third-party miner, calibration
  **active on-chain** (`hwCalibration.benchmarkBurstCaps` lease
  unexpired; a directory cap or signed offer is not proof),
  `waiting = 0`, `waiting + in_progress <= 12`, free slots >= 3,
  utilisation <= 75%, `/session/info` challenge answering within
  2.5s, and the queue re-checked on a fresh directory row seconds
  before signing. No preferred/strict-miner bypass: a busy chosen
  miner waits, escrow is never the probe.
- **Finish-and-sign ranking**: inside the serving pool, proven
  cooperative settlers receive a bounded finish-tier advantage (own outcomes ledger
  `~/.flop/miner-outcomes.json`, per miner/operator; a coop-settle
  is recorded only in `main()` after on-chain mintDelta > 0 proof —
  a channel leaving Open via Expired/ForceSettled, or close delivery
  merely returning, never earns finishTier 4), finish tier is not an absolute sort: it is a bounded factor and a tiebreak inside a 1% score bucket.
  Only an explicit cooperative-close refusal / no-submitter
  failure bans 24h; ambiguous SDK/RPC reconciliation failures and
  miner 409 "close is in progress" never record close-fail, because
  they do not prove the miner refused to sign. Force-settle is
  never used.
- **Model that is actually serving**: escrow tiers default
  `0.8 -> 0.96 -> 1.18`; ~0.8 is enough single-turn, and the gate
  is sized to the serving model (8 substantive turns of that
  model fitting its allowance window, duration >= 1800 for normal slots, >= 2400 for escrow-target slots) instead
  of forcing every model through a 14b-shaped Gn target. A
  smaller model that settles beats waiting for a perfect model
  that never appears in the picker. Long structured prompts meter
  far more Gn than tiny ones; the recipe prompt is a structured
  dossier with an extraction question per turn.
- **Efficiency ranking**: miners
  and escrow tiers are scored by expected voucher per
  (escrow + open fee) per allowance-hour, using observed
  per-model Gn/turn at the 31k recipe prompt (qwen3-4b 455,018;
  qwen3-8b 671,363; qwen3-14b 1,145,044) and respecting offer
  `maxTurns`. The cheapest tier no longer wins by default when
  its pool is low-cap small models: a 1.18-tier 14b channel can
  be ~2x more voucher-efficient per fee-hour than a 0.8-tier 4b
  channel, and its refill unlock is 2x the larger escrow. The
  allowance brake budget is dynamic (`maxDuration - closeMargin`
  blocks when the window is known, fail-closed to safe-blocks
  otherwise) instead of a fixed 1500-block cap that truncated
  settleable turns.
- **Miner-level proven first**: finish tier 4 is a miner that
  itself acked and cooperatively settled with us (miner-level
  outcomes ledger); tier 3 is only operator-level proof, the
  specific miner unproven. Observed 2026-12-24: an
  operator-proven surfai miner at queue 1/free 15 never acked
  force-open, escrow locked to expiry. Ranking and cross-tier selection price tier 4 above tier 3 with a bounded factor/tiebreak, not as an absolute override of efficiency.
- **Signer health and queue headroom**: efficiency is multiplied
  by serving headroom `free/(in_progress+free)` (force-open
  miners without a signed offer take a further 0.85), so a
  maxed-out queue-12/free-4 miner no longer wins on raw cap
  alone. A session-open 503 whose body says the miner signer is
  fenced / has a nonce gap / takes no new session is classified
  as a miner session failure (recorded + banned), not as our
  RPC fault; generic 502/503/504 and fetch failures stay
  excluded. Observed 2026-12-24: the cap winner's signer was
  fenced, 42 session-open attempts 503'd, 0 turns, escrow
  locked to expiry while `/session/info` challenge passed.
- **Verify on-chain, not from the client**: voucher totals read
  the Agent stream only; spend captures the total before the job
  and polls mint delta after close. Mint delta zero means **not
  settled**, whatever the session said: the journal stays
  `close-unverified`, no refill is claimed, and the supervisor
  counts a settle only on `settled-verified` with mintDelta > 0.
- **Locked channels**: check channel state on-chain first.
  Recovery (`computeChannel.timeout`) fee can exceed a small
  escrow (observed fee ~1.392 vs escrow 0.69); the anti-loss
  guard in `recover.mjs --status` shows state, age, escrow, and
  estimated fee before any transaction, and skips net-negative
  recoveries unless `--force` is passed explicitly.

### Highlights

- **Proven recipe operation** — adaptive 8-40 repeat-prompt turns per channel, up to 2 workers in parallel by default on **different operators**, 5 FLOP reserve gate, claim cycle accumulated to the estimated refill 20 threshold (reader settled >=8.5, gross escrow >=10) before claiming at a favorable window.
- **Fail-closed by design** — a write-ahead journal records every channel open before broadcast; an unproven outcome stops the farm instead of risking a second escrow.
- **Miner allowance gate** — escrow only locks on miners whose allowance cap can settle the gate-plan target (at least 4 gate turns, allowance target capped at 8 model turns) inside the channel window, with close margin to spare.
- **Self-reconciling faucet claims** — persisted nonce/receipt, `Retry-After` waits with the configured minimum-wait floor, idempotent same-nonce re-POST reconciliation when receipt polling hits gateway errors, one long-running background claim session started before reserve pressure, and a narrow stale-receipt escape hatch (receipt at least 12 hours old, three consecutive non-JSON gateway 502 outcomes, and no balance increase; JSON `503 faucet_busy` never counts).
- **Live-offer probe, learned allowance ratio, 25s scan** — directory `signed_offer` is only an announcement: spend probes the mailbox of up to 5 supervisor-gated quality-band candidates (`--miner-candidates`) and defers force-open while a later candidate may hold a live signed offer, keeping deferred candidates as force-open fallback in gated order (strict single-miner never defers; no fallthrough outside the band). Allowance ratio is learned per miner/operator from proven `currentCap/snapshotCap` at channel Open (live ratios 16/32/40/48/60; `/32` is only the no-observation prior), median for ranking and highest observed for gates; both views travel together as one canonical job plan from pick through fresh pre-sign, so expected voucher, gate voucher, and planned escrow cannot silently describe different jobs. Immediately before signing, spend also reads the miner capacity reservation on-chain and skips a fully reserved miner before paying an open fee. Idle supervisor scans every 25s with a first-blocker rejection breakdown instead of sleeping 10 minutes through brief serving windows. Open transport stops rebroadcasting once the pool proves import (hash returned or 1013/1012), with only a 120s rescue / era-end rebroadcast.
- **Operator diversification + restart-safe intent** — parallel slots may not stack on one operator: candidate bands carry at most one miner per operator, and tier selection excludes operators already active/PendingAck/closing in another slot. Before launching spend, supervisor persists `~/.flop/open-intent-wN.json` (`0600`, miner/operator/endpoint only) for the whole spend/resume, and a restarted supervisor also reads external spend cmdlines, so an orphan pre-journal spend still reserves its miner/operator (2026-12-25 restart race put two slots on the same miner). An external spend whose operator cannot be attributed fail-closes new opens. Recent close-expiry (ambiguous, no ban) demotes finish tier and penalizes efficiency for 24h; slow force-ack (>100 blocks, worse >300) is likewise priced until a later coop settle clears it.
- **Checkpoint resume-turns** — verified turns and their transcript records are journaled before acknowledgement, so a crashed or restarted process rebuilds the Merkle accumulator, proves it matches the checkpoint root, and continues at the next turn on the same channel; any mismatch or miner-session loss falls back to allowance/close of the verified prefix instead of starting over or risking the prefix.
- **No secrets in the repo** — address and paths are configuration; passphrase, keystore, journals, and claim state stay local with `0600` permissions. Shared miner outcome/ban ledgers use a cross-process file lock around read-modify-write updates. Supervisor startup and every 6 hours prunes segment logs older than 14 days and rotates metrics/farm log above 10 MiB to one `.1` generation; launcher-owned supervisor stdout is not renamed under a running process.

### Current Default Recipe (live observations dated in rows)

| Parameter | Value |
| :--- | :--- |
| Prompt | ~31k tokens, repeated as fresh context each turn (`--prompt-tokens 31000 --repeat-prompt`, `/no_think`) |
| Turns / output | Adaptive 8-40 turns default (`FLOP_MIN_TURNS` floor, `FLOP_TURNS` ceiling), `max_tokens 8` |
| Escrow | Adaptive tiers `0.8 -> 0.96 -> 1.18 FLOP` per new channel (supervisor default; tiers are ceilings; escrow job-sized at signing, cross-tier voucher/capital/allowance-hour choice, voucherEst floor 0.20 first pass / 0.09 fallback same scan, must clear live `minEscrow`) |
| Parallel / reserve | Up to 2 workers by default, **max 1 active/PendingAck/closing channel per operator** (parallel 3 failed 0/3 on one operator 2026-12-25; opt in explicitly only with operator diversification), 5 FLOP reserve gate for new opens |
| Verified `G_n` | qwen3-14b 1,145,044 Gn/turn at 31k prompt; 39 turns = **44,656,716 Gn** observed |
| Vouchers | **0.893134 mint-proven for one 39-turn 14b channel** (2026-12-24); 8-turn 14b = 0.183207, 4b maxTurns=8 = 0.072803 and now below the default floor |
| Miner gate | Serving gate + calibration ACTIVE on-chain + capacity reservation fits when reservation data is present (read errors fail closed; legacy undefined capacity proceeds) + at least 4 substantive turns + conservative gate voucherEst >=0.20, or >=0.09 fallback when nothing serves at 0.20 in the same scan, before any escrow locks (`FLOP_MIN_VOUCHER_EST` sets first-pass floor); planned escrow >=1.10 plans with **1800-block close buffer** (no cliff at 1.17 vs the 1.18 tier top) (2400 window only if shrunken job still >=16 turns / >=0.30 voucher) |
| Claim | Async faucet claim cycle: accumulate reader settled >=8.5 (gross escrow >=10), background pre-claim at refill >=20 below balance 35, or minimum refill 10 below balance 20 (0.425 unlock is eligibility only; cap 100/rolling 24h), same-nonce re-POST reconciliation (see §3) |

> **These `G_n` and voucher figures are observed testnet results, not guarantees.** Metering, voucher, faucet, and fee rules can change; miner behavior, `minEscrow`, and calibration also affect results, and channels can still fail (see retired-cap0 below). This toolkit is not production software and has not been audited.
>
> Bare `spend_multiturn.mjs` shares the single-channel defaults (escrow ceiling 0.8, 8-40 turns, 31k repeat prompt, max_tokens 8, fee ceiling 105, parallel-count guard 2), but supervisor-only orchestration is not implied. `farm_multiturn.mjs` remains the legacy chained-dossier tool; do not use its old 25-turn / 0.55 defaults for voucher farming.

---

## Architecture

```mermaid
flowchart LR
    A["Discover Miners"] --> B["Miner Gate + Pre-Flight<br/>canonical gate plan fits allowance + close margin"]
    B --> C["Open Job-Sized Escrow Channel<br/>journaled prepare, per-worker journal"]
    C --> D["Adaptive 8-40 Turns<br/>~31k tokens fresh context, max_tokens 8"]
    D --> E["Wait On-Chain Allowance<br/>snapshotCap x elapsed >= aggregateGn"]
    E --> F["Refresh Auth and<br/>Cooperative Close"]
    F --> G["Settle and Mint Vouchers"]
    G --> H["Async Faucet Refill<br/>Same-Nonce re-POST + Retry-After/min-wait"]
    H --> A
    C -. "snapshotCap=0 + 409 + 0 turns" .-> J["Retired-cap0<br/>slot freed, escrow tracked to expiry"]
    J --> A
    F -. "Timeout / Missing TOPLOC" .-> I["Zero-Gas Skip<br/>Escrow Locked Until Expiry"]
    I --> A
```

---

## Components

| Script | Purpose |
| :--- | :--- |
| `init_did.mjs` | Generates an encrypted Ed25519 DID (`~/.technocore/identity.pem`) and matching Polkadot keystore (`~/.flop/keystore.json`) with `0600` permissions. |
| `claim_async.mjs` | Claims starter (`+5 FLOP`) and refill (`floor(2 × gross settled escrow)`, minimum 10 only after the 0.425 reader-spend eligibility floor, subject to the rolling-24h cap) grants via the async claim lane (`async: true` + receipt polling, receipt persisted for resume; with a saved receipt each session first sends one identical re-POST — same address+nonce+signature, idempotent per the official SDK/llms.txt contract, never pays twice — to reconcile before polling) with SDK-mirroring outcome handling: only `queue:"busy"` retries the same nonce, other `faucet_busy` advances nonce+1, definitive unpaid failures take a fresh nonce, and ambiguous outcomes stop with state preserved for reconciliation. |
| `spend_multiturn.mjs` | Executes a single hardened multi-turn compute channel: miner cap/close-margin gate, write-ahead journal + verified-turn checkpoint, allowance wait, cooperative close. Default recipe mode (`--prompt-tokens 31000 --repeat-prompt --turns 40 --min-turns 8 --max-tokens 8 --escrow 0.8`) repeats the ~31k-token dossier (`lib/dossier.mjs`) as fresh context every turn, with two-pass voucherEst floor 0.20/0.09 in candidate ranking (`--min-voucher-est` sets first-pass floor), `--escrow` as ceiling and job-sized planned escrow at signing. |
| `farm_multiturn.mjs` | Legacy end-to-end loop orchestrating **Multi-Turn Spend ↔ Auto-Refill Faucet ↔ Permissionless Escrow Recovery** in one process. For the current recipe use `supervisor.py` (parallel workers + reserve gate) instead. |
| `recover.mjs` | Inspects open channels (`--status`) and inspects reader-open channels and executes permissionless `computeChannel.timeout` only for channels that pass age, payment-info, fee-below-escrow (unless `--force` bypasses only that fee check), and free-balance checks. |
| `supervisor.py` | Optional 24/7 orchestration: up to 2 parallel recipe workers by default (adaptive escrow tiers 0.8/0.96/1.18, 31k repeat prompt, adaptive 8-40 turns, `max_tokens 8`, two-pass voucherEst floor 0.20/0.09, `FLOP_MIN_VOUCHER_EST` sets first-pass floor), 5 FLOP reserve gate, miner cap/close-margin gate, per-worker journals, staggered opens, claim-cycle refill claim (threshold 20), and reserve/retry claims that re-check balance inside the claim lock so stale queued claims never fire. Configured entirely via env vars (see §4); no address or secret is baked in. |

---

## Safety and Reliability

The safeguards below are ordered by where they act in a channel's life: miner selection, channel open, turns, allowance/close, and faucet refill. The core invariant throughout is **no second value-moving transaction while the previous outcome is unproven**.

- **Allowance-Cap Miner Gate + Ranking**: The binding allowance estimate is **`floor(cap_gflops / learned-ratio)` Gn/block**: snapshotCap ratio is miner/operator-specific (live 2026-12-24 ratios 16/32/40/48/60; cap 646,950 → snapshotCap 40,434 is /16, cap 167,818 → 5,244 is /32), learned from proven channel Opens into the outcomes ledger, median for ranking and highest observed for gates, with `/32` only as the no-observation prior. Before escrow locks, a miner must pass **`floor(cap_gflops / ratio) × (maxDuration − closeMarginBlocks) ≥ targetGn`** — for the recipe, `floor(cap_gflops / ratio) × (maxDuration − 1200) ≥ 18,320,704 supervisor target, capped per model in the JS gate`, so the full 8-turn Gn can become allowance-settleable at least 1200 blocks before the window ends. The gate applies to every fallback candidate, not just the first pick; `--target-gn` / `--close-margin-blocks` configure it, and the repeat-prompt recipe derives the 18,320,704 supervisor target, capped per model in the JS gate target automatically when `--target-gn` is omitted. Surviving miners are ranked by finish tier (miner-level cooperative settler > operator-level > directory-proven > unknown > recent failure), then efficiency scaled by history quality: last cooperative Gn against a 16-turn 14b reference, with a 24h penalty for ack truncation (m35 settled 28.6m Gn vs boarders-h100-12 9.16m after ack 502 cut turn 8, both tier 4), and by signed-offer inclusion risk (profiled-offer opens landed 24-37/block vs forceOpen ~1/block in the 2026-12-24 congested pool; directory `signed_offer` is only an announcement, spend logs why mailbox offers did not match and still verifies a live offer before signing). Allowance cap, not raw compute cap, decides whether verified turns can settle inside the channel window. If the directory row carries no `cap_gflops` (schema change observed 2026-12-23: 463 miners, cap removed from every row), gate candidates are enriched from the authoritative on-chain `hwCalibration.benchmarkBurstCaps` (expired calibrations excluded) before filtering; an unknown cap still never passes. Ranking prefers fewer estimated turns to the target Gn: Gn per turn scales with model size (observed qwen3-14b 1,145,044 vs qwen3-8b 671,363 at the ~30k recipe prompt), so a gate-passing 14b miner outranks an 8b miner with higher cap_gflops — every extra turn is another ack that can time out and truncate the channel below the recipe minimum. Parallel workers rotate their candidate fallthrough order by slot so they do not all pile onto the same miner after a pre-open failure, and a miner whose turn ack fails after a verified turn is banned for 60 minutes for new channels.
- **Zero-Gas Pre-Flight Filtering**: Verifies on-chain `minerCalibrated()`, checks `usedOfferNonces`, and pings the miner HTTPS endpoint before locking escrow.
- **Context-Window Safety Brake**: Dynamically estimates cumulative prompt + completion tokens and cleanly transitions to settlement before approaching `qwen/qwen3-14b`'s `32,768`-token ceiling.
- **Transient Fault Tolerance**: Automatically retries transient `500`/`502`/`503` queue spikes and re-opens dropped `/session/open` state during turns. Allowance waits poll snapshots over **HTTPS RPC only** (WSS disconnects `1006` on this machine and killed an allowance wait mid-flight on 2026-12-21); HTTPS snapshot failures retry/reconnect without killing the process or re-running turns.
- **100% Cooperative Close Only**: Refreshes `x-flop-session-challenge` prior to `/session/close`, checks if the miner already settled from checkpoint, and **never invokes `force-settle`** (preventing `RequiredToplocEvidenceMissing` reverts and wasted gas). SDK 0.19 `close()` rescans finalized events from the caller-supplied `fromBlock` and bounds its wait by `remainingBlocks x expectedBlockTime (1s) + 60s`, while real blocks are ~1.7-2s; batch slot2 (2026-12-24) therefore got `RECONCILIATION_UNKNOWN` before real expiry after rescanning hundreds of blocks into RPC header errors, then a miner 409 `channel close is in progress`. The close path now scans from a fresh finalized Open snapshot (no settle event can exist at/before that block), polls chain state without resubmitting into an in-progress close, and resubmits reconciliation-unknown deliveries only with a fresh scan block while >120 blocks of lifetime remain (8 while >300 remain, else 5), then polls through expiry + 90-block grace before journaling terminal `close-unknown` for manual fee-checked recover. Close delivery is single-flight (`lib/close-delivery.mjs`, avocet audit 2026-12-24): SDK `close()` cannot be cancelled, so no timeout race may resubmit while an underlying close still runs; the delivery waits on that one promise while polling chain state, and only a proven rejection frees the next resubmit. Before each delivery, info/challenge readiness is checked: a miner not advertising the session challenge gets 60s backoff (max 5, near expiry submits anyway) instead of burning delivery budget, while queue saturation alone never blocks close. Ambiguous close evidence never bans or records close-fail; only explicit refusal/no-submitter does. Allowance is never closed early on a wait cap, and resume after expiry journals terminal `expired-open` instead of looping futile session/close attempts.
- **Anti-Loss Refund Guard (`recover.mjs`)**: Checks live `paymentInfo` gas fees before calling `computeChannel.timeout` and automatically skips any refund where `timeout fee ≥ escrow` (override with `--force`), preventing net-negative gas spend at 100× fees.
- **Multi-Provider RPC Failover**: Reads, reconciliation, miner-cap enrichment, allowance/close HTTPS legs, supervisor balance/finality checks, and new signing connections share one ordered provider list (`FLOP_RPC_URLS`): official Flop, PublicNode, and RubyNodes over WSS then HTTPS. Each connection must prove the pinned FLOP testnet genesis and finalized lag at most 64 blocks. A down, stale, or wrong-chain backup is skipped; a wrong genesis from the primary stops instead of silently trusting backups. Open rebroadcast still sends only the identical signed transaction, and cooperative close remains single-flight, so failover cannot create a second channel or duplicate close submission.
- **Infrastructure Preflight Gate**: Before opening any new channel, an RPC leg (WSS **or** HTTPS — HTTPS is the automatic fallback on hosts where WSS disconnects repeatedly, observed `1006` on 2026-12-21 while HTTPS answered balance/fee/reconciliation) must connect and answer a query, pending/open state must be proven either by a reader returning valid compute-channels data **or** by the write-ahead journal gate (which runs before preflight and stops on any unproven open) plus computeChannel storage readable at a finalized head over HTTPS RPC (readers are flaky from some hosts — observed valid one minute, down the next on 2026-12-21, and a full channels storage scan is impractical: state discarded mid-scan; reader down with chain storage readable is a warning, both down fail-closes), and faucet `/health` must report `ready` — unless the balance already covers escrow + a 1.25 FLOP fee buffer (observed open fee ~1.16 FLOP at ~100×), in which case faucet health is a warning because no claim is needed to fund this channel. RPC and pending-channel proof always fail-closed for new escrow. Any required leg failing (or unverifiable) means no channel is opened; the farm waits and re-checks every 60s. Refill claims may still run — only escrow is gated. Resuming a journal-proven open channel opens no new escrow, so faucet/reader failures are warnings there; the RPC leg still fail-closes resume. `--skip-preflight` is the explicit emergency override and logs what it skipped.
- **Finality Guard (SDK 0.19)**: the SDK refuses to sign a spend when the finalized head is older than 16s (a quarter of the 64-block mortal era at `expectedBlockTime=1s`). Real block time is ~2s, so normal finality lag can trip it (observed refusals at 18s/28s finalized age on a healthy chain, and 78.7s during a 97-100 block finality stall on 2026-12-24; zero tx/fee in every case). The supervisor prechecks best-minus-finalized lag before a new open and waits 60s when lag >7 blocks instead of burning a launch on a certain refusal; pending-channel resume/close is exempt, and an unreadable RPC fails open to the SDK guard, which stays authoritative.
- **Session Stage Budget**: SDK 0.19.0 hardcodes 60s aborts in its direct-session runtime (info/open/turn) with no configuration option. Idempotent session stages (resolve-identity, snapshot, session-info, session-open, turns) log timestamped start/ok/fail lines and retry transient timeout/network errors inside an overall budget (default 300s; `--session-timeout MS` or `FLOP_SESSION_TIMEOUT_MS`, clamped 60s–900s), so slow-but-alive hosts are not killed by a single 60s abort and the next timeout shows exactly which stage stopped.
- **Write-Ahead Open Journal (core invariant)**: No second value-moving transaction while the previous outcome is unproven. Opens sign a journaled mortal-era extrinsic mirroring SDK 0.19 `signMortal` (finalized-head freshness guard, explicit account nonce, 64-block era); before broadcast, `~/.flop/open-journal.json` (`0600`) records the SessionKey seed, txHash, accountNonce, and era. Unknown outcomes exit with code **75** and the farm stops entirely (no retry). The next run reconciles from chain storage / tx scan / accountNonce+era expiry: proven open resumes turns from the journal seed, provably dead (nonce unconsumed past era, or dispatch failed) clears, anything else stays stopped. `--clear-pending` is operator-only after manual verification.
- **Open Transport Rebroadcast**: The SDK `prepare()` API hides the signed bytes and `send()` broadcasts exactly once through a WSS subscription watch (120s timeout vs a ~115s real 64-block era). On 2026-12-24 five consecutive force-open broadcasts timed out and died unincluded (nonce unconsumed past era, zero escrow/fee lost, zero channels opened). `lib/open-transport.mjs` therefore keeps the signed bytes and rebroadcasts the **identical** transaction (same hash/nonce/era, idempotent) over HTTPS `author_submitExtrinsic` plus the main RPC leg every 12s while the era is usable, polling finalized nonce/channel evidence every 6s until opened, provably dead, or unknown at the deadline. Rebroadcast can never open a second channel; unknown still stops total with the journal preserved.
- **Open Era/Tip (congested pool)**: Rebroadcast proved the tx reached the pool (`already imported` on both legs) yet still died unincluded at era 64 with ~5,200 pending extrinsics. `--open-era-period` (default 256, power of two) and `--open-tip-flop` (default 0.065) are explicit operator options: verified priority ceilings at spec 1014058 are 0.041924 (forceOpen) and 0.057466 (signed offer), so 0.065 already saturates priority; era 256 + tip 0.25 FLOP got a force-open included on 2026-12-24 (boarders-h100-12, channel `0xfc0f4f63…5131`, turn 1 verified) after sitting at pool index ~2,253/5,927, in blocks carrying ~220 extrinsics with only ~1 forceOpen each vs 24-37 profiled-offer opens. Tip is paid only on inclusion; a dead era still costs nothing. Signed/profiled-offer miners remain easier to include than force-open.
- **Ack-timeout terminal + close delivery budget**: a force-opened channel still `PendingAck` past its 600-block ack deadline can never Open, so spend journals it `expired-open` (terminal) before exiting — supervisors must not resume-loop it every minute (boarders9 + local w0, 2026-12-24); escrow recovery stays manual, exact-channel, fee-checked, user-approved. Cooperative close resubmits the same deterministic claim only after a fresh Open snapshot poll: 8 deliveries while >300 blocks remain (absorbs transient session/close 502), 5 near expiry, then polls through expiry+90. Miner "close in progress" always polls, never resubmits. The supervisor passes `--open-era-period 256 --open-tip-flop 0.065` by default (override with `FLOP_OPEN_ERA_PERIOD` / `FLOP_OPEN_TIP_FLOP`; invalid values refuse to start). Direct `spend_multiturn.mjs` runs use the same era 256 / tip 0.065 defaults, so nobody has to remember the flags.
- **Channel Duration**: Default requested `maxDuration` ceiling is 3600s; 1800s is the minimum-duration floor (the old 900s window was too short): session-open stalls observed on this machine (146s) plus the 300s session budget, turns, allowance, and cooperative close must fit inside the channel window, or the channel retires (409) before settle. Offer filtering still requires the miner's signed offer `maxDuration` to support the requested duration; override with `--max-duration`. Escrow stays locked until expiry if a channel fails, so longer duration trades slower recovery for a completable window.
- **Allowance-Safe Turn Budget**: Total verified Gn is braked at `min(snapshotCap, currentCap) × --safe-blocks`, not by turn count alone. The safe default is `--safe-blocks 1500` + `--close-margin-blocks 1200`: on a 2400-block channel the allowance budget is 1200 blocks and the last 1200 blocks are reserved for cooperative close. A 900-block margin was raised after a channel that had finished its turns and allowance expired during repeated close watchdog, RPC, and restart delays (2026-12-26). The miner gate therefore rejects low-cap miners whose allowance cannot land 1200 blocks before expiry. This brake exists because two legacy channels on 2026-12-21 verified 24–25 turns (~9M Gn) at caps 7,419/8,390 Gn/block, needing ~1,089–1,182 allowance blocks, and both retired (409) before cooperative close. The pre-turn brake projects the next turn from the observed average and stops to settle before exceeding the budget.
- **Adaptive Turns (`FLOP_TURNS` / `FLOP_MIN_TURNS`)**: `--turns` is a ceiling and `--min-turns` the floor. The miner gate target and the signed-offer `maxTurns` filter both use the **floor** (default 8 → gate target 18,320,704 supervisor target, capped per model in the JS gate Gn), so slow miners are never rejected before the brake can settle them at ~8 turns; an offer whose `maxTurns` sits between floor and ceiling caps the effective ceiling at `offer.maxTurns`. Before every extra turn the brake checks two bounds, whichever is stricter: projected Gn ≤ cap × the dynamic allowance budget (`maxDuration` − close margin when the window is known, `--safe-blocks` otherwise), and the later of projected allowance wait / expected next-turn occupancy + 1200-block close margin fitting the real channel window remaining. Current block comes from a bounded best-head read once per turn; if that read fails, it is estimated from the proven Open-snapshot anchor at a calibrated conservative 1.2s/block plus 30 safety blocks. Brake logs carry current block/source, remaining blocks, close margin, allowance wait, occupancy, total Gn, and next-turn Gn. This replaces the old 1 block/sec-from-turn-start estimate that stopped a 32-turn plan at 21 turns with 1794 blocks still remaining (2026-12-26). Unit-proven examples: snapshotCap 11,002 in a 3,600-block window allows the 16th turn (allowance ~1,577 blocks); snapshotCap 5,244 in a 2,400-block window brakes after 7 turns (8th turn would need 1,654 + 1,200 > 2,400); an old channel brakes earlier. A healthy channel whose later snapshot reports `snapshotCap=0` brakes on `currentCap/32`, never raw `currentCap`. Default ceiling is now 40: at qwen3-14b 0.0229 vouchers/turn, 39 turns mint-proved 0.893 voucher for the same fixed open fee a 16-turn cap would have truncated to ~0.366 — allowance wait grows too, so vouchers/hour does **not** scale linearly; the win is fee efficiency, fewer claim cycles, and resume-turns removing restart truncation. Figures are observations, not a yield guarantee.
- **Adaptive Escrow Tiers (`FLOP_ESCROW_TIERS`)**: Each new channel chooses across escrow tiers (default `0.8 -> 0.96 -> 1.18`) by expected voucher/(planned escrow + open-path fee + tip)/allowance-hour (force-open fee est. 0.851137, signed-offer 1.166537 at ~100x; expected voucher prices the adaptive success probability below, finish tier is hard-exclusion/tiebreak only, directory voucher hint tiebreak only) among miners passing the full gate (two-pass voucherEst floor 0.20, then 0.09 fallback same scan): `minEscrow <= tier`, free slots, `maxDuration >= 1800`, and `floor(cap_gflops / 32) * (maxDuration - 1200) >= targetGn`. Duration is adaptive (2026-12-23, when all 74 ready miners offered only 1200/1800 windows): an 1800 miner is allowed **only** when the allowance formula passes with the same 1200-block close margin (cap 570k → `17812 × 600 ≥ 18,320,704 supervisor target, capped per model in the JS gate` passes; m56-class cap 211,286 → `6602 × 600 = 3,961,200` fails and stays rejected), the requested channel duration becomes that miner's own window capped by `--max-duration 3600`, and 1200 windows stay rejected even at huge caps because session-open stalls + turns + cooperative close do not fit safely. A cheap miner with a short window does not trigger the low tier, and a failed pre-open offer escalates one tier on the next retry (see the tier-escalation warning below) instead of retrying the same empty tier forever. The reserve gate follows the largest planned escrow in the candidate band at worst-path cost (reserve + planned + signed fee 1.166537 + tip); ranking prices the expected open path instead. Running/resumed channels keep their journal escrow. Escrow is **fully distributed at settle** (voucher to the agent, remainder to miner/fees), so a higher tier buys miner availability, not more vouchers — the lowest workable tier is the better margin. Legacy `FLOP_ESCROW` set explicitly is honored as a single tier.
- **⚠️ Force-Open Fallback Risk**: Cheap directory miners often publish **no signed offer** (observed 2026-12-23: 0 offers for all 172 ready miners with `minEscrow <= 1.18`), so when no signed offer matches, the farmer falls back to permissionless `forceOpen` and waits for the miner's `forceAck`. Only miners the directory marks `offerOnly=false` are ever force-opened; `offerOnly` miners keep requiring a signed offer. **That flag comes from the directory API and can be stale or wrong** — the chain is the final arbiter, but treat the directory as a trust point. If the miner never acks before `ackDeadline`, the channel sits in `PendingAck` and the **escrow stays locked** until `expireForceOpen`/timeout recovery, earning nothing meanwhile. Recovery is not free: at high fee multipliers the recover fee can **exceed a small escrow** (e.g. fee ~1.39 FLOP vs escrow 0.69), so recovering can be net-negative and the anti-loss guard will skip it — the escrow may simply stay locked. Force-open is a liveness trade-off, not a free entry: only run it with escrow you can afford to have locked.
- **Candidate Quality, Ack Failure Accounting (2026-12-24 soak)**: Three force-open channels PendingAcked to their ack deadlines (escrow 3.16 locked, voucher 0) while the supervisor rotated picks through the whole sorted pool, allowed unknown finishTier-1 miners at escrow 1.18, let spend fall through to an unranked miner, counted no resume ack timeout toward the circuit breaker, and resumed PendingAck with `ackDeadline=unknown`. Defaults now: picks rotate only inside the quality band (>=50% of best ranking score, one candidate per operator, never a miner already in another slot's journal); the gate enforces `maxDuration >= 1800`, at least 4 substantive turns and the two-pass voucherEst floor (0.20, then 0.09 fallback same scan); unknown miners may only lock planned escrow <= 0.8 (`FLOP_ALLOW_UNKNOWN_HIGH_ESCROW=1` opts out); supervisor picks run `--strict-miner` so pick equals actual; a strict pick that flaps out of spend's fresh pre-sign gate (no escrow opened) cools that miner down for 10 minutes in the supervisor, so scans pick other miners or idle-scan without respawning spend on the same flapping miner (live loop 2026-12-25); ack timeout records session-fail + 6h ban on both fresh and resume paths; terminal resume failures count toward the circuit breaker (deduped by channelId, 2 consecutive = pause new opens 1h); resume persists proven `channelId` + `ackDeadline` to the journal before continuing, with snapshot/`openedAt+600` deadline recovery. Idle beats burning escrow on an unproven ack. Operator ack reliability is also priced in: two operator session fails inside 6h with no cooperative settle after the last fail puts the whole operator in cooldown (finishTier 0, excluded from supervisor and spend pools; a miner that itself coop-settled after that fail keeps tier 4), one recent operator fail demotes operator-proven tier 3 to 2, and history efficiency takes a 0.5x/0.25x operator penalty (ambitiouslabs m17+m13 ack timeouts while m11 close stalled, 2026-12-24).
- **Adaptive Survival Scoring (2026-12-25)**: Announcement, calibration, and finish tier go stale — an operator can settle in the morning and reject sessions (409/401) by afternoon. Ranking therefore prices a posterior-ish success probability from the local outcome ledger (`~/.flop/miner-outcomes.json`): timestamped `events[]` (coop-settle proven by mint delta, session success/fail, close fail/expiry, ack-truncate; deduped per channel, legacy counters still read) with hours-scale decay (serve half-life 6h, close 12h), operator evidence at half weight, and a conservative unknown prior (P(serve) 0.40 x P(coop close) 0.50 = 0.20 — unknown is not a free pass). Recent failures penalize strongly, decay back toward the prior, and later proven settles rehabilitate. Objective hierarchy: **voucher is the score** (more proven voucher mint = more airdrop weight; voucher counts only on cooperative settle with mintDelta > 0), claim refill at the 20 threshold is fuel/sustainability, not the goal. Score = serving-risk x expectedVoucherPerHour / capital x sustainabilityFactor, where expectedVoucher = voucherEstimate x P(success), capital = planned escrow + fee + tip, and sustainabilityFactor is a bounded [0.75, 1.20] secondary term (effective min 0.825 at escrow 0) from cycleNetEstimate = escrow - (fee+tip) (settled escrow unlocks refill 2x, so net cycle cash per settle is approx escrow - fee/tip if the claim pays: a 0.32-escrow job needs ~31 settles/fees ~28.4 to reach claim-20, net about -18.3 before voucher value, while proportionate escrow 1.0/1.18 jobs are near/above break-even). Escrow size alone is not voucher: forcing escrow up without voucher/Gn earns at most the +20% sustainability cap and stays subject to the disproportionate gate below; small job-sized channels remain fallback when no big proportionate candidate serves. Mirrored in `lib/common.mjs` and `supervisor.py` with parity tests; plan/log fields expose `expectedVoucherPerHour`, `cycleNetEstimate`, and `sustainabilityFactor`. At every positive voucher floor, a plan where `minEscrow` forces disproportionate capital (planned escrow >= 0.6 with voucher < 35% of escrow, or capital > 10x realistic voucher — e.g. escrow 1.0 for an allowance-limited 0.18-0.27 voucher) is rejected unless recent proven settles clear P(success) >= 0.50 and expected voucher/capital >= 0.06; the 0.09 fallback admits small job-sized escrow, never a lopsided lock. Core pre-sign safety is unchanged (calibration ACTIVE on-chain, fresh queue, operator diversification, cooperative settle only counts with mintDelta > 0, never force-settle). A journal channel past `openedAt + maxDuration` (or ack deadline with zero turns) whose resume keeps failing session/info 401 or session/open 409 retirement/capacity is parked with exponential probe spacing (300s -> 600s -> 1200s -> 1800s cap, persisted across supervisor restarts) instead of retrying every 60s forever; the journal and escrow evidence are preserved, nothing is marked terminal/refunded without chain proof, no recover/force-settle is triggered, turns/settle clear the park, and a parked slot never opens a replacement. `OPEN_PAUSED` still blocks all new opens while resume/park of existing journals continues. These are risk-pricing defaults proven by unit tests and a read-only directory dry-run, not a yield guarantee.
- **Optional Per-Slot Escrow Target (`FLOP_SLOT_ESCROW_TARGETS`)**: Default disabled. A comma-separated list by slot (for example `,,2.0` with three workers) makes only that slot lock exactly the target planned escrow, even when job sizing would lock less for the same voucher potential; other slots keep the normal tiers. Supervisor planning, ranking, shadow evidence, reserve accounting, and spend fresh pre-sign all use the exact target (`--escrow-target`), so capital/refill/cycle-net pricing cannot silently describe a smaller job. The target slot requires at least a 2400 duration and finishTier at least 3 by default (our own miner or operator cooperative-settle history; both floors are configurable for deliberate pool adaptation), the configured voucher floor with no lower fallback, capacity-reservation fit, and the configured base close margin (default 1200 blocks). If no candidate passes, that slot idle-scans instead of falling back to a lower tier. While a target slot is idle, normal slots reserve that target pool's top qualifying operator for it, so smaller jobs do not repeatedly take the best operator and starve the largest escrow; normal slots may still use other operators. Two consecutive terminal failures on target-escrow channels disable only that slot's target profile persistently; a cooperative settle resets the streak.
- **Flopscan Shadow Evidence (log only)**: After the supervisor shortlists the quality band, it records recent similar-escrow channel ends (0.8x-1.25x planned escrow, last 6h; paid = PAID with at least 2M Gn, dropped = zero cap, refunded = REFUNDED; dropped/refunded count only for agents with a paid multi-turn session in the fetched records, and our own channels are excluded) plus typical Gn (latest 12 paid similar-escrow sessions, minimum sample 3; average and median) and median Gn/minute pace. It logs would-skip evidence (miner dropped at least 2 of the latest 3 similar-escrow ends; operator at least 6 of the latest 10, using the band miner plus at most one same-operator gate-passing peer per operator) to the supervisor log and metrics. Fetching is shortlist-only, parallel, cached per miner for 10 minutes by default, timeout-bounded, and fail-soft: Flopscan down logs `unavailable` and the pick is unchanged. Shadow evidence **never** affects the gate, ranking, band order, or pick; it exists so predictions can be compared with real outcomes before any ranking use. Disable with `FLOP_FLOPSCAN_SHADOW=0`. Shadow fetches prefer curl because urllib can receive truncated Flopscan responses through some proxies, with urllib as fallback. Explicit miner worker warm-up 503 responses are waited out in-process up to a 900-second cap instead of exhausting the generic session budget and resuming the same journal.
- **⚠️ Automatic Tier Escalation**: After a pre-open offer failure (`allMinersFailed`/`noMiners`), the supervisor automatically retries at the **next escrow tier** (`0.8 -> 0.96 -> 1.18`, wrapping back to the lowest after the top tier). A channel can therefore lock **more escrow than the lowest tier** without asking again. Escalation is bounded by the highest configured tier and the reserve gate still applies, but if you only want the cheapest tier, configure a single tier (`FLOP_ESCROW_TIERS=0.8` or legacy `FLOP_ESCROW`).
- **⚠️ Cap Gate Is an Estimate**: The `floor(cap_gflops / 32)` allowance estimate (including caps enriched from on-chain `benchmarkBurstCaps`) is a proxy, not a promise. The channel's actual `snapshotCap` can come in **lower** than the estimate, in which case allowance may not cover the verified Gn inside the window and the channel can **fail to settle** despite passing the gate. The gate lowers that risk; it does not eliminate it.
- **Stranded Pending Claim Resume**: a saved async receipt in `claim-state.json` is an obligation, not a new claim. The supervisor detects a valid non-finalized receipt and resumes polling / same-nonce re-POST even when the balance is already sufficient and `claimRetry` is false (observed 2026-12-23: claim process died in a runtime restart with a 202 receipt pending and nothing resumed it).
- **Verified-Turn Checkpoint Resume-Turns**: Every verified turn durably checkpoints `{turnsOk, totalGn, finalRoot, claimedMeasuredRoot, turnRecords, stage: allowance_close}` into the open journal before its ack. The SDK session has no public resume constructor and `finalRoot` alone cannot rebuild its Merkle accumulator, so resume reconstructs every leaf from `turnRecords`, requires the rebuilt root and Gn sum to match the checkpoint exactly, seeds the pinned SDK session, and continues at turn `turnsOk+1` without calling `/session/open` again (the miner host is already bound; session-open after verified turns hit 409 retirement). Pre-fix checkpoints without records, root/total mismatch, a window inside close-margin + 120 blocks, session-info failure, or a miner host that lost the session all fall back to allowance/cooperative close of the verified prefix claim — resume-turns never risks the prefix. This fixes restart truncation (a 40-turn channel settling at turn 5 after a machine restart, 2026-12-24). Logs print `[channel-window]` evidence (`openedAt`, `authoredOpenedAt`, `maxDuration`, `snapshotCap`, `currentCap`, finalized block, wall-clock) at open, turns-done, and during allowance so the retirement window is proven from data.
- **Allowance Cap Fallback**: Later channel snapshots can report `snapshotCap=0` (observed 2026-12-22); the binding cap is the one at open, so it is persisted into the journal at open and used as the allowance fallback. Resuming after an unknown open (journal never stored it) estimates `snapshotCap = currentCap/32` (observed 167,818 → 5,244 Gn/block). Without this the allowance looks instantly satisfied and cooperative close hangs on the miner until its 600s timeout.
- **Retired cap0 Channel**: A channel whose open snapshot reports `snapshotCap=0`, whose `/session/open` immediately returns `409 channel retirement requires reconciliation`, and which has zero verified turns and no checkpoint (observed 2026-12-22, escrow 0.69, `lockedComputeConsumed=0` on chain) can never earn a voucher; resuming it loops the same 409 and blocks the worker slot. Only that full proven pattern marks the journal `retired-cap0` (channelId, escrow, openedAt, maxDuration, expiryBlock recorded for refund tracking after expiry; evidence is kept, not deleted) and frees the slot. `snapshotCap=0` alone never retires (healthy later snapshots report it), and 409 after verified turns stays on the checkpoint allowance/close path. The supervisor treats `retired-cap0` as terminal, like `dead`/`settled`.
- **Era-Bounded Tx Reconciliation**: The journaled open tx is scanned inside its mortal-era window `[eraBirth, eraBirth+eraPeriod]`, not only the last 90 blocks — an older open otherwise stays `unknown` forever and resume loops without progress (observed 2026-12-22).
- **Circuit Breakers**: Caps consecutive failures (`3×`) and pending open channels (new escrow stops when recent open channels exceed `--max-parallel`, default 2; resuming a journal-proven channel is never blocked by that count). An unreconciled open stops the whole farm (no 30s retry into a second escrow), and a balance drop beyond `--max-loss` (default `2× escrow + 0.5 FLOP`) with no channel settled in the run also stops it. The checkpoint records `pendingOpen`/`stopReason` so resume cannot repeat the loss blind.

> **Status:** Safeguards above are implemented and covered by the Node and Python test suites; run the commands in Tests for current counts. Historical live evidence from 2026-12-22 follows. Proven live: journaled `prepare()` opens, unknown-outcome reconciliation from chain, checkpoint resume to allowance/cooperative close, same-nonce claim re-POST recovering a gateway-502 receipt claim (+10 FLOP), retired-cap0 slot freeing, and settled recipe channels at 8/8 turns / 18,320,704 supervisor target, capped per model in the JS gate Gn / 0.173433 vouchers each (voucher total 0.917144 across 7 mints, 2026-12-22 evening, escrow 0.69, 3-parallel, 5 FLOP reserve). Failure mode remains fail-closed (`unknown` → stop/resume), never a second escrow.

---

## Requirements

- **Node.js ≥ 22** ([nodejs.org](https://nodejs.org/)). The `@flop-labs/cli` package is not a dependency (no script invokes it, and CLI 0.13.0 depends on `@flop-labs/sdk ^0.18.0`, which conflicts with the pinned SDK 0.19.0); install it separately if you want the `flop` command for manual use.
- **Git**
- **Python 3** only for the optional `supervisor.py` 24/7 orchestration; the Node scripts themselves need no Python.
- The Node scripts work natively on **Windows PowerShell**, **Linux / WSL Ubuntu**, and **macOS**. The optional `supervisor.py` is supported on **Linux/WSL** (Windows: run it inside WSL). It may start on macOS where `fcntl` exists, but the `/proc`-based orphan-process guard is inactive there, so macOS supervisor operation is degraded/unsupported.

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
node claim_async.mjs --tries 1000 --max-duration-sec 10800
```

Let the single session run until `CLAIM SUCCEEDED!`, a definitive stop, or its duration budget expires. It waits the server `Retry-After`, subject to the configured minimum-wait floor (default 15s), on `503 faucet_busy` / `signing_held`, continues same-receipt reconciliation cycles after gateway-unknown outcomes, and stops immediately on `429`. Avoid running multiple claim terminals simultaneously from the same IP to prevent Cloudflare `429` rate limits.

The claim nonce is persisted to `~/.flop/claim-state.json` (`0600`) **before** the first POST and updated after each attempt. If the process is killed during `faucet_busy` retries, rerunning `claim_async.mjs` (or the farm) automatically resumes the saved nonce and, if a receipt is present, first sends ONE identical re-POST (same address+nonce+signature+`async: true`; idempotent per the official SDK/`llms.txt` contract — repeating it never pays twice, and a fresh nonce is only taken after a final outcome) to reconcile, then polls the receipt status. This recovers stuck claims whose receipt-status endpoint returns gateway `502`s while the claim record is still reconcilable (observed 2026-12-22); `faucet_busy` with `queue:"busy"` (or `signing_held`) repeats the identical re-POST after `Retry-After` subject to the min-wait floor within the tries budget — the POST route answers definitively even while receipt-status stays gateway-`502`, so status polling must not block that retry lane — while gateway/unknown re-POST outcomes keep the receipt and state untouched and resume polling after `Retry-After` subject to the min-wait floor, `502 transfer_failed` takes a fresh nonce, and `429` stops. The re-POST happens at most once per attempt, never per poll; on definitive success the state is marked `finalized` so the next claim takes a fresh nonce (the SDK nonce is per-claim; same-nonce retry is only for unknown outcomes — a nonce already paid by the faucet must never be reused, including when the grant was finalized outside this script, e.g. a manual curl loop, in which case mark the state finalized from the receipt evidence), cleared on definitive rejection, and kept on busy/unknown/`429` outcomes.  The state also records receipt creation time, balance before the receipt, and consecutive non-JSON 502 evidence. Only when a receipt is at least 12 hours old, three consecutive outcomes are non-JSON gateway 502 responses, and balance has not increased does the claimer archive the old state beside it (`claim-state.json.stale-<timestamp>.json`, `0600`) and rotate once to a fresh nonce; this addresses accepted claims whose origin `transfer_failed` JSON is replaced by a Cloudflare HTML 502 (flop-labs/network #4279/#4393/#4422) without treating ordinary JSON `503 faucet_busy` edge capacity as a dead receipt. Use `--state PATH` to relocate it or `--fresh` to ignore a saved nonce. `node claim_async.mjs --status --address <SS58>` is read-only and needs no passphrase.

### 4. Start Automated Farming

**Recommended — supervisor 24/7 (recipe, escrow tiers 0.8/0.96/1.18, 2 parallel, reserve 5):** see the supervisor block below; it drives per-worker `spend_multiturn.mjs` and accumulates refill claims to the estimated 20 threshold (reader settled >=8.5, gross escrow >=10) and starts one background claim session below balance 35 while workers keep farming.

**Single recipe channel:** bare spend defaults carry the single-channel recipe (escrow 0.8, adaptive 8-40 turns, 31k repeat prompt, `max_tokens 8`, fee ceiling 105, safe-blocks 1500, close-margin 1200, duration ceiling 3600, parallel 2). Raise escrow explicitly for a gate-passing 14b miner when needed:

```bash
node spend_multiturn.mjs --escrow 1.18 --journal ~/.flop/journal-w0.json
```

Escrow must clear the miner's live `minEscrow`. The recipe tiers are **0.8/0.96/1.18 FLOP**; the supervisor chooses across tier ceilings by voucher/capital/allowance-hour with a simple two-pass voucher floor: >=0.20 first, then >=0.09 fallback in the same scan only when nothing serves at 0.20, so a proven small-job pool keeps minting instead of idling at voucher 0 (jobs below 0.09 still reject; `FLOP_MIN_VOUCHER_EST` sets the first-pass floor, `0` disables). Bigger escrow does not add vouchers by itself beyond the `min(escrow, Gn x tariff)` cap, it is fully distributed at settle (remainder to miner/fees) and only locks more if the channel fails. Parallel operation runs up to **2 workers by default**, each with its own `--journal` file (per-worker write-ahead journal + checkpoint), opens staggered so account nonces never race, a **5 FLOP reserve gate for new opens** (a new channel needs balance ≥ reserve + planned escrow + worst-path fee/tip ~1.23), and refill claims accumulated to the estimated 20 threshold (reader settled >=8.5, gross escrow >=10) and started in the background below balance 35 (minimum refill 10 only below balance 20) — edge queue admission is probabilistic and not guaranteed, so the single claim session waits `Retry-After` subject to the min-wait floor for up to three hours by default instead of repeatedly exiting and restarting.

Farm progress is checkpointed atomically to `~/.flop/farm-state.json` (`0600`) after each settled channel and successful claim. Rerunning with the same address and parameters resumes an incomplete run; a completed run (or `--fresh`) starts over. Use `--state PATH` to relocate the checkpoint.

**Supervisor 24/7 (`supervisor.py`, optional, Linux/POSIX — WSL on Windows):** fill in your own configuration via environment variables — nothing personal is baked into the script. `FLOP_ADDRESS` (your testnet SS58 address) is required and the supervisor refuses to start without it. Your passphrase stays in a local file (`0600`; on POSIX the supervisor refuses to start if it is group/other-readable) and is only ever fed to child processes over stdin; it is never committed, logged, or sent anywhere. Supervisor state is written atomically (fsync + rename, with a `.bak` of the last valid state for corruption recovery).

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
| `FLOP_ESCROW_TIERS` | `0.8,0.96,1.18` | Adaptive escrow tiers (FLOP), ascending; tier ceilings, escrow job-sized at signing; cross-tier voucher/capital/allowance-hour choice per new channel. |
| `FLOP_MIN_VOUCHER_EST` | `0.20` | First-pass minimum expected voucher per channel (~9x14b / ~15x8b / ~22x4b turns at 31k prompt; planned escrow 0.27 at the floor). If nothing serves at this floor, the same scan retries at fallback 0.09; <=0.09 is single-pass, `0` disables. |
| `FLOP_MIN_PLANNED_ESCROW` | `0` | Optional planned-escrow floor for new channels. Escrow tiers are ceilings, so set `1.0` to require the canonical job plan to lock at least 1.0 FLOP escrow in supervisor selection and spend fresh pre-sign; `0` disables. |
| `FLOP_SLOT_ESCROW_TARGETS` | disabled | Optional exact planned-escrow target by slot, comma-separated (for example `,,2.0` for slot 2 only). Empty entries keep normal tiers. Target slots require duration at least 2400, finishTier >= 3, no lower-tier/floor fallback, and stop after two consecutive terminal failures, then that slot returns to normal tiers. At most one entry per parallel slot; entries are 0-10 and a positive target must be at least `FLOP_MIN_PLANNED_ESCROW`. |
| `FLOP_FLOPSCAN_SHADOW` | `1` | Log-only Flopscan similar-escrow + typical-Gn/pace evidence for shortlisted miners. Never affects gate, ranking, or picks; `0` disables. |
| `FLOP_FLOPSCAN_URL` | `https://testnet.flopscan.io` | Flopscan base URL used by shadow mode. |
| `FLOP_FLOPSCAN_SHADOW_CACHE_SECONDS` | `600` | Per-miner shadow cache TTL, 60-1800 seconds. |
| `FLOP_FLOPSCAN_SHADOW_TIMEOUT_SECONDS` | `4` | Per-miner shadow fetch timeout, 1-10 seconds. Fetching is fail-soft. |
| `FLOP_FALLBACK_MIN_VOUCHER_EST` | `0.09` | Supervisor fallback voucher floor when nothing serves at the first-pass floor. |
| `FLOP_PROMPT_MODE` | `repeat` | Supervisor prompt mode: `repeat` or opt-in seeded `natural`. |
| `FLOP_ALLOW_UNKNOWN_HIGH_ESCROW` | unset | Supervisor-only override for the unknown-miner high-escrow cap; leave unset unless you understand the risk. |
| `FLOP_ENDPOINT_BLACKLIST` | — | Additional comma-separated endpoint substrings supervisor selection rejects. |
| `FLOP_OPEN_PAUSED_FILE` | `$FLOP_SUPERVISOR_DIR/OPEN_PAUSED` | File whose presence pauses new opens while resume/close continues. |
| `FLOP_CLAIM_BACKGROUND_BALANCE` | `35` | Balance below which refill >=20 may start a background claim. |
| `FLOP_CLAIM_BACKGROUND_RUNWAY_BALANCE` | `20` | Balance below which refill >=10 may start a background claim. |
| `FLOP_CLAIM_BACKGROUND_DURATION_SEC` | `10800` | Background claim session duration budget. |
| `FLOP_CLAIM_BACKGROUND_TRIES` | `1000` | Background claim retry-attempt budget. |
| `FLOP_CLAIM_DISABLED` | unset | Set `1` to disable supervisor claim paths. |
| `FLOP_ESCROW` | — | Legacy single escrow tier (FLOP), honored when set explicitly and `FLOP_ESCROW_TIERS` is unset. |
| `FLOP_MAX_PARALLEL` | `2` | Parallel workers, each with its own journal, **one channel per operator**. Parallel 3 is unproven and failed 0/3 when concentrated on one operator; opt in explicitly only with different operators. |
| `FLOP_SKIP_SLOTS` | — | Comma-separated slots a manual watcher owns (e.g. `0`); supervisor leaves those journals untouched. Total concurrency is manual slot + active supervisor slots, still one channel per operator. |
| `FLOP_RESERVE` | `5.0` | Balance reserve gate (FLOP) for new opens; not an absolute balance floor. |
| `FLOP_TURNS` | `40` | Maximum (ceiling) turns per channel, integer `1–40`. Allowance/window/tariff brakes stop weaker channels earlier. |
| `FLOP_MIN_TURNS` | `8` | Minimum (floor) turns the miner gate and offer filter require, integer `1–40`, must be ≤ `FLOP_TURNS`. Slow miners brake at ~this many turns and settle. |
| `FLOP_CLOSE_MARGIN_BLOCKS` | `1200` | Base close-margin window in blocks, integer `0–2000`. Lower values can open a thin allowance pool but leave less time for cooperative close; the safe default remains 1200. |
| `FLOP_SLOT_ESCROW_TARGET_MIN_FINISH_TIER` | `3` | History floor for exact escrow-target slots, integer `0–4`. Lower values adapt to a thin proven pool with more large-escrow risk. |
| `FLOP_SLOT_ESCROW_TARGET_DURATION` | `2400` | Duration floor for exact escrow-target slots, integer `1800–3600`. |
| `FLOP_REPO_DIR` | supervisor.py's directory | Repo checkout the workers run from. |
| `FLOP_SUPERVISOR_DIR` | `~/.flop-supervisor` | Supervisor state/log/segment/lock directory. |
| `FLOP_HOME` | `~/.flop` | Per-worker journals + miner bans directory. |

Individual paths can be overridden with `FLOP_FARM_LOG`, `FLOP_SUPERVISOR_LOG`, `FLOP_SEGMENT_DIR`, `FLOP_SUPERVISOR_STATE`, `FLOP_SUPERVISOR_METRICS`, and `FLOP_SUPERVISOR_LOCK`. Supervisor state/logs/segments are gitignored. Testnet only — never point this at a mainnet wallet or reuse a mainnet passphrase.

**Dry run (validate keystore, balance, fee, pending channels, and miner discovery/gate; no claim, channel, or transaction):**
```bash
node spend_multiturn.mjs --dry-run
```

**Legacy chained-dossier mode (not recommended):** only `farm_multiturn.mjs` still defaults to 25 turns / `0.55 FLOP` escrow. Bare `spend_multiturn.mjs` shares the single-channel defaults above, without supervisor orchestration.

**Low-Fee Conservative Mode (pauses whenever fee multiplier > 45×; at the observed ~100× multiplier this simply waits):**
```bash
node farm_multiturn.mjs --channels 20 --escrow 0.55 --max-fee 45 --claim-every 2
```

### 5. Manual Escrow Recovery (Optional)

```bash
# Read-only inspection (0 on-chain transactions)
node recover.mjs --status

# Attempt fee-checked timeout recovery for eligible reader-open channels past maxDuration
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
| `--rpc` / `--reader` / `--flopmesh-miners` / `--indexer` / `--blacklist` / `--faucet` | configured defaults | Endpoint overrides; see Configuration. |

### `spend_multiturn.mjs`

| Flag | Default | Description |
| :--- | :---: | :--- |
| `--escrow FLOP` | `0.8` | Escrow ceiling in FLOP (min `0.05`); actual escrow is job-sized at signing from the fresh plan. |
| `--min-voucher-est N` | `0.20` | First-pass minimum expected voucher to open; empty pool retries at fallback 0.09 same scan. Supervisor passes the exact floor it picked at, so pick and pre-sign match. |
| `--open-era-period N` / `--open-tip-flop FLOP` | `256` / `0.065` | Mortal era and open tip; 0.065 saturates verified priority ceilings. |
| `--turns N` | `40` | Maximum (ceiling) chained turns (`1–40`; adaptive brakes stop weaker channels earlier). |
| `--min-turns N` | `8` | Minimum (floor) turns for miner gate target + offer `maxTurns` filter (`1–40`, ≤ `--turns`). |
| `--max-tokens N` | `8` | Output token budget per turn (`8–1024`). |
| `--max-fee MULT` | `105` | Fee multiplier safety ceiling. |
| `--miner SS58` | *(auto)* | Pin a specific miner SS58 address instead of auto-ranking. |
| `--dry-run` | off | Validate balance/fee/pending/miner reachability; open no channel. |
| `--skip-preflight` | off | Emergency override of the infrastructure preflight gate (logged). |
| `--session-timeout MS` | `300000` | Overall retry budget for idempotent session stages (SDK hardcodes 60s aborts). |
| `--clear-pending` | off | Clear a saved unreconciled-open marker after manual verification. |
| `--max-parallel N` | `2` | Intended parallel workers; new escrow stops when recent open channels exceed this. Resume is never blocked by the count. |
| `--max-duration SEC` | `3600` | Requested channel-window ceiling; each miner gets its own `maxDurationSeconds` capped by this (floor `--min-duration 1800`). |
| `--min-duration SEC` | `1800` | Adaptive-duration floor: miners below it never pass the gate; at/above it the allowance formula with the 1200-block close margin decides. |
| `--safe-blocks N` | `1500` | Allowance brake width fallback: total Gn target = cap × N blocks when window age is unknown. |
| `--target-gn N` | `0` (recipe derives from min-turns × 31k prompt) | Miner-gate Gn target: gate uses the learned allowance ratio (median for ranking, highest observed for gates; /32 only as the no-observation prior) and canonical job plan. |
| `--close-margin-blocks N` | `1200` | Blocks of channel window reserved after allowance lands, for cooperative close (miner gate). Safe default; do not lower it to chase more turns. |
| `--prompt-tokens N` | `31000` | With `--repeat-prompt` (default on), target prompt size in tokens (clamped ≤ 31000). |
| `--repeat-prompt` | on | Repeat the ~31k-token dossier as fresh context every turn (`/no_think`). |
| `--journal PATH` | `~/.flop/open-journal.json` | Per-worker journal path for parallel operation; pending marker derives from it. |
| `--miner-candidates SS58,...` | — | Supervisor-gated candidate band for live-offer probing, in gated order. |
| `--strict-miner` | off | With `--miner`, never fall through to another miner. |
| `--keystore PATH` | `~/.flop/keystore.json` | Keystore path. |
| `--min-planned-escrow FLOP` | `0` | Fresh pre-sign planned-escrow floor. |
| `--escrow-target FLOP` | `0` | Exact planned-escrow target; supervisor normally sets this per slot. |
| `--slot N` | `0` | Worker slot identity for journals/intent coordination. |
| `--prompt-mode repeat\|natural` | `repeat` | Prompt mode; natural is opt-in seeded table tasks. |
| `--rpc` / `--reader` / `--flopmesh-miners` / `--indexer` / `--blacklist` | configured defaults | Endpoint overrides; see Configuration. |

### `claim_async.mjs`

| Flag | Default | Description |
| :--- | :---: | :--- |
| `--tries N` | `40` (`FLOP_TRIES`) | Retry-attempt budget. |
| `--wait-sec N` | `30` (`FLOP_WAIT_SEC`) | Fallback wait when no usable Retry-After is supplied. |
| `--min-wait N` | `15` (`FLOP_MIN_WAIT`) | Minimum wait floor applied to Retry-After. |
| `--max-duration-sec N` | `0` (`FLOP_CLAIM_MAX_DURATION_SEC`) | Session duration budget; 0 means no explicit duration cap in bare claim. |
| `--key PATH` / `--passphrase-file PATH` | configured defaults | DID identity and passphrase file paths. |
| `--nonce N` / `--state PATH` / `--fresh` | saved state | Claim nonce/state controls; fresh only after reconciliation. |
| `--faucet URL` / `--reader URL` | configured defaults | Endpoint overrides. |
| `--status` / `--address SS58` | off / keystore address | Read-only status or explicit address where supported. |

### `recover.mjs`

| Flag | Default | Description |
| :--- | :---: | :--- |
| `--status` | off | Read-only inspection; no transaction. |
| `--agent SS58` | keystore address | Agent whose reader-open channels are inspected. |
| `--keystore PATH` | `~/.flop/keystore.json` | Keystore path. |
| `--rpc URL,...` / `--reader URL,...` | configured defaults | Endpoint overrides. |
| `--force` | off | Bypass only the fee-below-escrow check; age, duration, payment-info, and free-balance checks still apply. |

---

## Configuration

Endpoints default to the public FLOP testnet services and can be overridden by environment or CLI flags (CLI wins). Comma-separated values are accepted where a list makes sense.

| Env | CLI | Default |
| :--- | :--- | :--- |
| `FLOP_RPC_URLS` / `FLOP_RPC_URL` | `--rpc` | Official WSS, PublicNode WSS, RubyNodes WSS, then the same three providers over HTTPS. Spend/recover/miner-cap/reconcile paths verify providers against pinned genesis and bounded finalized lag and skip wrong-chain backups. Supervisor balance/finality checks use the HTTPS-derived list; some legacy farm/reader paths use the first configured endpoint. |
| `FLOP_SESSION_TIMEOUT_MS` | `--session-timeout` | `300000` (session-stage retry budget, clamped 60s–900s) |
| `FLOP_READER_URLS` / `FLOP_READER_URL` | `--reader` | `https://testnet-reader.flop.network`, `https://testnet.flopscan.io` (claim) |
| `FLOP_FAUCET_URL` | `--faucet` (claim/farm) | `https://faucet.flop.network` |
| `FLOP_FLOPMESH_MINERS_URL` | `--flopmesh-miners` | `https://flopmesh.com/api/miners?all=1` |
| `FLOP_INDEXER_URL` | `--indexer` | `https://flopmesh.com` |
| `FLOP_MINER_BLACKLIST` | `--blacklist` | built-in blacklist plus your additions |
| `FLOP_DEBUG=1` | — | Log otherwise-swallowed errors to stderr. |

## Dependencies and SDK Limitation

Dependencies are **exact-pinned** in `package.json` with a committed `package-lock.json` (`@flop-labs/sdk` 0.19.0, `@polkadot/keyring`/`util`/`util-crypto` 14.0.3); install with `npm ci`.

The compute-channel session machinery this toolkit needs is **not** part of `@flop-labs/sdk`'s public package exports (only `connectFlopApi` is). Those internal `dist/compute-channel/*` modules are therefore loaded through `lib/sdk.mjs`, which verifies the installed SDK is exactly the pinned/tested version and that every required export exists, failing with a clear compatibility error otherwise. Upgrading the SDK requires re-testing and updating that adapter. SDK 0.19.0 breaking change handled here: `DirectSessionRuntime.info(channelId, key, enclaveKey)` requires the finalized channel enclave key as a 32-byte `Uint8Array` (all three call sites pass the snapshot channel `enclaveKey`); two-argument wrappers throw `TypeError` before any request.

## Tests

```bash
npm test        # node:test suite: prompt/line-reader, miner ranking, claim/recover/guard
                # decisions, BigInt amounts, state resume, SDK pin
npm run check   # node --check on every .mjs file
python3 test/supervisor_test.py            # supervisor state/balance/platform guards
```

## Troubleshooting

| Symptom / Error | Cause | Resolution |
| :--- | :--- | :--- |
| `503 faucet_busy` | Claim capacity full | Normal — with `queue:"busy"` the attempt was not forwarded and `claim_async.mjs` retries the **same nonce**; without it the nonce advances by 1 (it may be recorded as failed). Both wait `Retry-After` subject to the min-wait floor with no added jitter/backoff (extra wait after retry loses the queue slot; min-wait floor still applies). Ambiguous 5xx/network outcomes stop as `unknown` with state preserved — reconcile, never blindly re-claim with a fresh nonce. With a saved async receipt, the next session reconciles via one identical re-POST (idempotent, same nonce) before resuming receipt polling. |
| `403 agent_spend_missing` | No new settled spend since last faucet grant (faucet `/chain` minimum refill spend observed `0.425 FLOP` on 2026-12-22) | Settle at least 1 channel via `spend_multiturn.mjs` or the supervisor, then claim again. |
| `429` / `ip_cooldown` | Cloudflare or daily IP grant cap (`3/24h`) reached | Stop claiming and wait for the cooldown window to reset. |
| `RequiredToplocEvidenceMissing` | Miner did not submit TOPLOC commitment within `600s` | Script skips `force-settle` to save gas; escrow may remain locked until a fee-checked `computeChannel.timeout` recovery succeeds; verify channel state and balance before claiming a refund. |
| Stuck `open` channels | Channel waiting for `openedAt + maxDuration` | Run `node recover.mjs --status` to check remaining blocks, or run fee-checked recovery; legacy farm recovery is conditional and may skip net-negative or fail-closed channels. |

---

## Security Model

- **Passphrase Handling**: The passphrase is entered once via a masked/hidden prompt — or supplied as one stdin line with `FLOP_PASSPHRASE_STDIN=1` (e.g. `FLOP_PASSPHRASE_STDIN=1 node farm_multiturn.mjs ... < ~/.flop/passphrase`) — and kept in memory by the farm. Child scripts receive it over a **stdin pipe** with `FLOP_PASSPHRASE_STDIN=1`; it is not placed in child argv by these scripts. Do not export legacy passphrase env vars: supervisor children inherit the parent environment, while farm child-env construction strips legacy secret names. Legacy `FLOP_KPASS` / `TECHNOCORE_PASS` environment variables are still accepted when you run a script manually, but the farm never sets them. The scripts themselves never write the passphrase to disk; if you keep a passphrase file, protect it with `0600` and never commit it.
- **No Shell Injection Surface**: Child processes invoke `process.execPath` directly without `shell: true`.
- **Isolated Key Storage**: Private keys are stored outside the repository (`~/.technocore/identity.pem` and `~/.flop/keystore.json`) with `0600` permissions.
- **State Files**: `~/.flop/claim-state.json` and `~/.flop/farm-state.json` contain address, nonce/progress, and parameters. The open journal (`~/.flop/open-journal.json`, or per-worker `--journal` paths such as `~/.flop/journal-w0.json`) additionally contains the channel **SessionKey seed — treat it as a secret**: never commit, share, or copy it into chat/logs. Default journal/claim/farm/open-intent files are written atomically with `0600` permissions where the code creates them; supervisor state uses fsync+rename with a `.bak`, and logs/metrics/segments are not secret state files. `.gitignore` covers default in-repo state patterns, not every custom path you may configure.
- **Encrypted Transport**: Default RPC, mailbox, and reader connections use `wss://` and `https://`. If you override endpoints, keep them encrypted and trusted.
- **Testnet Disclaimer**: FLOP Testnet tokens have no monetary value. Always use dedicated testnet credentials.

---


## Prompt Mode

The default prompt mode is `repeat`, the proven long dossier repeated with fresh context every turn. Set `FLOP_PROMPT_MODE=natural` in the supervisor environment (or pass `--prompt-mode natural` to spend) to test seeded, varied analytical table tasks at the same approximate token size (natural tables use a digit-aware estimator because digits and pipes tokenize much more densely than prose) and short output limit. Natural prompts are deterministic per channel and turn so resume regenerates the same turn prompt. Compare Gn per turn, latency, session success, and settle rate before making natural mode a default.

Natural mode is an opt-in test path: live Gn/turn is not yet proven, and planning still uses repeat-prompt Gn estimates until live data exists. Compare the first channels against repeat mode and roll back if Gn/turn or latency worsens materially.

---

## License

Released under the [MIT License](LICENSE).


