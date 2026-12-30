// Write-ahead open journal decision logic (pure). The journal file
// (~/.flop/open-journal.json, 0600) is written BEFORE broadcast with the
// SessionKey seed, txHash, accountNonce and mortal era from the SDK's
// journaled prepare() path. Invariant: no second value-moving transaction
// while the previous outcome is unproven.
//
// Outcomes:
//   resume   channel proven open on chain -> continue turns from journal seed
//   dead     tx provably cannot land (dispatch failed, or account nonce
//            unconsumed AND finality past eraBirth+eraPeriod) -> safe retry
//   unknown  anything else -> stop total (EXIT_UNKNOWN), never retry
import { normalizeTurnRecords } from './resume-turns.mjs';

export const EXIT_UNKNOWN = 75;

// Terminal journal states: outcome already decided for automated
// resume, never resume/reconcile again. close-unknown / expired-open
// are written only after expiry + grace with the channel still Open:
// escrow evidence stays in the journal for manual fee-checked
// recover, but a supervisor must not loop futile close/session
// resumes against an expired channel (batch slots 2-3, 2026-12-24). Also terminal: a journal whose state was clobbered back to
// 'confirmed' but still carries retired-cap0 evidence for the same channel
// with no checkpoint (observed 2026-12-22 w1: a fresh open attempt died in
// prepare() before writing its journal, the open-catch reconciled the stale
// retired journal, found the old channel still Open on chain, and rewrote
// state='confirmed', trapping the slot in a resume loop).
export const TERMINAL_JOURNAL_STATES = ['dead', 'settled', 'retired-cap0', 'retired-session', 'closed-unverified', 'close-unknown', 'expired-open'];
export function isTerminalJournal(journal) {
  if (!journal) return false;
  if (TERMINAL_JOURNAL_STATES.includes(journal.state)) return true;
  const retiredId = journal.retired?.channelId;
  return Boolean(retiredId && journal.channelId &&
    String(retiredId).toLowerCase() === String(journal.channelId).toLowerCase() &&
    !journal.checkpoint);
}

// Restore the precise terminal label from retired evidence. A
// retired-session journal (positive snapshotCap, 409 x3) must not be
// relabelled retired-cap0 merely because it carries retired evidence;
// only snapshotCap exactly 0 proves the cap0 pattern.
export function terminalJournalRestoreState(journal) {
  const retired = journal?.retired;
  if (!retired?.channelId || !journal?.channelId ||
      String(retired.channelId).toLowerCase() !== String(journal.channelId).toLowerCase() ||
      journal.checkpoint) return null;
  // Never overwrite a different terminal outcome (for example a
  // mint-proven settled journal) with a retired label.
  if (TERMINAL_JOURNAL_STATES.includes(journal.state) &&
      !['retired-cap0', 'retired-session'].includes(journal.state)) return null;
  const cap = retired.snapshotCap ?? journal.snapshotCap;
  if (cap === null || cap === undefined || cap === '' ||
      !Number.isFinite(Number(cap)) || Number(cap) < 0) return null;
  return Number(cap) === 0 ? 'retired-cap0' : 'retired-session';
}

