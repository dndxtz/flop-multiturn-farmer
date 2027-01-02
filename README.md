<div align="center">

# FLOP Multi-Turn Farmer

**Node.js automation for FLOP Testnet compute channels, with an optional Python supervisor.**

[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

</div>

> [!WARNING]
> **Testnet only.** Use a dedicated testnet identity and passphrase. Never reuse a mainnet seed phrase, password, or wallet. This toolkit is not production software and has not been formally audited.

## Setup policy

This repository intentionally does **not** ship a ready-made farming setup.

Every strategy value below is a placeholder. Choose values from your own measurements, balance, risk tolerance, miner pool, fees, and current network conditions. The supervisor and spend commands fail closed when required strategy configuration is missing; placeholders are never treated as defaults.

Safety mechanisms remain enabled: write-ahead journals, exact journal resume, operator diversification, calibration and queue checks, cooperative-close-only settlement, on-chain mint verification, same-nonce claim reconciliation, and fee-checked recovery.

## Overview

The toolkit can:

- discover and rank serving miners;
- open journaled compute channels;
- run multi-turn sessions and checkpoint verified turns;
- wait for allowance and request cooperative close;
- count settlement only when the on-chain Agent voucher mint delta is positive;
- resume interrupted channels without opening a duplicate channel;
- run asynchronous faucet claims with persisted nonce and receipt state;
- inspect or recover eligible expired channels after a fee check;
- supervise multiple workers with separate journals and operators.

Voucher accounting follows the network rule:

```text
Agent vouchers = min(escrow, aggregate Gn × network tariff)
```

Escrow, prompt size, turn count, miner selection, claim timing, and parallelism determine whether a setup is sustainable. Measure them yourself; do not copy another operator's values blindly.

## Requirements

- Node.js 22 or newer
- Git
- Python 3 for `supervisor.py`
- Linux or WSL for the supervisor
- A dedicated FLOP Testnet identity

## Install

```bash
git clone https://github.com/dndxtz/flop-multiturn-farmer.git
cd flop-multiturn-farmer
npm ci
node init_did.mjs
```

Back up the generated identity and keystore outside the repository. Keep local state and passphrase files private, with `0600` permissions where supported.

## Required supervisor configuration

Create a local environment file or wrapper outside version control. Replace every placeholder with your own value:

```bash
export FLOP_ADDRESS="<YOUR_TESTNET_SS58_ADDRESS>"
export FLOP_PASSPHRASE_FILE="<PATH_TO_LOCAL_PASSPHRASE_FILE>"

export FLOP_ESCROW_TIERS="<COMMA_SEPARATED_ESCROW_CEILINGS>"
export FLOP_MAX_PARALLEL="<WORKER_COUNT>"
export FLOP_RESERVE="<RESERVE_FLOP>"
export FLOP_MIN_VOUCHER_EST="<FIRST_PASS_VOUCHER_FLOOR>"
export FLOP_FALLBACK_MIN_VOUCHER_EST="<FALLBACK_VOUCHER_FLOOR>"
export FLOP_MIN_PLANNED_ESCROW="<MINIMUM_PLANNED_ESCROW_OR_ZERO>"

export FLOP_TURNS="<MAXIMUM_TURNS>"
export FLOP_MIN_TURNS="<MINIMUM_TURNS>"
export FLOP_CLOSE_MARGIN_BLOCKS="<CLOSE_MARGIN_BLOCKS>"
export FLOP_PROMPT_MODE="<repeat-or-natural>"
export FLOP_PROMPT_TOKENS="<PROMPT_TOKEN_TARGET>"
export FLOP_MAX_TOKENS="<OUTPUT_TOKEN_LIMIT>"
export FLOP_MAX_DURATION="<MAXIMUM_CHANNEL_DURATION_SECONDS>"
export FLOP_MIN_DURATION="<MINIMUM_CHANNEL_DURATION_SECONDS>"
export FLOP_SAFE_BLOCKS="<ALLOWANCE_SAFETY_BLOCKS>"
export FLOP_MAX_FEE="<FEE_MULTIPLIER_CEILING>"

export FLOP_OPEN_ERA_PERIOD="<OPEN_ERA_PERIOD>"
export FLOP_OPEN_TIP_FLOP="<OPEN_TIP_FLOP>"
export FLOP_QUALITY_TARGET_TURNS="<QUALITY_TARGET_TURNS>"
export FLOP_GN_PER_TURN_REFERENCE="<MEASURED_REFERENCE_GN_PER_TURN>"
export FLOP_UNKNOWN_MINER_MAX_ESCROW="<UNKNOWN_MINER_ESCROW_CAP>"

export FLOP_CLAIM_TARGET_REFILL="<CLAIM_TARGET_REFILL>"
export FLOP_CLAIM_BACKGROUND_BALANCE="<BACKGROUND_CLAIM_BALANCE>"
export FLOP_CLAIM_BACKGROUND_RUNWAY_BALANCE="<SHORT_RUNWAY_BALANCE>"
export FLOP_CLAIM_BACKGROUND_DURATION_SEC="<CLAIM_SESSION_SECONDS>"
export FLOP_CLAIM_BACKGROUND_TRIES="<CLAIM_ATTEMPT_BUDGET>"

python3 supervisor.py
```

Optional configuration includes:

```bash
export FLOP_SLOT_ESCROW_TARGETS="<COMMA_SEPARATED_SLOT_TARGETS>"
export FLOP_SLOT_ESCROW_TARGET_DURATION="<TARGET_SLOT_DURATION_FLOOR>"
export FLOP_SLOT_ESCROW_TARGET_MIN_FINISH_TIER="<TARGET_SLOT_HISTORY_FLOOR>"
export FLOP_SKIP_SLOTS="<COMMA_SEPARATED_SLOTS_TO_SKIP>"
export FLOP_ENDPOINT_BLACKLIST="<COMMA_SEPARATED_ENDPOINT_SUBSTRINGS>"
export FLOP_ALLOW_UNKNOWN_HIGH_ESCROW="<0-or-1>"
export FLOP_CLAIM_DISABLED="<0-or-1>"
export FLOP_FLOPSCAN_SHADOW="<0-or-1>"
export FLOP_FLOPSCAN_GATE="<0-or-1>"
export FLOP_FLOPSCAN_GATE_FAIL_CLOSED="<0-or-1>"
export FLOP_FLOPSCAN_SHADOW_MIN_SAMPLE_6H="<MINIMUM_6H_SESSION_SAMPLE>"
export FLOP_FLOPSCAN_SHADOW_MIN_PAID_6H="<MINIMUM_6H_PAID_SESSIONS>"
export FLOP_FLOPSCAN_SHADOW_MIN_LONG_PAID_6H="<MINIMUM_6H_LONG_PAID_SESSIONS>"
export FLOP_FLOPSCAN_SHADOW_MAX_STALE_LOCKED_RATIO="<MAXIMUM_6H_STALE_LOCKED_RATIO_0_TO_1>"
export FLOP_FLOPSCAN_SHADOW_STALE_LOCKED_AGE_MINUTES="<STALE_LOCKED_AGE_MINUTES>"
export FLOP_FLOPSCAN_SHADOW_MAX_LAST_LONG_PAID_AGE_MINUTES="<MAX_LAST_LONG_PAID_AGE_MINUTES_0_DISABLES>"
export FLOP_FLOPSCAN_SHADOW_MAX_BAD_END_RATIO="<MAXIMUM_6H_DROPPED_PLUS_REFUNDED_RATIO_0_TO_1>"
export FLOP_FLOPSCAN_SHADOW_MIN_MEDIAN_VOUCHER="<MINIMUM_6H_MEDIAN_PAID_VOUCHER>"
export FLOP_OPEN_MODE="<offer-or-force>"
export FLOP_DIRECT_SLOTS="<COMMA_SEPARATED_SLOTS_FOR_DIRECT_OPENS>"
export FLOP_DIRECT_MINERS="<COMMA_SEPARATED_MINER_ADDRESSES>"
export FLOP_DIRECT_MINERS_W<SLOT>="<OPTIONAL_MINER_ADDRESSES_FOR_ONE_SLOT>"
export FLOP_DIRECT_MAX_DURATION="<DIRECT_WINDOW_CEILING_BLOCKS_600_TO_14400>"
export FLOP_DIRECT_MIN_DURATION="<DIRECT_WINDOW_FLOOR_BLOCKS_600_TO_14400>"
export FLOP_DIRECT_TURNS="<DIRECT_TURN_CEILING>"
export FLOP_DIRECT_MIN_VOUCHER_EST="<DIRECT_VOUCHER_FLOOR_0_TO_2>"
export FLOP_DIRECT_OPEN_TIP_FLOP="<DIRECT_BASE_TIP_0_TO_2>"
export FLOP_DIRECT_WAIT_SECONDS="<DIRECT_WATCH_SECONDS_0_TO_900>"
export FLOP_MIN_FREE_MEMORY_MB="<FREE_MEMORY_FLOOR_MB_0_DISABLES>"
export FLOP_OFFER_INDEXER_URLS="<COMMA_SEPARATED_HTTPS_OFFER_INDEXERS>"
export FLOP_AUTO_RECOVER="<0-or-1>"
export FLOP_AUTO_RECOVER_INTERVAL_SECONDS="<AUTO_RECOVER_INTERVAL_60_TO_3600>"
export FLOP_SERVING_MAX_QUEUE="<SERVING_QUEUE_CEILING_1_TO_128>"
```

Flopscan shadow evidence is log-only: similar-escrow ends, typical Gn/pace, and overall 6-hour on-chain paid/long-paid/dropped/refunded/fresh-locked/stale-locked/open counts, last long-paid age, and median paid voucher and duration are recorded for shortlisted miners, including would-skip reasons when a threshold above is crossed. The stale-locked ratio excludes fresh in-flight locked channels from its denominator, so opening many new channels cannot dilute a stale majority among settled-age sessions. Shadow results never change gate, ranking, or picks unless `FLOP_FLOPSCAN_GATE=1` is explicitly set: then shortlisted miners whose 6-hour summary crosses a threshold are filtered out before any spend spawns and cooled down, and if every candidate is rejected nothing spawns. Miners whose Flopscan record is unavailable are kept by default (fail-soft) and are rejected only with `FLOP_FLOPSCAN_GATE_FAIL_CLOSED=1`; unavailable miners are never cooled down.

`FLOP_OPEN_MODE` selects how a fresh channel may open and defaults to `force`: `offer` requires a live signed offer and skips or re-picks a miner when none is available, while `force` probes for signed offers first and then permits a force-open fallback. The `--open-mode <offer|force|direct>` command-line option overrides the environment setting, and invalid values fail closed.

`FLOP_DIRECT_SLOTS` makes the listed slots open long channels with a bare `openChannel` instead, whatever `FLOP_OPEN_MODE` says; without it nothing changes. Each listed slot needs a `FLOP_SLOT_ESCROW_TARGETS` entry, which is the exact escrow it locks. `FLOP_DIRECT_MINERS` is required: only those miners are used, and never an offer or a force-open. `FLOP_DIRECT_MINERS_W<slot>` replaces that list for one slot, for example one with a larger escrow target. Durations are in blocks and default to a window of 10000 to 12000 (about 5 to 6 hours); the other defaults are 240 turns, a 2 FLOP voucher estimate, the `FLOP_OPEN_TIP_FLOP` base tip, and a 240 second watch. Invalid values refuse to start.

A direct slot prepares its miners first (signed session-info proof, model identity, calibration, and an enclave key that at least two other agents' open channels confirm), then watches on-chain capacity on every WSS RPC and opens on the first one with room. Room usually lasts a few seconds and other wallets compete for it. A lost race moves no escrow but still costs the transaction fee plus tip, up to three times per run, so set the tips with that in mind. The tip follows recent `openChannel` tips up to `FLOP_OPEN_TIP_MAX_FLOP`. After the slot stop-loss trips, a direct slot opens nothing for six hours and then gets one new try; it does not fall back to normal opens. For one channel by hand, use `--open-mode direct` with `--miner` or `--miner-candidates` and `--direct-wait <SECONDS>`.

`FLOP_MIN_FREE_MEMORY_MB` (default 500, 0 disables) holds new opens while available memory minus swap in use is below it. Each running channel is its own Node process of roughly 275 MB, so ten slots need about 4 GB. Running channels are not affected, and the check is skipped where `/proc/meminfo` does not exist.

Fresh opens merge signed offers from the runtime mailbox, `FLOP_OFFER_INDEXER_URLS` (default `https://mailbox.testnet.flop.network,https://flopmesh.com,https://hayesfloptribe.com`; `--offer-indexer-urls` overrides), and a direct `POST <endpoint>/session/offer` quote when the endpoint passes the public-HTTPS safety check. Discovery is fail-soft per source, deduplicated by miner and nonce, and every offer still passes the signed-term, expiry, and used-nonce filters. Before any journal write or open signature, a fresh open also requires `requestSessionInfoProof` to report ready with a matching model hash; resume is never blocked by this proof check.

Recovery tip defaults to 0.07 FLOP, settable via `--tip` or `FLOP_RECOVER_TIP_FLOP` (independent of the open tip); recovery era defaults to 128 blocks, settable via `--era` or `FLOP_RECOVER_ERA_PERIOD`. `FLOP_AUTO_RECOVER=1` opt-in enables periodic fee-checked `node recover.mjs` sweeps every `FLOP_AUTO_RECOVER_INTERVAL_SECONDS` (default 300, bounded 60..3600). It is off by default, never passes `--force`, feeds the passphrase through stdin, and skips a tick while the open lock is busy or another open outcome is unproven so recovery cannot race open/close nonces. A confirmed channel in turns, allowance, or close does not block a sweep; active slot channels are passed to `recover.mjs` as exact `--exclude-channel` ids so a sweep can never timeout a channel a worker still owns.

When a positive slot escrow target is configured, its duration and finish-tier settings are also required.

Long-haul sessions are opt-in: `FLOP_TURNS` and `FLOP_MIN_TURNS` (and the matching `--turns` / `--min-turns` flags) accept integers up to 320, and the supervisor spend subprocess budget covers the configured maximum channel duration plus a close allowance. `FLOP_SERVING_MAX_QUEUE` optionally raises or lowers the serving-queue ceiling (`waiting + in_progress`, integer 1..128, default 12) consistently across supervisor picks, calibration enrichment, and the spend pre-sign gate; `waiting` must still be 0, at least 3 slots must be free, utilisation must stay at or below 75%, and the Flopscan gate is unchanged.

Path settings retain local defaults and may be overridden with `FLOP_REPO_DIR`, `FLOP_SUPERVISOR_DIR`, `FLOP_HOME`, `FLOP_FARM_LOG`, `FLOP_SUPERVISOR_LOG`, `FLOP_SEGMENT_DIR`, `FLOP_SUPERVISOR_STATE`, `FLOP_SUPERVISOR_METRICS`, and `FLOP_SUPERVISOR_LOCK`.

An `OPEN_PAUSED` file in the supervisor directory pauses new opens while existing journal channels continue to resume or close.

## Single-channel spend

Bare spend also requires explicit strategy flags:

```bash
node spend_multiturn.mjs \
  --escrow "<ESCROW_CEILING_FLOP>" \
  --turns "<MAXIMUM_TURNS>" \
  --min-turns "<MINIMUM_TURNS>" \
  --max-tokens "<OUTPUT_TOKEN_LIMIT>" \
  --max-duration "<MAXIMUM_DURATION_SECONDS>" \
  --min-duration "<MINIMUM_DURATION_SECONDS>" \
  --max-fee "<FEE_MULTIPLIER_CEILING>" \
  --safe-blocks "<ALLOWANCE_SAFETY_BLOCKS>" \
  --close-margin-blocks "<CLOSE_MARGIN_BLOCKS>" \
  --open-era-period "<OPEN_ERA_PERIOD>" \
  --open-tip-flop "<OPEN_TIP_FLOP>" \
  --min-voucher-est "<FIRST_PASS_VOUCHER_FLOOR>" \
  --fallback-min-voucher-est "<FALLBACK_VOUCHER_FLOOR>" \
  --min-planned-escrow "<MINIMUM_PLANNED_ESCROW_OR_ZERO>" \
  --max-parallel "<INTENDED_PARALLEL_WORKERS>" \
  --prompt-tokens "<PROMPT_TOKEN_TARGET>" \
  --prompt-mode "<repeat-or-natural>" \
  --journal "<PATH_TO_WORKER_JOURNAL>"
```

Use `--dry-run` with the same explicit configuration to validate without opening a channel. Use `--miner <SS58>` and `--strict-miner` only when you deliberately want to pin a miner.

Exact escrow-target mode additionally requires:

```bash
--escrow-target "<EXACT_PLANNED_ESCROW>"
--escrow-target-duration "<TARGET_DURATION_FLOOR>"
--escrow-target-min-finish-tier "<TARGET_HISTORY_FLOOR>"
```

## Claims

Choose your own claim retry and duration budget:

```bash
node claim_async.mjs \
  --tries "<ATTEMPT_BUDGET>" \
  --max-duration-sec "<SESSION_SECONDS>"
```

Claim state is persisted before submission. A saved receipt is reconciled with the same nonce; do not start parallel claim sessions for the same account or rotate a nonce while an outcome is unknown. A queued or pending response is not payment. Payment requires faucet success and a reconciled balance increase.

Read-only status:

```bash
node claim_async.mjs --status --address "<YOUR_TESTNET_SS58_ADDRESS>"
```

## Discord notifier

`discord_notify.py` is an optional, read-only watcher that runs apart from the farmer and needs only Python 3. Every 60 seconds it reads the public channel API for each listed wallet and posts a Discord embed when a channel opens, starts settling, settles, or times out, and once when a wallet has had no open channel for `IDLE_ALERT_MINUTES`. The first run records existing channels without posting them.

```bash
cp .flop-discord.env.example ~/.flop-discord.env
chmod 600 ~/.flop-discord.env
# Fill in DISCORD_WEBHOOK_URL and WATCH_WALLETS, then:
python3 discord_notify.py --test
python3 discord_notify.py
```

Set `DISCORD_MENTION_USER_ID` to your numeric Discord user ID to be pinged on every message.

`BANNER_RENDERER` is an optional program that receives each alert as JSON on stdin and writes a PNG to stdout; the image is attached to the message, and a failure falls back to the plain embed. `--preview` posts the latest settled channel once.

The webhook URL is a secret: keep it only in `~/.flop-discord.env`, which git ignores.

## Recovery

Inspect first:

```bash
node recover.mjs --status
```

Recovery checks channel state, age, payment information, free balance, and whether the timeout fee is below escrow. `--force` bypasses only the fee-below-escrow check. Verify the resulting channel state and balance before treating escrow as refunded.

## Legacy farm loop

`farm_multiturn.mjs` is retained for compatibility and also requires explicit strategy flags. Run it with `--help` for the placeholder list. Prefer the supervisor for multi-worker operation.

## Prompt modes

- `repeat`: repeats a structured dossier as fresh context.
- `natural`: uses deterministic seeded analytical table tasks.

Neither mode is selected for you. Compare Gn per turn, latency, session success, allowance fit, close success, and mint-proven voucher under your own configuration before relying on either mode.

## Safety model

- A journal is written before a value-moving open is broadcast.
- An unproven open outcome stops new escrow until chain evidence resolves it.
- Parallel slots use separate journals and must not stack channels on one operator.
- Directory announcements are not serving proof; calibration, queue, endpoint, capacity, and fresh pre-sign checks still apply.
- Force-settle is off by default. With `FLOP_FORCE_SETTLE_FALLBACK=1` it runs only as a last resort, after bounded cooperative close delivery is exhausted while the channel is still Open on-chain. The trigger is early: as soon as close escalation switches to polling through expiry+grace (delivery budget or watchdog escalation cap exhausted) while more than 120 blocks remain before expiry, instead of waiting for expiry. It first re-reads chain state and skips (with a log line) unless the channel is Open, TOPLOC evidence exists (otherwise the chain rejects with `RequiredToplocEvidenceMissing`), no cooperative close delivery is in flight (a hung SDK leg whose watchdog escalation cap is exhausted counts as exhausted, including mixed 409/`CLOSE_EXPIRED` endings), and force-settle fee + tip stays below escrow. The extrinsic is signed directly with the recover tip (`FLOP_RECOVER_TIP_FLOP`, default 0.07, negative values rejected) and mortal era (`FLOP_RECOVER_ERA_PERIOD`, default 128), because the SDK `chain.forceSettle` path signs with tip 0. Open, force-settle, and recover submits share a cross-process account-nonce file lock (`~/.flop/nonce-submit.lock`, override `FLOP_NONCE_LOCK_PATH`) so parallel slots cannot reuse one nonce.
- A force-settled channel is paid only after its challenge window: `recover.mjs` calls `finalize` once the chain state is Settling and block >= challengeEnd (fee-checked, no `--force` needed). Cooperative close remains the primary path and the only one that counts as settled in-process.
- Settlement requires cooperative close (or a finalized force-settle) plus positive on-chain mint delta.
- Claim receipts and nonces are persisted and reconciled without parallel submission.
- Recovery is exact-channel and fee-checked.
- Passphrases are supplied through a hidden prompt, local file, or stdin pipe, never committed to the repository.

## Endpoint configuration

Public testnet endpoints have local defaults and can be overridden:

| Environment | CLI |
| :--- | :--- |
| `FLOP_RPC_URLS` / `FLOP_RPC_URL` | `--rpc` |
| `FLOP_READER_URLS` / `FLOP_READER_URL` | `--reader` |
| `FLOP_FLOPMESH_MINERS_URL` | `--flopmesh-miners` |
| `FLOP_INDEXER_URL` | `--indexer` |
| `FLOP_FAUCET_URL` | `--faucet` |
| `FLOP_MINER_BLACKLIST` | `--blacklist` |
| `FLOP_SESSION_TIMEOUT_MS` | `--session-timeout` |

RPC providers are verified against the pinned testnet genesis and bounded finalized lag where the relevant path supports failover.

## Dependencies

Dependencies are exact-pinned in `package.json` and `package-lock.json`. Install with `npm ci`. The session adapter in `lib/sdk.mjs` verifies the pinned SDK version and required internal exports before use.

## Tests

```bash
npm test
npm run check
python3 test/supervisor_test.py
```

## Troubleshooting

- **Missing strategy configuration:** replace every placeholder in your local environment or command. The tools intentionally do not inherit a tuned setup.
- **No miner passes:** inspect the rejection breakdown and your own gate values. Do not weaken safety checks merely to force an open.
- **Claim pending:** keep the saved receipt and let same-nonce reconciliation continue. Pending is not paid.
- **Channel close unknown:** preserve the journal and reconcile from chain state. Do not open a replacement from the same slot until the outcome is terminal or proven safe.
- **Escrow locked:** inspect with `recover.mjs --status`; recover only when the exact channel and fee make the transaction worthwhile.

## License

Released under the [MIT License](LICENSE).
