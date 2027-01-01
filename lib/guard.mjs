// Pure guard decisions for infrastructure preflight, open-transaction
// reconciliation, and the farm circuit breaker. No network/chain side
// effects here; scripts gather evidence and ask these functions.
//
// Incident 2026-12-21: channels were opened while WSS RPC was disconnecting
// (1006) and both readers were down. Two openChannelWithOffer submissions
// timed out unconfirmed, the channels had actually opened, escrow locked,
// and the farm retried 30s later doubling the loss. These guards exist so
// that sequence cannot repeat: no channel open on broken infrastructure,
// never abandon an unconfirmed open, and stop the whole farm instead of
// retrying into the same loss.
import { toRawBigInt } from './common.mjs';

// Preflight gate before opening a NEW channel. All three legs must be
// proven healthy (true); unknown/null counts as failed — opening escrow on
// unverified infrastructure is exactly the incident being prevented.
// skip=true is the explicit emergency bypass (--skip-preflight); failures
// are still reported so the log shows what was overridden.
// Observed open-channel fee at ~100x multiplier was ~1.16 FLOP on top of
// 0.55 escrow; 1.25 FLOP buffer covers that with margin. When the balance
// covers escrow + this buffer, the faucet claim lane is not needed for
// this channel, so faucet health downgrades to a warning.
export const CHANNEL_FEE_BUFFER_RAW = 125n * 10n ** 16n; // 1.25 FLOP

export function channelAffordable({ balanceRaw, escrowRaw, feeBufferRaw = CHANNEL_FEE_BUFFER_RAW } = {}) {
  if (balanceRaw === null || balanceRaw === undefined) return false;
  try {
    return toRawBigInt(balanceRaw) >= toRawBigInt(escrowRaw) + toRawBigInt(feeBufferRaw);
  } catch {
    return false;
  }
}

// Session-open on this machine stalled 146s before succeeding and the
// 900s channel window then expired into retirement (409) before turns
// finished. 1800s leaves room for the 300s session budget + 25 turns +
// cooperative close, while offer filtering still requires the miner's
// signed offer maxDuration to support it.
export const DEFAULT_MAX_DURATION_SECONDS = 3600;

// Balance gate before spend. Resuming a journal-proven open channel must
// not be blocked by the escrow+buffer minimum: that escrow is already
// locked on-chain and the free balance is expected to be low (observed
// 0.1526 FLOP after opening). New escrow still requires the minimum.
export function spendBalanceGate({ balanceRaw, escrowRaw, resume = false } = {}) {
  if (resume) return { ok: true, reason: 'resume: escrow already locked' };
  const min = toRawBigInt(escrowRaw) + 15n * 10n ** 16n; // escrow + 0.15
  const bal = balanceRaw === null || balanceRaw === undefined ? 0n : toRawBigInt(balanceRaw);
  return { ok: bal >= min, reason: bal >= min ? null : 'insufficient for escrow + fee buffer' };
}

// Reader pending-channel guard. Intended parallelism is maxParallel
// workers (user recipe: maks 3 paralel), so opening the 3rd channel
// while 2 are open -- plus possibly one older channel awaiting expiry
// still reading as open -- must proceed. Only a count beyond that
// stops new escrow (reader lag after settle, or runaway opens).
// Resume is never blocked: the journal-proven channel is itself one
// of the open rows, and blocking it would strand its escrow.
// Count recent reader-open rows that can still represent live or
// unreconciled work. Exact channel IDs proven terminal in local
// journals (retired/settled/expired) may remain Open on chain until
// expiry, but they no longer occupy a worker slot; counting them
// can idle refill even when fewer than maxParallel spends are live.
// Unknown open rows still count fail-closed.
export function recentOpenChannelCount(openRows = [], { nowMs = Date.now(), terminalChannelIds = [] } = {}) {
  const terminal = new Set([...terminalChannelIds].map((id) => String(id || '').toLowerCase()).filter(Boolean));
  const twoHoursAgo = Number(nowMs) - 2 * 3600 * 1000;
  return (Array.isArray(openRows) ? openRows : []).filter((c) => {
    if (!c || c.status !== 'open') return false;
    if (terminal.has(String(c.channelId || '').toLowerCase())) return false;
    return !c.updatedAt || Number(c.updatedAt) >= twoHoursAgo;
  }).length;
}