export function journalDecision({ journal, txStatus = 'unknown', channelId = null, channelState = null, accountNonceNow = null, finalizedBlock = null, ackDeadline = null, txBlock = null, txFinalized = false } = {}) {
  if (isTerminalJournal(journal)) return { outcome: 'terminal', reason: 'journal already terminal (dead/settled/retired-cap0)' };
  const id = channelId || journal?.channelId || null;
  // Close finished but mint delta unverified, and chain now proves the
  // channel Closed: there is nothing left to resume. Returning
  // 'unknown' here trapped the supervisor slot in a 60s resume loop
  // forever (audit 2026-12-24). 'closed-unverified' is terminal for
  // the slot; mint evidence is reconciled manually from the journal.
  if (channelState === 'closed' && id &&
      ['close-unverified', 'confirmed', 'prepared'].includes(journal?.state) &&
      (!journal?.channelId ||
       String(journal.channelId).toLowerCase() === String(id).toLowerCase())) {
    // A proven Closed channel has nothing left to resume, whatever
    // non-terminal label the journal still carries. The process can
    // die after the on-chain close but before writing settled or
    // close-unverified; returning 'unknown' for a confirmed or
    // prepared journal then trapped the slot in an EXIT_UNKNOWN
    // loop forever (audit M1). 'closed-unverified' is terminal for
    // the slot; mint evidence is reconciled manually. Without a
    // proven channel id, or with a mismatched one, stay unknown.
    return { outcome: 'closed-unverified', channelId: id, reason: 'channel closed on chain, voucher mint delta unverified' };
  }
  if (id && (channelState === 'open' || channelState === 'pendingAck')) {
    // Carry the ack deadline through: the resume caller must persist
    // it to the journal, or continueChannel polls PendingAck with
    // ackDeadline=unknown straight past the deadline (w1/w0
    // replacement, 2026-12-24). Evidence (tx scan) wins; the
    // journal's own recorded deadline is the fallback.
    return { outcome: 'resume', channelId: id,
      ackDeadline: ackDeadline || journal?.ackDeadline || null };
  }
  if (txStatus === 'nonce_replaced_finalized' && !id) {
    // A different signed tx from this account consumed the journal
    // nonce in a finalized block without opening a channel (the
    // auto-recover/worker nonce race): the journaled open can
    // never land, so it is provably dead. Unfinalized evidence
    // can reorg away and stays unknown; a known channel id is
    // never declared dead here.
    const provenFinal = txFinalized === true ||
      (txBlock !== null && txBlock !== undefined &&
       finalizedBlock !== null && finalizedBlock !== undefined &&
       BigInt(finalizedBlock) >= BigInt(txBlock));
    return provenFinal
      ? { outcome: 'dead', reason: 'nonce consumed by different finalized tx' }
      : { outcome: 'unknown', reason: 'nonce replacement not finalized; reorg could revive the open' };
  }
  if (txStatus === 'failed') {
    // A dispatch failure in an unfinalized block can be reorged away;
    // only a finalized failure block proves the tx is dead. Anything
    // else stays unknown so no second escrow can open (bugfix 4).
    const provenFinal = txFinalized === true ||
      (txBlock !== null && txBlock !== undefined &&
       finalizedBlock !== null && finalizedBlock !== undefined &&
       BigInt(finalizedBlock) >= BigInt(txBlock));
    return provenFinal
      ? { outcome: 'dead', reason: 'tx dispatch failed in finalized block' }
      : { outcome: 'unknown', reason: 'tx dispatch failed in unfinalized block; reorg could revive it' };
  }
  const nonce = journal?.accountNonce !== undefined && journal?.accountNonce !== null
    ? BigInt(journal.accountNonce) : null;
  const eraBirth = journal?.eraBirth !== undefined && journal?.eraBirth !== null ? BigInt(journal.eraBirth) : null;
  const eraPeriod = journal?.eraPeriod !== undefined && journal?.eraPeriod !== null ? BigInt(journal.eraPeriod) : null;
  if (nonce !== null && accountNonceNow !== null && accountNonceNow !== undefined &&
      eraBirth !== null && eraPeriod !== null &&
      finalizedBlock !== null && finalizedBlock !== undefined) {
    const nonceNow = BigInt(accountNonceNow);
    const fin = BigInt(finalizedBlock);
    if (nonceNow <= nonce && fin > eraBirth + eraPeriod) {
      return { outcome: 'dead', reason: 'nonce unconsumed and finality past mortal era' };
    }
    if (nonceNow > nonce && !id) {
      return { outcome: 'unknown', reason: 'nonce consumed but channel not found' };
    }
  }
  return { outcome: 'unknown', reason: 'outcome not proven' };
}

// Checkpoint resume decision (pure). After verified turns the journal
// carries checkpoint {stage:'allowance_close', channelId, turnsOk,
// totalGn, finalRoot, claimedMeasuredRoot, turnRecords?}. A matching,
// well-formed checkpoint proves the verified prefix. With valid
// turnRecords resume may continue turns from the prefix (see
// lib/resume-turns.mjs; no session-open, the miner host is already
// bound); without them, or on any resume-turn failure, it falls back
// to allowance/cooperative close of the prefix. Anything malformed
// or for another channel falls back to the turns path.
const HEX32 = /^0x[0-9a-f]{64}$/i;
export function resumeCheckpointDecision(journal, channelId) {
  const cp = journal?.checkpoint;
  const id = channelId || journal?.channelId || null;
  if (!cp || cp.stage !== 'allowance_close' || !id ||
      String(cp.channelId || '').toLowerCase() !== String(id).toLowerCase() ||
      !HEX32.test(String(cp.finalRoot || '')) ||
      !HEX32.test(String(cp.claimedMeasuredRoot || ''))) {
    return { mode: 'turns' };
  }
  const turnsOk = Math.floor(Number(cp.turnsOk) || 0);
  let totalGn = 0n;
  try { totalGn = BigInt(String(cp.totalGn ?? '0')); } catch { totalGn = 0n; }
  if (turnsOk < 1 || totalGn <= 0n) return { mode: 'turns' };
  return {
    mode: 'allowance_close', turnsOk, totalGn,
    finalRoot: String(cp.finalRoot).toLowerCase(),
    claimedMeasuredRoot: String(cp.claimedMeasuredRoot).toLowerCase(),
    turnRecords: normalizeTurnRecords(cp.turnRecords, turnsOk, totalGn),
    turnsDone: Boolean(cp.turnsDone),
  };
}

