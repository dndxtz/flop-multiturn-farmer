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