export function pendingChannelDecision({ recentOpen = 0, maxParallel = 3, resume = false } = {}) {
  if (resume) return { ok: true, reason: 'resume: journal-proven channel' };
  const limit = Math.max(1, Math.floor(Number(maxParallel) || 3));
  const n = Math.max(0, Math.floor(Number(recentOpen) || 0));
  return n > limit
    ? { ok: false, reason: `${n} active (<2h) open channels exceeds maxParallel ${limit}` }
    : { ok: true, reason: null };
}

export function preflightDecision({
  wssOk, httpsOk, readerOk, chainOk, faucetReady, skip = false, resume = false,
  balanceSufficient = false,
} = {}) {
  // Machine profile 2026-12-21: WSS from this host disconnects (1006)
  // repeatedly while HTTPS RPC answers balance/fee/reconciliation queries.
  // Either proven-healthy RPC leg satisfies the chain leg; neither does not.
  const rpcVia = wssOk === true ? 'wss' : (httpsOk === true ? 'https' : null);
  const failures = [];
  const warnings = [];
  if (!rpcVia) failures.push('no rpc leg proven healthy (wss and https both failed)');
  // Resuming a journal-proven open channel opens no new escrow, so faucet
  // health (claim lane) and the reader must not block it; they are warnings.
  // The RPC leg still fail-closes resume: turns/settle need chain access.
  // Readers from this machine are flaky (valid one minute, down the next;
  // spend attempts 18:31/18:39/18:49 WIB 2026-12-21 all died here with no
  // escrow opened). The reader's job in preflight is proving pending/open
  // channels; chain storage over HTTPS RPC proves the same thing directly.
  // Reader down + chain storage readable = warning. Both down = fail-closed.
  if (readerOk !== true) {
    if (resume || chainOk === true) warnings.push('no reader returned valid compute-channels data (chain storage verified instead)');
    else failures.push('no reader returned valid compute-channels data and chain storage unreadable');
  }
  // Faucet health only gates opening escrow when a claim is actually
  // needed to fund it. With sufficient balance it is a warning; RPC and
  // pending-channel legs above remain fail-closed either way.
  const faucetSoft = (resume || balanceSufficient) ? warnings : failures;
  if (faucetReady !== true) faucetSoft.push('faucet health not ready');
  if (skip) return { ok: true, skipped: failures.length > 0, failures, warnings, rpcVia };
  return { ok: failures.length === 0, skipped: false, failures, warnings, rpcVia };
}

// SDK 0.17.2 hardcodes 60s AbortSignal.timeout in its direct-session
// runtime (info/open/turn) with no configuration option. On this machine
// those aborts fire on slow-but-alive paths, so idempotent session stages
// are retried inside a longer overall budget. Only transient
// timeout/network errors retry; anything else is a real failure.
export function stageRetryDecision({ error, elapsedMs = 0, budgetMs = 300_000 } = {}) {
  const m = String(error?.message || error || '');
  // Miner worker warm-up is explicit and bounded: session-open
  // returns 503 with worker age + warm-up seconds. Waiting the
  // remaining warm-up in-process avoids exhausting the generic
  // 300s session budget, exiting, and resuming the same journal
  // only to retry the same known wait. Cap total wait at 900s.
  const warmup = /worker started\s+(\d+)\s*s ago \(warm-up\s+(\d+)\s*s\)/i.exec(m);
  if (warmup) {
    const remainingMs = Math.max(
      0, (Number(warmup[2]) - Number(warmup[1])) * 1000);
    if (elapsedMs + remainingMs > 900_000) {
      return { retry: false, reason: 'miner warm-up exceeds 900s session wait cap' };
    }
    return {
      retry: true,
      delayMs: remainingMs + 2_000,
      reason: `miner warm-up remaining ${Math.ceil(remainingMs / 1000)}s`,
    };
  }
  const transient = /aborted due to timeout|timeout|timed out|AbortError|fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket|network|502|503|504/i.test(m);
  if (!transient) return { retry: false, reason: 'non-transient error' };
  if (elapsedMs >= budgetMs) return { retry: false, reason: 'session timeout budget exhausted' };
  return { retry: true, reason: 'transient timeout/network within session budget' };
}

