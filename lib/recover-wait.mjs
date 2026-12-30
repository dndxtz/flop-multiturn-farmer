// Recover submission wait proof (pure decision + poll loop).
//
// Incident (local PC): auto-recover timed out after 90s and
// released the nonce/open locks while its mortal-era timeout tx
// was still live in a congested mempool. A worker then signed an
// open with the SAME account nonce; the recover tx landed first,
// so the worker journal could never prove its tx dead or opened
// and trapped every slot in fail-closed EXIT_UNKNOWN forever.
//
// A submitted recover tx therefore holds its locks until chain
// evidence proves one of: the nonce was consumed on chain, or
// finality passed the mortal era with the nonce still unconsumed
// (tx provably dead). The 90s status wait is only the first leg;
// it never releases the locks by itself. The total budget stays
// below the supervisor auto-recover segment timeout (900s).

export const RECOVER_STATUS_WAIT_MS = 90_000;
// Hard ceiling for one recover process: the supervisor kills the
// auto-recover segment at 900s, and a killed process releases its
// locks by death, which is exactly the race this module prevents.
export const RECOVER_WAIT_CEILING_MS = 840_000;

// Substrate rounds mortal era periods UP to the next power of 2
// (min 4, max 65536). Using the unrounded CLI --era (e.g. 100
// instead of 128) would declare a still-live tx expired early.
export function mortalEraPeriod(eraPeriod) {
  const n = Math.floor(Number(eraPeriod));
  if (!Number.isFinite(n) || n <= 0) return 64;
  let p = 4;
  while (p < n && p < 65_536) p *= 2;
  return Math.min(65_536, p);
}

export function recoverWaitBudgetMs(eraPeriod) {
  const era = mortalEraPeriod(eraPeriod);
  const eraMs = era * 2_500 + 90_000;
  return Math.min(RECOVER_WAIT_CEILING_MS, Math.max(120_000, eraMs));
}

// Remaining proof-poll budget AFTER the initial status wait.
// elapsedSinceStartMs already includes statusWaitMs, so never
// subtract statusWaitMs from (ceilingMs - elapsedSinceStartMs).
export function remainingRecoverProofBudgetMs({
  eraPeriod, elapsedSinceStartMs = 0,
  statusWaitMs = RECOVER_STATUS_WAIT_MS,
  ceilingMs = RECOVER_WAIT_CEILING_MS,
} = {}) {
  const perTxRemaining = Math.max(0, recoverWaitBudgetMs(eraPeriod) - Math.max(0, Number(statusWaitMs) || 0));
  const processRemaining = Math.max(0, Number(ceilingMs) - Math.max(0, Number(elapsedSinceStartMs) || 0));
  return Math.min(perTxRemaining, processRemaining);
}

// Pre-sign budget guard: never sign another recover tx unless the
// process still has enough time left before ceilingMs to prove
// that tx landed or expired.
export function canStartAnotherRecoverTx({
  eraPeriod, elapsedSinceStartMs = 0,
  ceilingMs = RECOVER_WAIT_CEILING_MS,
} = {}) {
  const remaining = Number(ceilingMs) - Math.max(0, Number(elapsedSinceStartMs) || 0);
  return remaining >= recoverWaitBudgetMs(eraPeriod);
}

// Pure decision for one proof poll. Returns done=true only on
// proven nonce consumption, proven era expiry with the nonce
// unconsumed, or the safe budget ceiling. Anything else waits:
// releasing the locks early is the nonce race.
export function recoverWaitDecision({
  accountNonceNow = null, submittedNonce = null,
  finalizedBlock = null, eraBirth = null, eraPeriod = null,
  elapsedMs = 0, budgetMs = null,
} = {}) {
  const roundedEra = eraPeriod === null || eraPeriod === undefined ? null : mortalEraPeriod(eraPeriod);
  const budget = budgetMs ?? recoverWaitBudgetMs(eraPeriod);
  const nonceNow = accountNonceNow === null || accountNonceNow === undefined
    ? null : BigInt(accountNonceNow);
  const submitted = submittedNonce === null || submittedNonce === undefined
    ? null : BigInt(submittedNonce);
  if (nonceNow !== null && submitted !== null && nonceNow > submitted) {
    return { done: true, outcome: 'nonce_consumed', budgetMs: budget };
  }
  const fin = finalizedBlock === null || finalizedBlock === undefined
    ? null : BigInt(finalizedBlock);
  const birth = eraBirth === null || eraBirth === undefined ? null : BigInt(eraBirth);
  const era = roundedEra === null ? null : BigInt(roundedEra);
  if (fin !== null && birth !== null && era !== null &&
      nonceNow !== null && submitted !== null &&
      fin > birth + era && nonceNow <= submitted) {
    return { done: true, outcome: 'era_expired_dead', budgetMs: budget };
  }
  if (Number(elapsedMs) >= budget) {
    return { done: true, outcome: 'deadline', budgetMs: budget };
  }
  return { done: false, outcome: 'wait', budgetMs: budget };
}

function withPollTimeout(promise, ms) {
  if (!Number.isFinite(ms) || ms <= 0) return promise;
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`recover proof poll timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

// Poll chain proof until recoverWaitDecision is done. poll()
// returns {accountNonceNow, finalizedBlock}; a failed or hung
// poll is bounded by pollTimeoutMs and treated as another wait,
// never an early lock release. sleep/now are injectable for tests.
export async function waitForRecoverTxProof({
  poll, submittedNonce, eraBirth, eraPeriod,
  budgetMs = null, pollMs = 6_000, pollTimeoutMs = 15_000,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = Date.now, log = () => {},
}) {
  const budget = budgetMs ?? recoverWaitBudgetMs(eraPeriod);
  const started = now();
  for (;;) {
    let proof = null;
    try {
      const left = Math.max(1, budget - (now() - started));
      const cap = Math.min(pollTimeoutMs, Math.max(1_000, left));
      proof = await withPollTimeout(Promise.resolve().then(() => poll()), cap);
    } catch (e) {
      log(`recover proof poll failed: ${String(e?.message || e).slice(0, 120)}`);
    }
    const decision = recoverWaitDecision({
      accountNonceNow: proof?.accountNonceNow ?? null,
      submittedNonce,
      finalizedBlock: proof?.finalizedBlock ?? null,
      eraBirth, eraPeriod,
      elapsedMs: now() - started, budgetMs: budget,
    });
    if (decision.done) return { ...decision, proof };
    await sleep(Math.min(pollMs, Math.max(0, budget - (now() - started))));
  }
}
