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
// abandoned, never duplicated. Elapsed time only logs, it never
// resubmits. A rejection propagates once, and only then may the
// caller's bounded resubmit loop start a fresh delivery.
export function createCloseDelivery({
  closeFn,
  pollClosed = async () => false,
  pollMs = 60_000,
  log = () => {},
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
} = {}) {
  if (typeof closeFn !== 'function') {
    throw new Error('createCloseDelivery requires closeFn');
  }
  let inFlight = null;
  return async function submitCloseOnce() {
    if (inFlight) {
      log('[close] single-flight: close delivery already in flight, waiting on it (no resubmit)');
      return inFlight;
    }
    const startedAt = now();
    let closeSettled = false;
    const closePromise = Promise.resolve()
      .then(() => closeFn())
      .then(
        (res) => { closeSettled = true; return { ok: true, res }; },
        (err) => { closeSettled = true; return { ok: false, err }; },
      );
    inFlight = (async () => {
      try {
        for (;;) {
          const raced = await Promise.race([
            closePromise,
            sleep(pollMs).then(() => null),
          ]);
          if (raced) {
            if (!raced.ok) throw raced.err;
            if (!raced.res) throw new Error('miner has no cooperative submitter');
            return raced.res;
          }
          // SDK leg still running: poll chain, never resubmit.
          let closed = false;
          try { closed = await pollClosed(); } catch { closed = false; }
          if (closed) {
            log('[close] channel left Open on-chain while SDK close still in flight; not resubmitting');
            return { txHash: '(settled-by-miner)' };
          }
          log(`[close] single-flight close still in flight after ${Math.round((now() - startedAt) / 1000)}s; polling chain, no resubmit`);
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
  };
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
