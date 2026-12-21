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
export const EXIT_UNKNOWN = 75;

export function journalDecision({ journal, txStatus = 'unknown', channelId = null, channelState = null, accountNonceNow = null, finalizedBlock = null } = {}) {
  const id = channelId || journal?.channelId || null;
  if (id && channelState === 'open') return { outcome: 'resume', channelId: id };
  if (txStatus === 'failed') return { outcome: 'dead', reason: 'tx dispatch failed on chain' };
  const nonce = journal?.accountNonce !== undefined && journal?.accountNonce !== null
    ? BigInt(journal.accountNonce) : null;
  const eraBirth = journal?.eraBirth !== undefined && journal?.eraBirth !== null ? BigInt(journal.eraBirth) : null;
  const eraPeriod = journal?.eraPeriod !== undefined && journal?.eraPeriod !== null ? BigInt(journal.eraPeriod) : null;
  if (nonce !== null && accountNonceNow !== null && accountNonceNow !== undefined &&
      eraBirth !== null && eraPeriod !== null &&
      finalizedBlock !== null && finalizedBlock !== undefined) {
    const nonceNow = BigInt(accountNonceNow);
    const fin = BigInt(finalizedBlock);
    if (nonceNow === nonce && fin > eraBirth + eraPeriod) {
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
// totalGn, finalRoot, claimedMeasuredRoot}. A matching, well-formed
// checkpoint means resume must go straight to allowance/cooperative
// close for that channel — never session-open again (retirement 409
// after turns verified is exactly the 2026-12-21 failure). Anything
// malformed or for another channel falls back to the turns path.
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
  };
}
