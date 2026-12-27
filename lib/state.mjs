// Checkpoint / resume state shapes and matching rules.
// Claim state format is backward compatible with the pre-hardening file:
//   { address, nonce, attempts, updatedAt, receipt?,
//     receiptCreatedAt?, balanceBeforeRaw?, nonJson502Count?,
//     lastNonJson502At?, lastClaimOutcome? }
// receipt (async claim polling token) is persisted so a restarted claim
// resumes polling instead of POSTing a second claim. Receipt age,
// balance-at-creation, and consecutive non-JSON 502 evidence drive
// the narrow stale-receipt escape hatch. File stays 0600.
import { atomicWriteJson, readJsonSafe, removeFileSafe } from './common.mjs';

export function loadClaimState(statePath) {
  const s = readJsonSafe(statePath);
  if (!s || typeof s !== 'object' || !s.address || !s.nonce) return null;
  return {
    address: String(s.address),
    nonce: String(s.nonce),
    attempts: Number.isFinite(Number(s.attempts)) ? Number(s.attempts) : 0,
    updatedAt: s.updatedAt || null,
    receipt: typeof s.receipt === 'string' && /^0x[0-9a-f]{32}$/.test(s.receipt)
      ? s.receipt : null,
    receiptCreatedAt: typeof s.receiptCreatedAt === 'string'
      ? s.receiptCreatedAt : null,
    balanceBeforeRaw: typeof s.balanceBeforeRaw === 'string' &&
      /^\d+$/.test(s.balanceBeforeRaw) ? s.balanceBeforeRaw : null,
    nonJson502Count: Number.isSafeInteger(s.nonJson502Count) &&
      s.nonJson502Count >= 0 ? s.nonJson502Count : 0,
    lastNonJson502At: typeof s.lastNonJson502At === 'string'
      ? s.lastNonJson502At : null,
    lastClaimOutcome: typeof s.lastClaimOutcome === 'string'
      ? s.lastClaimOutcome.slice(0, 80) : null,
    finalized: s.finalized === true,
    amount: Number.isFinite(Number(s.amount)) && s.amount !== null &&
      s.amount !== undefined ? Number(s.amount) : null,
    settledSpend: Number.isFinite(Number(s.settledSpend)) &&
      s.settledSpend !== null && s.settledSpend !== undefined
      ? Number(s.settledSpend) : null,
  };
}

// Decide which nonce a claim run uses. An explicit --nonce always wins;
// otherwise a saved nonce for the same address is reused so a restarted
// claim keeps the server's same-nonce retry semantics.
export function resolveClaimNonce({ explicitNonce = null, saved = null, address, now = Date.now() }) {
  if (explicitNonce) return { nonce: String(explicitNonce), attempts: 0, reused: false };
  if (saved && saved.address === address && saved.nonce && !saved.finalized) {
    return { nonce: saved.nonce, attempts: saved.attempts || 0, reused: true };
  }
  return { nonce: String(now), attempts: 0, reused: false };
}

export function saveClaimState(statePath, {
  address, nonce, attempts, receipt = null, finalized = false,
  receiptCreatedAt = null, balanceBeforeRaw = null,
  nonJson502Count = 0, lastNonJson502At = null,
  lastClaimOutcome = null, amount = null, settledSpend = null,
}) {
  atomicWriteJson(statePath, {
    address,
    nonce: String(nonce),
    attempts,
    ...(receipt ? { receipt } : {}),
    ...(receipt && receiptCreatedAt ? { receiptCreatedAt } : {}),
    ...(receipt && balanceBeforeRaw !== null &&
      balanceBeforeRaw !== undefined
      ? { balanceBeforeRaw: String(balanceBeforeRaw) } : {}),
    ...(receipt && nonJson502Count > 0 ? { nonJson502Count } : {}),
    ...(receipt && lastNonJson502At ? { lastNonJson502At } : {}),
    ...(lastClaimOutcome ? { lastClaimOutcome } : {}),
    ...(finalized ? { finalized: true } : {}),
    // Finalized metadata the supervisor reconciles after a restart;
    // dropping it here forced amount=0 / a fresh settled baseline.
    ...(finalized && Number.isFinite(Number(amount)) &&
      amount !== null && amount !== undefined
      ? { amount: Number(amount) } : {}),
    ...(finalized && Number.isFinite(Number(settledSpend)) &&
      settledSpend !== null && settledSpend !== undefined
      ? { settledSpend: Number(settledSpend) } : {}),
    updatedAt: new Date().toISOString(),
  });
}

export function clearClaimState(statePath) {
  removeFileSafe(statePath);
}

// --- Farm checkpoint ---

export function farmParamsKey(params) {
  return {
    channels: params.channels,
    escrow: params.escrow,
    turns: params.turns,
    maxTokens: params.maxTokens,
    maxFee: params.maxFee,
    claimEvery: params.claimEvery,
    claimTries: params.claimTries,
  };
}

export function loadFarmState(statePath) {
  const s = readJsonSafe(statePath);
  if (!s || typeof s !== 'object' || !s.address || !s.params) return null;
  return s;
}

// A checkpoint is resumable only for the same address and parameters, when
// the previous run did not complete and the target is not yet reached.
export function farmStateResumable(state, { address, params }) {
  if (!state) return false;
  if (state.address !== address) return false;
  if (state.status === 'completed') return false;
  const a = farmParamsKey(state.params);
  const b = farmParamsKey(params);
  if (JSON.stringify(a) !== JSON.stringify(b)) return false;
  return Number(state.channelsDone || 0) < params.channels;
}

export function saveFarmState(statePath, state) {
  atomicWriteJson(statePath, {
    version: 1,
    address: state.address,
    params: farmParamsKey(state.params),
    channelsDone: state.channelsDone || 0,
    claimsDone: state.claimsDone || 0,
    status: state.status || 'running',
    // pendingOpen: an open submission whose outcome could not be proven
    // ({ txHash, miner, at }). Persisted so the next run reconciles it
    // before opening any new channel instead of repeating the loss.
    ...(state.pendingOpen ? { pendingOpen: state.pendingOpen } : {}),
    ...(state.stopReason ? { stopReason: String(state.stopReason) } : {}),
    startedAt: state.startedAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
}

// What a resumed run may do first. A saved pendingOpen must be reconciled
// (tx status + chain/reader channel evidence) before any new channel;
// only a proven not-opened outcome clears it.
export function farmResumeGate(state) {
  if (state?.pendingOpen?.txHash) {
    return { action: 'reconcile_first', pendingOpen: state.pendingOpen };
  }
  return { action: 'run' };
}