export function extractTxHash(message) {
  const m = /0x[0-9a-f]{64}/i.exec(String(message ?? ''));
  return m ? m[0].toLowerCase() : null;
}

// Reconcile an open submission whose outcome is unconfirmed.
// Evidence, strongest first:
//   chainChannel  channel read directly from chain storage (id + state)
//   afterIds vs beforeIds  reader open-channel ids after vs before submit
//   txStatus      'in_block' | 'finalized' | 'failed' | 'not_found' | 'unknown'
// Returns outcome 'opened' | 'not_opened' | 'unknown'. 'not_opened' is
// only returned on proof (tx definitively failed and no new channel);
// anything ambiguous stays 'unknown' so callers stop instead of guessing.
export function reconcileDecision({ txStatus = 'unknown', beforeIds = null, afterIds = null, chainChannel = null, txBlock = null, finalizedBlock = null, txFinalized = false } = {}) {
  if (chainChannel?.channelId) {
    return { outcome: 'opened', channelId: String(chainChannel.channelId), via: 'chain-storage' };
  }
  // A failed tx only proves not_opened once its block is finalized;
  // an unfinalized failure can be reorged away (bugfix 4).
  const failedFinal = txStatus === 'failed' && (txFinalized === true ||
    (txBlock !== null && txBlock !== undefined &&
     finalizedBlock !== null && finalizedBlock !== undefined &&
     Number(finalizedBlock) >= Number(txBlock)));
  if (Array.isArray(beforeIds) && Array.isArray(afterIds)) {
    const fresh = afterIds.map(String).filter((id) => !beforeIds.map(String).includes(id));
    if (fresh.length > 0) return { outcome: 'opened', channelId: fresh[0], via: 'reader' };
    if (failedFinal) return { outcome: 'not_opened', via: 'tx-failed-finalized' };
    return { outcome: 'unknown', via: 'reader-no-new-channel' };
  }
  if (failedFinal && Array.isArray(afterIds)) {
    return { outcome: 'not_opened', via: 'tx-failed-finalized' };
  }
  return { outcome: 'unknown', via: 'insufficient-evidence' };
}

// Farm circuit breaker. Trips (stop everything, no retry) when:
//   - an open submission is unreconciled (channel may exist, escrow may be
//     locked; opening another attempt repeats the incident), or
//   - balance fell by more than maxLossRaw (default 2x escrow + 0.5 FLOP
//     fee buffer) in this run without a single channel settling.
// After at least one settle the balance rule no longer applies: refill
// claims and escrow cycling make balance deltas ambiguous, and the
// unreconciled-open rule still guards the dangerous case.
export function circuitBreakerDecision({
  unreconciledOpen = false, startBalanceRaw, currentBalanceRaw,
  settledThisRun = 0, escrowRaw, maxLossRaw = null,
} = {}) {
  if (unreconciledOpen) {
    return { trip: true, reason: 'unreconciled open submission; refusing to open another channel' };
  }
  if (settledThisRun > 0) return { trip: false, reason: null };
  const start = toRawBigInt(startBalanceRaw);
  const current = toRawBigInt(currentBalanceRaw);
  const escrow = toRawBigInt(escrowRaw);
  const limit = maxLossRaw !== null && maxLossRaw !== undefined
    ? toRawBigInt(maxLossRaw)
    : escrow * 2n + 10n ** 18n / 2n;
  const loss = start - current;
  if (loss > limit) {
    return {
      trip: true,
      reason: `balance dropped ${loss} raw (> max loss ${limit} raw) with no channel settled this run`,
      lossRaw: loss, limitRaw: limit,
    };
  }
  return { trip: false, reason: null, lossRaw: loss, limitRaw: limit };
}

