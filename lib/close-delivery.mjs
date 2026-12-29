// Cooperative-close delivery discipline (2026-12-24 avocet audit).
//
// The old submitClose raced SDK close() against a 600s timeout and,
// on timeout, the retry loop could resubmit while the underlying
// SDK close promise was still running in the background: two close
// deliveries tumpang tindih into a miner whose operator queue had
// saturated (queue 16/free 0). SDK close() cannot be cancelled, so
// a timeout must never create a second delivery.
//
// createCloseDelivery starts the underlying close exactly once,
// then waits on it while polling chain state. If the channel
// leaves Open (miner submitted while our SDK leg hung on RPC
// reconciliation), that is the result; the pending SDK promise is
// abandoned, never duplicated. A rejection propagates once, and
// only then may the caller's bounded resubmit loop start a fresh
// delivery.
//
// Watchdog (2026-12-25 proof): one SDK leg hung 858s and later
// legs sat in miner close in-progress until expiry. The SDK leg
// cannot be cancelled, but after watchdogMs (default 180s) we
// poll chain first; still Open throws coded
// CLOSE_DELIVERY_TIMEOUT so the caller may bounded-escalate with
// a fresh delivery. Escalations are capped inside this delivery
// object (default max 2, shared with caller-noted in-progress
// escalations): after the cap a hung leg only polls chain/waits,
// it never throws another watchdog resubmit signal.
export function createCloseDelivery({
  closeFn,
  pollClosed = async () => false,
  isExpired = null,
  maxWaitMs = 0,
  // Opt-in early yield (force-settle fallback): once the watchdog
  // escalation cap is exhausted and the SDK leg is still hung, return
  // control to the caller instead of polling until expiry. Default null
  // keeps the original behaviour.
  shouldYieldWhenExhausted = null,
  pollMs = 60_000,
  watchdogMs = 180_000,
  maxWatchdogEscalations = 2,
  log = () => {},
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
} = {}) {
  if (typeof closeFn !== 'function') {
    throw new Error('createCloseDelivery requires closeFn');
  }
  let inFlight = null;
  let escalationsUsed = 0;
  // SDK legs cannot be cancelled: count the ones whose promise has not
  // settled so the force-settle fallback never races a live close.
  let legsPending = 0;
  const maxEscalations = Math.max(0, Math.floor(Number(maxWatchdogEscalations) || 0));
  const watchdog = Math.max(0, Math.floor(Number(watchdogMs) || 0));
  async function submitCloseOnce() {
    if (inFlight) {
      log('[close] single-flight: close delivery already in flight, waiting on it (no resubmit)');
      return inFlight;
    }
    const startedAt = now();
    let closeSettled = false;
    legsPending++;
    const closePromise = Promise.resolve()
      .then(() => closeFn())
      .then(
        (res) => { closeSettled = true; legsPending--; return { ok: true, res }; },
        (err) => { closeSettled = true; legsPending--; return { ok: false, err }; },
      );
    inFlight = (async () => {
      let watchdogCapLogged = false;
      try {
        for (;;) {
          const elapsedMs = Math.max(0, now() - startedAt);
          const waitMs = watchdog > 0 && escalationsUsed < maxEscalations
            ? Math.max(1, Math.min(pollMs, watchdog - elapsedMs))
            : pollMs;
          const raced = await Promise.race([
            closePromise,
            sleep(waitMs).then(() => null),
          ]);
          if (raced) {
            if (!raced.ok) throw raced.err;
            if (!raced.res) throw new Error('miner has no cooperative submitter');
            return raced.res;
          }
          // SDK leg still running: poll chain before any decision.
          let closed = false;
          try { closed = await pollClosed(); } catch { closed = false; }
          if (closed) {
            log('[close] channel left Open on-chain while SDK close still in flight; not resubmitting');
            return { txHash: '(settled-by-miner)' };
          }
          // Terminal expiry bound (audit H6): an expired channel
          // stays state Open on chain, so after the watchdog cap a
          // hung SDK leg otherwise polls forever and the worker
          // never writes close-unknown. Past expiry plus grace, or
          // past the caller's maximum wait, stop with a coded
          // terminal error instead of resubmitting.
          let expired = false;
          try { expired = isExpired ? await isExpired() : false; }
          catch { expired = false; }
          const waitedMs = Math.max(0, now() - startedAt);
          if (expired || (maxWaitMs > 0 && waitedMs >= maxWaitMs)) {
            const err = new Error(expired
              ? 'cooperative close delivery past expiry plus grace; channel still Open, terminal close-unknown'
              : `cooperative close delivery exceeded maximum wait ${maxWaitMs}ms; channel still Open, terminal close-unknown`);
            err.code = 'CLOSE_EXPIRED';
            log(`[close] ${err.message}`);
            throw err;
          }
          const elapsedAfterPollMs = Math.max(0, now() - startedAt);
          if (watchdog > 0 && elapsedAfterPollMs >= watchdog) {
            if (escalationsUsed < maxEscalations) {
              escalationsUsed++;
              const err = new Error(
                `close delivery watchdog timeout after ${Math.round(elapsedAfterPollMs / 1000)}s; ` +
                'channel still Open on-chain, SDK leg cannot be cancelled, bounded escalation allowed');
              err.code = 'CLOSE_DELIVERY_TIMEOUT';
              err.watchdogEscalations = escalationsUsed;
              err.maxWatchdogEscalations = maxEscalations;
              log(`[close] watchdog timeout ${Math.round(elapsedAfterPollMs / 1000)}s, channel still Open; escalation ${escalationsUsed}/${maxEscalations}`);
              throw err;
            }
            if (typeof shouldYieldWhenExhausted === 'function') {
              let yieldNow = false;
              try { yieldNow = await shouldYieldWhenExhausted(); } catch { yieldNow = false; }
              if (yieldNow) {
                const err = new Error(
                  `close delivery watchdog escalation cap ${maxEscalations} exhausted; channel still Open, yielding for force-settle fallback`);
                err.code = 'CLOSE_ESCALATION_EXHAUSTED';
                log(`[close] ${err.message}`);
                throw err;
              }
            }
            if (!watchdogCapLogged) {
              watchdogCapLogged = true;
              log(`[close] watchdog escalation cap ${maxEscalations} exhausted; polling chain only, no further watchdog resubmit`);
            }
          }
          log(`[close] single-flight close still in flight after ${Math.round(elapsedAfterPollMs / 1000)}s; polling chain, no resubmit`);
          if (closeSettled) {
            const done = await closePromise;
            if (!done.ok) throw done.err;
            if (!done.res) throw new Error('miner has no cooperative submitter');
            return done.res;
          }
        }
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  }
  Object.defineProperty(submitCloseOnce, 'watchdogEscalations', {
    enumerable: true,
    get: () => escalationsUsed,
  });
  submitCloseOnce.maxWatchdogEscalations = maxEscalations;
  Object.defineProperty(submitCloseOnce, 'legsPending', {
    enumerable: true,
    get: () => legsPending,
  });
  // True while any SDK close leg may still be running.
  submitCloseOnce.isInFlight = () => inFlight !== null || legsPending > 0;
  // Caller-noted escalations (miner 409 in-progress brief-poll
  // resubmits) share the same cap as watchdog timeouts, so the
  // two paths together cannot spam close deliveries.
  submitCloseOnce.noteEscalation = () => {
    if (escalationsUsed < maxEscalations) escalationsUsed++;
    return escalationsUsed;
  };
  return submitCloseOnce;
}

// Pre-delivery readiness: a miner that does not advertise the
// session auth challenge cannot process /session/close, so burning
// a bounded delivery on it only adds load (avocet 2026-12-24:
// 8 reconciliation-unknown deliveries while operator queue went
// 6/free10 -> 16/free0). Back off and re-check info/challenge
// instead, while lifetime is plentiful. Queue saturation alone
// does NOT block close: close is not a new session and must be
// attempted before expiry even on a busy miner. Near expiry or
// after bounded backoffs, submit anyway: an attempted close beats
// a certain expiry.
export function closeReadinessDecision({
  challengeOk = false,
  remainingBlocks = null,
  backoffAttempt = 0,
  maxBackoffs = 5,
  backoffMs = 60_000,
} = {}) {
  if (challengeOk) return { action: 'submit', delayMs: 0, reason: 'challenge advertised' };
  const remaining = remainingBlocks === null || remainingBlocks === undefined
    ? null : BigInt(remainingBlocks);
  if (remaining !== null && remaining <= 300n) {
    return { action: 'submit', delayMs: 0, reason: 'near expiry: submit despite missing challenge' };
  }
  if (backoffAttempt >= maxBackoffs) {
    return { action: 'submit', delayMs: 0, reason: 'backoff budget exhausted: submit anyway' };
  }
  return {
    action: 'backoff',
    delayMs: backoffMs,
    reason: 'miner does not advertise session challenge; backoff before burning a close delivery',
  };
}

// Pure poll decision for cooperative-close chain polling (audit
// H5). Polling toward the critical window must stop when the
// remaining lifetime reaches the target, not when a wall-clock
// budget computed from an assumed block rate runs out: at a real
// block rate faster than the estimate, a time-only budget polls
// straight through expiry plus grace and the bounded resubmit in
// the critical window never happens.
export function closePollDecision({
  block = null,
  expiryBlock = null,
  channelState = null,
  stopAtRemainingBlocks = null,
} = {}) {
  if (channelState && channelState !== 'Open') {
    return { action: 'closed', remainingBlocks: null };
  }
  if (block === null || block === undefined ||
      expiryBlock === null || expiryBlock === undefined) {
    return { action: 'continue', remainingBlocks: null };
  }
  const remainingBlocks = BigInt(expiryBlock) - BigInt(block);
  if (BigInt(block) > BigInt(expiryBlock) + 90n) {
    return { action: 'expired', remainingBlocks };
  }
  if (stopAtRemainingBlocks !== null &&
      stopAtRemainingBlocks !== undefined &&
      remainingBlocks <= BigInt(stopAtRemainingBlocks)) {
    return { action: 'critical', remainingBlocks };
  }
  return { action: 'continue', remainingBlocks };
}

// Empty cooperative-close reply guard (bugfix 6).
//
// SDK ChannelSession.closeCooperative treats a null/empty result
// from the miner submit callback as "no-chain mode" and falls
// through to unilateral forceSettle. A miner reply without a
// settled result must surface as an error here instead, so the
// caller can poll chain state / bounded-resubmit cooperative
// close. Explicit opt-in force-settle paths elsewhere are
// unaffected; only this implicit fallthrough is blocked.
export function requireSettledClose(result) {
  if (!result) {
    const err = new Error('miner close reply carried no settled result; refusing implicit forceSettle fallthrough');
    err.code = 'CLOSE_REPLY_EMPTY';
    throw err;
  }
  return result;
}
export function guardedCloseSubmit(submitFn) {
  return async (...args) => requireSettledClose(await submitFn(...args));
}

// Long-haul close watchdog: a 40-120 turn session uploads a much
// larger TOPLOC transcript on close than a short session, so the
// flat 180s watchdog can declare a healthy delivery hung while the
// miner is still processing the upload. Sessions with at least 40
// verified turns get 300s; shorter sessions keep 180s.
export function closeWatchdogMs(turnsOk) {
  const turns = Number(turnsOk);
  return Number.isFinite(turns) && turns >= 40 ? 300_000 : 180_000;
}

// Graduated delay between bounded close deliveries. While more
// than 300 blocks of lifetime remain, spread the deliveries with
// a 30s -> 60s -> 120s -> 240s -> 300s backoff instead of a flat
// 30s poll, so eight deliveries cover roughly 30-40 minutes and a
// miner that restarts briefly still gets a later delivery. Near
// expiry (300 blocks or fewer) keep the flat 30s poll so the
// remaining lifetime is spent on deliveries, not waiting. The
// delay is also capped so it cannot sleep past the 120-block
// no-resubmit boundary at the conservative 2.5s/block estimate
// used elsewhere; the caller additionally stops polling at that
// boundary by block count, which holds at any real block rate.
export function closeRetryBackoffMs({
  closeAttempt = 1,
  remainingBlocks = null,
  escalationAction = null,
} = {}) {
  if (escalationAction === 'poll-to-critical') return 30_000;
  if (remainingBlocks === null || remainingBlocks === undefined) {
    return 30_000;
  }
  const remaining = BigInt(remainingBlocks);
  if (remaining <= 300n) return 30_000;
  const sequence = [30_000, 60_000, 120_000, 240_000, 300_000];
  const attempt = Math.max(1, Math.floor(Number(closeAttempt) || 1));
  const backoff = sequence[Math.min(attempt - 1, sequence.length - 1)];
  const boundaryCapMs = Number(remaining - 120n) * 2500;
  return Math.max(30_000, Math.min(backoff, boundaryCapMs));
}