// Retired cap0 decision (pure). Observed 2026-12-22: channel opened
// escrow 0.69, snapshotCap=0 in the open snapshot, session-open
// immediately 409 "channel retirement requires reconciliation", zero
// turns, no checkpoint, lockedComputeConsumed=0 on chain. Observed
// again 2026-12-25 with escrow 1.0: delayed open evidence meant the
// miner released its capacity reservation before session-open, then
// every resume got 409 "channel capacity reservation released; open
// another channel" with snapshotCap=0 and zero turns. Resuming loops
// the same 409 and blocks the worker slot; the channel can never
// earn a voucher. Retire ONLY on the full proven pattern:
// snapshotCap exactly 0 AND session-open 409 retirement/reservation
// release AND zero verified turns AND no checkpoint. cap0 alone is
// not enough (later snapshots report cap0 on healthy channels), and
// 409 after verified turns is the checkpoint allowance/close path,
// never retirement.
export function retiredCap0Decision({ snapshotCap, journalSnapshotCap = null, sessionOpenError, turnsOk = 0, hasCheckpoint = false, channelId = null, escrow = null, openedAt = null, maxDuration = null } = {}) {
  const cap0 = snapshotCap !== null && snapshotCap !== undefined && String(snapshotCap).split('.')[0] === '0';
  const retirement409 = /409/.test(String(sessionOpenError || '')) &&
    /(channel retirement|capacity reservation released)/i.test(String(sessionOpenError || ''));
  // A positive cap recorded at open proves this is not the cap0-at-open
  // pattern; later snapshots can report 0 on a live channel (observed
  // 2026-12-23 escrow 4.90: open cap 9656, resume snapshot 0 + 409).
  const journalCapPositive = journalSnapshotCap !== null && journalSnapshotCap !== undefined &&
    Number(String(journalSnapshotCap).split('.')[0]) > 0;
  const retire = cap0 && !journalCapPositive && retirement409 && Number(turnsOk || 0) === 0 && !hasCheckpoint;
  const opened = Number(openedAt); const dur = Number(maxDuration);
  return {
    retire,
    state: retire ? 'retired-cap0' : null,
    channelId, escrow,
    expiryBlock: Number.isFinite(opened) && Number.isFinite(dur) && opened > 0 && dur > 0 ? opened + dur : null,
    reason: retire ? 'snapshotCap=0 + session-open 409 retirement/reservation-released + 0 turns' : null,
  };
}

// Retired-session decision (pure). Observed 2026-12-23: process killed
// during session-open / turn-1 (service restart), snapshotCap positive,
// 0 verified turns, no checkpoint; every resume session-open then 409
// "channel retirement requires reconciliation". One 409 can be a miner
// still reconciling, so retire only after 3 separate resume attempts
// hit the same 409. Escrow stays locked on chain until expiry/recover;
// retiring only frees the worker slot and keeps the evidence.
export function retiredSessionDecision({ sessionOpenError, turnsOk = 0, hasCheckpoint = false, priorAttempts = 0, channelId = null, escrow = null, openedAt = null, maxDuration = null } = {}) {
  const retirement409 = /409/.test(String(sessionOpenError || '')) &&
    /channel retirement/i.test(String(sessionOpenError || ''));
  const attempts = retirement409 ? Math.max(0, Math.floor(Number(priorAttempts) || 0)) + 1 : Math.max(0, Math.floor(Number(priorAttempts) || 0));
  const retire = retirement409 && attempts >= 3 && Number(turnsOk || 0) === 0 && !hasCheckpoint;
  const opened = Number(openedAt); const dur = Number(maxDuration);
  return {
    retire, attempts,
    state: retire ? 'retired-session' : null,
    channelId, escrow,
    expiryBlock: Number.isFinite(opened) && Number.isFinite(dur) && opened > 0 && dur > 0 ? opened + dur : null,
    reason: retire ? `session-open 409 retirement x${attempts} + 0 turns + no checkpoint` : null,
  };
}