// --- Machine-profile allowance adaptation (2026-12-21) ---
// Two channels verified 24-25 turns (~365k Gn/turn, ~9M Gn total) but
// their miners' allowance caps (7,419 / 8,390 Gn/block) needed
// ~1,089-1,182 blocks to cover that Gn; the channel retired (409)
// before cooperative close. Interim safe budget for this machine:
// Safe defaults proven 2026-12-24: a 2400-block channel budgets
// 1500 blocks of allowance and reserves the last 900 blocks for
// cooperative close. Close started with only ~146 blocks left on
// a local 40-turn channel and nearly expired unsettled, while a
// 900-block margin absorbed session/close 502 + resubmits and
// minted. Unknown window age fails closed to safe-blocks 1500.
export const ALLOWANCE_SAFE_BLOCKS = 1500n;
export const CLOSE_MARGIN_BLOCKS = 1200n;
// Fallback block clock for the pre-turn brake when a best-head read
// fails. Live blocks were about 1.35-2s; 1.2s/block plus a small
// safety pad still overestimates age (the safe direction) without
// the old 1 block/sec assumption that stopped a 32-turn plan at 21
// turns with 1794 blocks still remaining (2026-12-26).
export const BRAKE_BLOCK_SECONDS_EST = 1.2;
export const BRAKE_ESTIMATE_SAFETY_BLOCKS = 30n;

function positiveBigInt(v) {
  if (v === null || v === undefined) return 0n;
  try {
    const n = BigInt(String(v).split('.')[0]);
    return n > 0n ? n : 0n;
  } catch { return 0n; }
}

// Estimate the current block from a proven anchor (the Open snapshot
// block and the wall time it was observed). The anchor matters: the
// old estimate added elapsed turn seconds to openedBlock at
// 1 block/sec, double-counting session delay and overstating age by
// roughly a third. Callers should prefer an actual best-head read;
// this is only the bounded RPC-failure fallback.
export function estimateCurrentBlock({
  anchorBlock, anchorAtMs, nowMs = Date.now(),
  blockSeconds = BRAKE_BLOCK_SECONDS_EST,
  safetyBlocks = BRAKE_ESTIMATE_SAFETY_BLOCKS,
} = {}) {
  const anchor = positiveBigInt(anchorBlock);
  const start = Number(anchorAtMs);
  const now = Number(nowMs);
  const seconds = Number(blockSeconds);
  if (anchor <= 0n || !Number.isFinite(start) || !Number.isFinite(now)
      || !(seconds > 0)) return 0n;
  const elapsedBlocks = Math.ceil(Math.max(0, now - start) / 1000 / seconds);
  return anchor + BigInt(elapsedBlocks) + positiveBigInt(safetyBlocks);
}

// Effective allowance cap: the binding snapshotCap from channel open.
// currentCap is cap_gflops-scale (observed 660,175 vs snapshotCap
// 11,002), so min() only ever picks the snapshot leg when present.
// A healthy channel whose later snapshot reports snapshotCap=0 falls
// back to currentCap/32 (binding ratio, observed 167,818 -> 5,244),
// never to the raw currentCap, which would disable the brake.
export function effectiveAllowanceCap({ snapshotCap, currentCap } = {}) {
  const a = positiveBigInt(snapshotCap);
  const b = positiveBigInt(currentCap);
  if (a > 0n && b > 0n) return a < b ? a : b;
  if (a > 0n) return a;
  return b > 0n ? b / 32n : 0n;
}

export function allowanceCapTargetGn(capGnPerBlock, safeBlocks = ALLOWANCE_SAFE_BLOCKS) {
  const cap = positiveBigInt(capGnPerBlock);
  return cap > 0n ? cap * positiveBigInt(safeBlocks) : 0n;
}

