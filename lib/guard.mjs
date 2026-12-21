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
export const DEFAULT_MAX_DURATION_SECONDS = 1800;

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
export function reconcileDecision({ txStatus = 'unknown', beforeIds = null, afterIds = null, chainChannel = null } = {}) {
  if (chainChannel?.channelId) {
    return { outcome: 'opened', channelId: String(chainChannel.channelId), via: 'chain-storage' };
  }
  if (Array.isArray(beforeIds) && Array.isArray(afterIds)) {
    const fresh = afterIds.map(String).filter((id) => !beforeIds.map(String).includes(id));
    if (fresh.length > 0) return { outcome: 'opened', channelId: fresh[0], via: 'reader' };
    if (txStatus === 'failed') return { outcome: 'not_opened', via: 'tx-failed' };
    return { outcome: 'unknown', via: 'reader-no-new-channel' };
  }
  if (txStatus === 'failed' && Array.isArray(afterIds)) {
    return { outcome: 'not_opened', via: 'tx-failed' };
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
