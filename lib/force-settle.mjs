// Force-settle fallback (opt-in, FLOP_FORCE_SETTLE_FALLBACK=1).
//
// Cooperative close stays the primary path. Only after bounded
// cooperative delivery is exhausted while the channel is still Open
// on-chain may the agent post the latest signed receipt unilaterally
// (computeChannel.forceSettle). That opens a challenge window; the
// miner is paid by computeChannel.finalize(channelId) once
// block >= challengeEnd (done by recover.mjs / auto-recover).
//
// Fail-closed everywhere: any unproven precondition skips with a
// clear reason and the existing close-unknown / timeout path runs.
import { toRawBigInt } from './common.mjs';

export const FORCE_SETTLE_TIP_FLOP_DEFAULT = '0.07';

export function forceSettleFallbackEnabled(env = process.env) {
  const v = String(env.FLOP_FORCE_SETTLE_FALLBACK ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

// Normalise a polkadot channel (toJSON camelCase key, or SDK snapshot
// string) to 'open' | 'pendingack' | 'settling' | 'closed' | null.
export function channelStateName(channel) {
  const s = channel?.state;
  if (typeof s === 'string') return s.replace(/[_\s]/g, '').toLowerCase();
  if (s && typeof s === 'object') {
    const k = Object.keys(s)[0];
    return k ? k.replace(/[_\s]/g, '').toLowerCase() : null;
  }
  return null;
}

export function settlingChallengeEnd(channel) {
  const s = channel?.state;
  const inner = s && typeof s === 'object' ? (s.settling ?? s.Settling) : null;
  const end = inner?.challengeEnd ?? inner?.challenge_end;
  if (end === undefined || end === null) return null;
  try { return BigInt(String(end).replace(/,/g, '')); } catch { return null; }
}

// Pure decision for posting force_settle.
export function forceSettleDecision({
  enabled = false, stateName = null, evidencePresent = null, closeInFlight = false,
  hasClaim = false, escrowRaw = 0n, feeRaw = 0n, paymentInfoOk = true,
} = {}) {
  if (!enabled) return { action: 'skip', reason: 'FLOP_FORCE_SETTLE_FALLBACK is off' };
  if (!hasClaim) return { action: 'skip', reason: 'no signed receipt/claim available' };
  if (stateName !== 'open') {
    return { action: 'skip', reason: `channel state is ${stateName ?? 'unknown'}, not Open` };
  }
  if (closeInFlight) {
    return { action: 'skip', reason: 'cooperative close still in flight; not racing it' };
  }
  if (evidencePresent !== true) {
    return {
      action: 'skip',
      reason: evidencePresent === false
        ? 'no TOPLOC evidence on-chain (RequiredToplocEvidenceMissing); miner must submit it'
        : 'TOPLOC evidence could not be verified; fail closed',
    };
  }
  if (paymentInfoOk === false) {
    return { action: 'skip', reason: 'paymentInfo failed; force_settle fee unknown, fail closed' };
  }
  const fee = toRawBigInt(feeRaw);
  const escrow = toRawBigInt(escrowRaw);
  if (fee < 0n) return { action: 'skip', reason: 'fee/tip invalid; fail closed' };
  if (fee > 0n && fee >= escrow) return { action: 'skip', reason: 'anti-loss guard: force_settle fee >= escrow' };
  return { action: 'force-settle', reason: 'channel Open, TOPLOC evidence present, no close in flight' };
}

// Pure decision for finalizing a Settling channel (recover.mjs).
export function finalizeDecision({
  stateName = null, block = null, challengeEnd = null,
  escrowRaw = 0n, feeRaw = 0n, paymentInfoOk = true, force = false,
} = {}) {
  if (stateName === 'closed') return { action: 'skip', reason: 'channel already Closed' };
  if (stateName !== 'settling') return { action: 'skip', reason: `channel state is ${stateName ?? 'unknown'}, not Settling` };
  if (block === null || block === undefined || challengeEnd === null || challengeEnd === undefined) {
    return { action: 'skip', failClosed: true, reason: 'block or challengeEnd unproven; refusing to finalize blind' };
  }
  const b = BigInt(block);
  const end = BigInt(challengeEnd);
  if (b < end) return { action: 'wait', reason: `challenge window open: ${end - b} blocks until challengeEnd ${end}` };
  if (paymentInfoOk === false) {
    return { action: 'skip', failClosed: true, reason: 'paymentInfo failed; finalize fee unknown, fail closed' };
  }
  const fee = toRawBigInt(feeRaw);
  if (!force && fee > 0n && fee >= toRawBigInt(escrowRaw)) {
    return { action: 'skip', reason: 'anti-loss guard: finalize fee >= escrow' };
  }
  return { action: 'finalize', reason: 'challenge window elapsed' };
}

export function isToplocMissingError(err) {
  return /RequiredToplocEvidenceMissing/i.test(String(err?.message || err));
}

// Read-only state needed before force_settle.
export async function readForceSettleState(api, channelId) {
  const [chRaw, evRaw] = await Promise.all([
    api.query.computeChannel.channels(channelId),
    api.query.computeChannel.channelToplocEvidence(channelId),
  ]);
  const channel = chRaw?.toJSON?.() ?? null;
  const ev = evRaw?.toJSON?.() ?? null;
  const turns = ev && typeof ev === 'object' ? Number(ev.turnsCommitted ?? 0) : 0;
  return {
    channel,
    stateName: channelStateName(channel),
    evidencePresent: ev !== null && (typeof ev !== 'object' || turns > 0 || ev.commitmentRef != null),
    escrowRaw: channel?.escrow !== undefined ? toRawBigInt(channel.escrow) : 0n,
  };
}

// Orchestrator. Submits exactly one extrinsic (forceSettle) and only
// when forceSettleDecision allows. Never throws for a skip.
export async function attemptForceSettle({
  api, chain, channelId, claim, address, closeInFlight = false,
  env = process.env, log = () => {},
}) {
  const enabled = forceSettleFallbackEnabled(env);
  if (!enabled) return { posted: false, reason: 'disabled' };
  let state;
  try { state = await readForceSettleState(api, channelId); }
  catch (e) {
    const reason = `chain read failed (${String(e?.message || e).slice(0, 80)}); fail closed`;
    log(`[force-settle] skip: ${reason}`);
    return { posted: false, reason };
  }
  let feeRaw = 0n;
  let paymentInfoOk = true;
  try {
    const info = await api.tx.computeChannel.finalize(channelId).paymentInfo(address);
    // forceSettle carries a receipt payload, so it costs more than
    // the finalize proxy: budget 2x, plus tip.
    const tipRaw = BigInt(Math.round(Number(env.FLOP_RECOVER_TIP_FLOP || FORCE_SETTLE_TIP_FLOP_DEFAULT) * 1e6)) * 10n ** 12n;
    feeRaw = toRawBigInt(info.partialFee.toString()) * 2n + tipRaw;
  } catch { paymentInfoOk = false; }
  const decision = forceSettleDecision({
    enabled, stateName: state.stateName, evidencePresent: state.evidencePresent,
    closeInFlight, hasClaim: !!claim, escrowRaw: state.escrowRaw, feeRaw, paymentInfoOk,
  });
  if (decision.action !== 'force-settle') {
    log(`[force-settle] skip: ${decision.reason}`);
    return { posted: false, reason: decision.reason };
  }
  log('[force-settle] posting latest signed receipt (cooperative close exhausted, channel still Open)...');
  try {
    const res = await chain.forceSettle(claim);
    log(`[force-settle] posted tx ${res.txHash} challengeEnd=${res.challengeEnd}; finalize via recover.mjs after that block`);
    return { posted: true, txHash: res.txHash, challengeEnd: res.challengeEnd };
  } catch (e) {
    const reason = isToplocMissingError(e)
      ? 'RequiredToplocEvidenceMissing: miner has not submitted TOPLOC evidence'
      : String(e?.message || e).slice(0, 160);
    log(`[force-settle] failed: ${reason}`);
    return { posted: false, reason, error: e };
  }
}

// Early trigger: cooperative close escalation switched to
// 'poll through expiry+grace' while the channel is still far from
// expiry (more than the 120-block no-resubmit zone). Only then is
// force-settle worth trying before expiry; near expiry the existing
// terminal paths and timeout apply.
export const EARLY_FORCE_SETTLE_MIN_REMAINING_BLOCKS = 120n;

export function earlyForceSettleTrigger({
  enabled = false, escalationAction = null, remainingBlocks = null,
  minRemainingBlocks = EARLY_FORCE_SETTLE_MIN_REMAINING_BLOCKS,
} = {}) {
  if (!enabled) return false;
  if (escalationAction !== 'poll-expiry') return false;
  if (remainingBlocks === null || remainingBlocks === undefined) return false;
  return BigInt(remainingBlocks) > BigInt(minRemainingBlocks);
}

// Hung-delivery yield: the SDK close leg never returned and the
// watchdog escalation cap is exhausted. Yield only when enabled and
// still far from expiry.
export function forceSettleYieldDecision({
  enabled = false, remainingBlocks = null,
  minRemainingBlocks = EARLY_FORCE_SETTLE_MIN_REMAINING_BLOCKS,
} = {}) {
  if (!enabled) return false;
  if (remainingBlocks === null || remainingBlocks === undefined) return false;
  return BigInt(remainingBlocks) > BigInt(minRemainingBlocks);
}