// Dynamic allowance budget in blocks. When the channel window is
// known (openedAt + currentBlock + maxDuration), the total Gn may
// use the whole window minus the close margin:
// budget = maxDuration - closeMarginBlocks. The projected-wait
// bound in preTurnCapDecision is the same inequality from the
// other side (allowanceBlocks - elapsed <= remaining - margin),
// so this never lets allowance outlive expiry-closeMargin.
// Fixed safe-blocks stopped the 2026-12-23 proof channel
// at 5 turns although 8 turns needed 2646 allowance blocks and
// fit duration3600-900=2700 with margin to spare. Unknown age
// fails closed to the fixed safe-blocks budget.
export function allowanceBudgetBlocks({
  safeBlocks = ALLOWANCE_SAFE_BLOCKS,
  openedAt, maxDuration, currentBlock, closeMarginBlocks = CLOSE_MARGIN_BLOCKS,
} = {}) {
  const maxDur = positiveBigInt(maxDuration);
  const opened = positiveBigInt(openedAt);
  const blk = positiveBigInt(currentBlock);
  if (maxDur > 0n && opened > 0n && blk > 0n) {
    const margin = positiveBigInt(closeMarginBlocks);
    const budget = maxDur > margin ? maxDur - margin : 0n;
    return { budgetBlocks: budget, budgetSource: 'window' };
  }
  return {
    budgetBlocks: positiveBigInt(safeBlocks) || ALLOWANCE_SAFE_BLOCKS,
    budgetSource: 'safe-blocks',
  };
}

export function effectiveTurnTarget({ requestedTurns, capGnPerBlock, avgGnPerTurn, safeBlocks = ALLOWANCE_SAFE_BLOCKS, budgetBlocks = null } = {}) {
  const requested = Math.max(1, Math.floor(Number(requestedTurns) || 1));
  const target = allowanceCapTargetGn(capGnPerBlock,
    budgetBlocks === null || budgetBlocks === undefined ? safeBlocks : budgetBlocks);
  const avg = positiveBigInt(avgGnPerTurn);
  if (target <= 0n || avg <= 0n) return requested;
  const fits = Number(target / avg);
  return Math.max(1, Math.min(requested, fits));
}

// Pre-turn brake, two bounds, whichever is stricter:
// 1. Allowance-budget bound: projected total Gn must fit
//    cap x budgetBlocks, where budgetBlocks is dynamic
//    (maxDuration - closeMargin) when window age is known and
//    the fixed safe-blocks fallback when it is not.
// 2. Window bound (adaptive turns): the later of the projected
//    allowance wait and the expected next-turn occupancy, plus the
//    close margin, must fit the channel window remaining
//    (maxDuration - age). Occupancy matters because a slow turn
//    consumes expiry window even when allowance is already
//    satisfied; allowance also accrues during that turn, hence max()
//    rather than adding both. This brakes an old/near-expiry channel
//    even though the total budget still looks roomy.
// Unknown cap never brakes here (allowanceDecision still
// fail-closes settlement arithmetic).
export function preTurnCapDecision({
  turnsOk = 0, totalGn = 0n, snapshotCap, currentCap,
  safeBlocks = ALLOWANCE_SAFE_BLOCKS,
  openedAt, authoredOpenedAt, maxDuration, currentBlock,
  currentBlockSource = null, expectedTurnBlocks = 0,
  closeMarginBlocks = CLOSE_MARGIN_BLOCKS,
} = {}) {
  const cap = effectiveAllowanceCap({ snapshotCap, currentCap });
  const { budgetBlocks, budgetSource } = allowanceBudgetBlocks({
    safeBlocks, openedAt, maxDuration, currentBlock, closeMarginBlocks,
  });
  const targetGn = allowanceCapTargetGn(cap, budgetBlocks);
  const total = positiveBigInt(totalGn);
  const turns = Math.max(0, Math.floor(Number(turnsOk) || 0));
  const margin = positiveBigInt(closeMarginBlocks);
  const occupancyBlocks = positiveBigInt(expectedTurnBlocks);
  const base = {
    capGnPerBlock: cap, targetGn, budgetBlocks, budgetSource,
    currentBlock: positiveBigInt(currentBlock),
    currentBlockSource: currentBlockSource || null,
    closeMarginBlocks: margin, occupancyBlocks,
    totalGn: total,
  };
  if (turns < 1 || cap <= 0n) {
    return { ...base, stop: false, stopReason: null, projectedGn: total, avgGnPerTurn: 0n };
  }
  const avgGnPerTurn = total / BigInt(turns);
  const projectedGn = total + avgGnPerTurn;
  const maxDur = positiveBigInt(maxDuration);
  const opened = positiveBigInt(openedAt);
  const authored = positiveBigInt(authoredOpenedAt) || opened;
  const blk = positiveBigInt(currentBlock);
  let window = {};
  if (maxDur > 0n && opened > 0n && blk > 0n) {
    const age = blk > opened ? blk - opened : 0n;
    const remaining = maxDur > age ? maxDur - age : 0n;
    const elapsed = blk > authored ? blk - authored : 0n;
    const allowanceBlocks = (projectedGn + cap - 1n) / cap;
    const waitBlocks = allowanceBlocks > elapsed ? allowanceBlocks - elapsed : 0n;
    const requiredBlocks = (waitBlocks > occupancyBlocks
      ? waitBlocks : occupancyBlocks) + margin;
    window = {
      allowanceBlocks, waitBlocks, remainingBlocks: remaining,
      expiryBlock: opened + maxDur, requiredBlocks,
    };
    if (requiredBlocks > remaining) {
      return {
        ...base, ...window, stop: true, stopReason: 'window',
        projectedGn, avgGnPerTurn,
      };
    }
  }
  if (projectedGn > targetGn) {
    return { ...base, ...window, stop: true, stopReason: budgetSource === 'window' ? 'window-budget' : 'safe-blocks', projectedGn, avgGnPerTurn };
  }
  return { ...base, ...window, stop: false, stopReason: null, projectedGn, avgGnPerTurn };
}

// Settlement allowance arithmetic, pure: allowance =
// min(snapshotCap, currentCap) x min(elapsed since authoredOpenedAt,
// maxDuration). Statuses: satisfied | waiting | impossible | expired |
// closed. Expired is distinct from impossible: the Gn arithmetic can
// fit cap x maxDuration, but the channel lifetime has already passed,
// so automated cooperative close must stop and escrow recovery becomes
// a manual fee-checked decision (batch slot2 resume, 2026-12-24).
export function allowanceDecision({ block, channel, totalGn, fallbackSnapshotCap } = {}) {
  const total = positiveBigInt(totalGn);
  if (!channel || channel.state !== 'Open') {
    return { status: 'closed', capGnPerBlock: 0n, allowanceGn: 0n, remainingBlocks: 0n };
  }
  // Later snapshots report snapshotCap=0 (observed 2026-12-22); the
  // binding cap is the one at open. Without the fallback the allowance
  // looks instantly satisfied and cooperative close hangs on the miner.
  const snap = positiveBigInt(channel.snapshotCap) > 0n
    ? channel.snapshotCap
    : (positiveBigInt(fallbackSnapshotCap) > 0n
      ? fallbackSnapshotCap
      // Resume after an unknown open: journal never stored the open
      // snapshotCap. Binding cap observed = cap_gflops/32
      // (167818 -> 5244, 2026-12-22); currentCap alone is the raw
      // cap_gflops scale and would fake instant satisfaction.
      : positiveBigInt(channel.currentCap) / 32n);
  const cap = effectiveAllowanceCap({
    snapshotCap: snap,
    currentCap: channel.currentCap,
  });
  const maxDuration = positiveBigInt(channel.maxDuration);
  const openedAt = positiveBigInt(channel.openedAt);
  const authoredOpenedAt = positiveBigInt(channel.authoredOpenedAt) || openedAt;
  const blk = positiveBigInt(block);
  const expiryBlock = openedAt > 0n && maxDuration > 0n ? openedAt + maxDuration : 0n;
  if (cap <= 0n || maxDuration <= 0n || total > cap * maxDuration) {
    return { status: 'impossible', capGnPerBlock: cap, allowanceGn: cap * maxDuration, remainingBlocks: 0n, expiryBlock };
  }
  if (expiryBlock > 0n && blk > expiryBlock) {
    return { status: 'expired', capGnPerBlock: cap, allowanceGn: cap * maxDuration, remainingBlocks: 0n, expiryBlock };
  }
  const elapsed = blk > authoredOpenedAt ? blk - authoredOpenedAt : 1n;
  const dur = elapsed < maxDuration ? elapsed : maxDuration;
  const allowanceGn = cap * dur;
  if (total <= allowanceGn) {
    return { status: 'satisfied', capGnPerBlock: cap, allowanceGn, remainingBlocks: 0n };
  }
  return {
    status: 'waiting', capGnPerBlock: cap, allowanceGn,
    remainingBlocks: (total - allowanceGn + cap - 1n) / cap,
  };
}

export function allowanceWaitTimeoutMs({
  maxDuration = null,
  blockMs = 2500,
  graceMs = 10 * 60 * 1000,
  minMs = 60 * 60 * 1000,
  // Direct opens run up to 14,400 blocks; 4h cut their wait short.
  maxMs = 11 * 60 * 60 * 1000,
} = {}) {
  const dur = positiveBigInt(maxDuration);
  if (dur <= 0n) return minMs;
  const scaled = Number(dur) * blockMs + graceMs;
  if (!Number.isFinite(scaled)) return maxMs;
  return Math.min(maxMs, Math.max(minMs, Math.ceil(scaled)));
}

// Cooperative-close failure classification (pure). Batch slot2
// 2026-12-24 proved the old message-only ban rule wrong: SDK 0.19
// close() scans finalized events from the allowance block and bounds
// its wait by remainingBlocks x expectedBlockTime (1s) + 60s, while
// real blocks are ~1.7-2s. It returned RECONCILIATION_UNKNOWN /
// "not finalized within the channel lifetime and finality grace"
// before actual expiry, after RPC header errors and a miner 409
// "channel close is in progress". That is ambiguous evidence, not a
// proven miner refusal, and must not record close-fail or ban.
//
// Categories:
// - in-progress: miner says a close is already running; poll chain
//   state, never resubmit delivery into the running close.
// - reconciliation-unknown: SDK/RPC/network could not prove the
//   outcome; poll, then resubmit only with a fresh scan block while
//   enough lifetime remains.
// - miner-refusal: explicit no-submitter/refusal evidence; only this
//   earns close-fail + ban.
// - unknown: everything else; fail closed on attribution (no ban).
function flattenCloseError(error, seen = new Set(), parts = []) {
  if (error === null || error === undefined) return parts;
  if (typeof error === 'string') { parts.push(error); return parts; }
  if (typeof error !== 'object') { parts.push(String(error)); return parts; }
  if (seen.has(error)) return parts;
  seen.add(error);
  for (const key of ['code', 'status', 'message', 'body']) {
    if (error[key] !== undefined && error[key] !== null) parts.push(String(error[key]));
  }
  if (Array.isArray(error.errors)) {
    for (const e of error.errors) flattenCloseError(e, seen, parts);
  }
  if (error.cause) flattenCloseError(error.cause, seen, parts);
  return parts;
}

export function closeFailureDecision(error) {
  const text = flattenCloseError(error).join(' | ');
  if (/channel close is in progress|close is in progress|close already in progress/i.test(text)) {
    return { category: 'in-progress', banMiner: false, resubmit: false, poll: true, text };
  }
  if (/miner has no cooperative submitter|no cooperative submitter|close (?:refused|rejected|not supported)|refused to (?:sign|settle|close)|will not sign/i.test(text)) {
    return { category: 'miner-refusal', banMiner: true, resubmit: false, poll: false, text };
  }
  if (/RECONCILIATION_UNKNOWN|reconciliation failed|not finalized within|deadline exceeded|websocket is not connected|1006|getFinalizedHead|getHeader|state already discarded|unknown block|unable to retrieve header|bad gateway|service unavailable|gateway timeout|fetch failed|network|aborted due to timeout|cooperative close timeout|CLOSE_DELIVERY_TIMEOUT|close delivery watchdog timeout|\b50[234]\b/i.test(text)) {
    return { category: 'reconciliation-unknown', banMiner: false, resubmit: true, poll: true, text };
  }
  return { category: 'unknown', banMiner: false, resubmit: true, poll: true, text };
}

export function shouldBanMinerForCloseFailure(error) {
  return closeFailureDecision(error).banMiner;
}


// Bounded close escalation decision (pure). Proof 2026-12-25:
// miner close in-progress + hung SDK legs were polled blindly to
// expiry. In-progress still means a close may be running, so it
// only earns a brief chain poll + one bounded resubmit inside
// the critical window (120 < remaining <= 600 blocks) while the
// shared escalation cap (watchdog + in-progress, max 2) remains.
// Above 600 it polls only until the critical window, then the
// caller bounded-resubmits instead of blindly polling to expiry.
// Near expiry (<=120), unknown remaining, or cap exhausted:
// poll through expiry+grace, never spam. Reconciliation-unknown
// (including watchdog timeout) keeps the existing delivery
// budget: brief poll, then resubmit while budget remains.
export function closeEscalationDecision({
  category = 'unknown',
  remainingBlocks = null,
  escalations = 0,
  maxEscalations = 2,
  closeAttempt = 1,
  deliveryBudget = 5,
} = {}) {
  const remaining = remainingBlocks === null || remainingBlocks === undefined
    ? null : BigInt(remainingBlocks);
  const used = Math.max(0, Math.floor(Number(escalations) || 0));
  const cap = Math.max(0, Math.floor(Number(maxEscalations) || 0));
  if (category === 'miner-refusal') {
    return { action: 'refuse', reason: 'explicit miner refusal' };
  }
  if (remaining !== null && remaining <= 120n) {
    return { action: 'poll-expiry', reason: 'near expiry: poll through expiry+grace, no resubmit' };
  }
  if (category === 'in-progress') {
    if (remaining !== null && remaining <= 600n && used < cap) {
      return {
        action: 'brief-poll-resubmit', countEscalation: true,
        reason: 'miner close in-progress inside critical window; brief poll then bounded resubmit',
      };
    }
    if (remaining !== null && remaining > 600n && used < cap) {
      return {
        action: 'poll-to-critical', countEscalation: true,
        targetRemainingBlocks: 600n,
        reason: 'miner close in-progress above critical window; poll to 600 blocks remaining, then bounded resubmit',
      };
    }
    return {
      action: 'poll-expiry',
      reason: used >= cap
        ? 'close escalation cap exhausted; poll through expiry+grace'
        : 'miner close in-progress with unknown remaining; poll through expiry+grace',
    };
  }
  if (Math.floor(Number(closeAttempt) || 1) >= Math.floor(Number(deliveryBudget) || 5)) {
    return { action: 'poll-expiry', reason: 'close delivery budget exhausted; poll through expiry+grace' };
  }
  return {
    action: 'brief-poll-resubmit', countEscalation: false,
    reason: 'reconciliation unknown; brief poll then bounded resubmit within delivery budget',
  };
}

// SDK close() scans every finalized block from fromBlock for the
// Settled event (api.at + system.events per block). Passing the old
// allowance-satisfied block makes retries rescan hundreds of blocks
// and die on RPC header errors. If a fresh finalized snapshot still
// proves the channel Open at block B, no settle event can exist at
// or before B, so scanning from B is safe and bounded.
// Close deliveries are resubmissions of the same deterministic
// checkpoint claim after a fresh Open snapshot poll, so a transient
// session/close 502 must not burn the whole budget while lifetime
// is plentiful. With the safe 900-block margin, allow 8 deliveries
// while >300 blocks remain; near expiry keep the old 5-delivery
// cap and poll through expiry+grace instead of spamming close.
export function closeDeliveryBudget(remainingBlocks) {
  const remaining = positiveBigInt(remainingBlocks);
  return remaining > 300n ? 8 : 5;
}

export function closeScanFromBlock({ allowanceBlock, freshBlock } = {}) {
  const allowance = positiveBigInt(allowanceBlock);
  const fresh = positiveBigInt(freshBlock);
  return fresh > allowance ? fresh : allowance;
}

// One-line retirement-window evidence for logs: every field that
// determines when a channel retires, with wall-clock time, so the
// window units are proven from data instead of guessed.
export function formatChannelWindow({ phase = 'snapshot', block, channel = {}, at = new Date().toISOString() } = {}) {
  const f = (v) => (v === null || v === undefined ? 'null' : String(v));
  return `[channel-window] phase=${phase} at=${at} block=${f(block)} ` +
    `openedAt=${f(channel.openedAt)} authoredOpenedAt=${f(channel.authoredOpenedAt)} ` +
    `maxDuration=${f(channel.maxDuration)} snapshotCap=${f(channel.snapshotCap)} ` +
    `currentCap=${f(channel.currentCap)} state=${f(channel.state)}`;
}
