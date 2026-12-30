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
import { parseFlopToRaw, strictFiniteNumber, toRawBigInt } from './common.mjs';
import { nonceLockPath, withNonceLock } from './nonce-lock.mjs';
import { mortalEraPeriod, recoverWaitBudgetMs, waitForRecoverTxProof } from './recover-wait.mjs';

export const FORCE_SETTLE_TIP_FLOP_DEFAULT = '0.07';

export function forceSettleFallbackEnabled(env = process.env) {
  const v = String(env.FLOP_FORCE_SETTLE_FALLBACK ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

// Tip for the force-settle extrinsic. The SDK chain.forceSettle
// path signs with tip 0 (watchTransaction passes no tip), which
// can strand the tx in a dense mempool; submit directly with the
// recover tip instead. Negative/invalid tips are rejected exactly
// like recover.mjs parseTipRaw.
export function forceSettleTipRaw(env = process.env) {
  const raw = env.FLOP_RECOVER_TIP_FLOP || FORCE_SETTLE_TIP_FLOP_DEFAULT;
  let tipRaw;
  try { tipRaw = parseFlopToRaw(String(raw).trim()); }
  catch { throw new Error(`invalid FLOP_RECOVER_TIP_FLOP ${JSON.stringify(raw)}: expected a non-negative FLOP amount`); }
  if (tipRaw < 0n) {
    throw new Error(`invalid FLOP_RECOVER_TIP_FLOP ${JSON.stringify(raw)}: expected a non-negative FLOP amount`);
  }
  return tipRaw;
}

export function forceSettleEraPeriod(env = process.env) {
  const era = Number(env.FLOP_RECOVER_ERA_PERIOD || 128);
  if (!Number.isSafeInteger(era) || era <= 0 || era > 65_536) {
    throw new Error(`invalid FLOP_RECOVER_ERA_PERIOD ${JSON.stringify(env.FLOP_RECOVER_ERA_PERIOD)}: expected an integer in 1..65536`);
  }
  return era;
}

// Mixed hung-leg exhaustion (audit 6161082): attempt 1 hangs
// (legsPending >= 1), later attempts hit miner 409 in-progress or
// CLOSE_EXPIRED. Escalation is truly exhausted only when the
// watchdog cap is used up AND a leg is still pending; then the
// in-flight guard must not skip force-settle forever.
export function hungLegExhaustedDecision({
  legsPending = 0, escalationsUsed = 0, maxEscalations = 0, terminal = false,
} = {}) {
  if (Number(legsPending) <= 0 || Number(maxEscalations) <= 0) return false;
  if (terminal) return Number(escalationsUsed) >= 1;
  return Number(escalationsUsed) >= Number(maxEscalations);
}

// Extrinsic args mirroring SDK settlementArgs (chain.js 0.19.0).
// checkpoint claims built outside a live session may lack
// verifiedTurns; default to [] instead of crashing on .map.
export function forceSettleArgs(claim) {
  const toRef = (d) => ({ commitment: d.commitment, provider_id: d.providerId, retention: d.retention });
  const toTurn = (t) => ({
    leaf_version: t.leafVersion, turn_index: t.turnIndex,
    h_in: t.hIn, h_out: t.hOut, g_n: t.gN,
    decode_policy_hash: t.decodePolicyHash ?? new Uint8Array(32),
    h_ids: t.hIds, toploc_commitment_hash: t.toplocCommitmentHash,
    miner_recv_ms: t.minerRecvMs, miner_done_ms: t.minerDoneMs,
    latency_ms: t.latencyMs, enclave_sig: t.enclaveSig,
    merkle_path: t.merklePath,
  });
  return [
    claim.channelId, claim.finalRoot, claim.aggregateGn,
    claim.claimedMeasuredRoot, claim.agentReceiptSig,
    claim.transcriptRef == null ? null : toRef(claim.transcriptRef),
    (claim.verifiedTurns || []).map(toTurn),
  ];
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
    evidencePresent: Boolean(ev) && (typeof ev !== 'object' || turns > 0 || ev.commitmentRef != null),
    escrowRaw: channel?.escrow !== undefined ? toRawBigInt(channel.escrow) : 0n,
  };
}

// Orchestrator. Submits exactly one extrinsic (forceSettle) and only
// when forceSettleDecision allows. Never throws for a skip.
export async function attemptForceSettle({
  api, chain, channelId, claim, address, pair = null, closeInFlight = false,
  env = process.env, log = () => {}, submitTx = null, nonceLockOpts = null,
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
    const tip = forceSettleTipRaw(env);
    const finInfo = await api.tx.computeChannel.finalize(channelId).paymentInfo(address);
    const finFee = toRawBigInt(finInfo.partialFee.toString());
    if (claim && typeof api.tx?.computeChannel?.forceSettle === 'function') {
      // Price the real multi-turn forceSettle call plus the mandatory
      // subsequent finalize call and tips: finalize()*2 severely
      // underprices large verifiedTurns payloads.
      const fsTx = api.tx.computeChannel.forceSettle(...forceSettleArgs(claim));
      if (typeof fsTx?.paymentInfo === 'function') {
        const fsInfo = await fsTx.paymentInfo(address);
        feeRaw = toRawBigInt(fsInfo.partialFee.toString()) + finFee + tip * 2n;
      } else {
        feeRaw = finFee * 2n + tip;
      }
    } else {
      feeRaw = finFee * 2n + tip;
    }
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
    // Serialize the account nonce against other slots' opens and
    // auto-recover submits (supervisor open_lock is in-process).
    const res = await withNonceLock(
      async () => {
        // Re-check channel state inside the nonce lock so waiting
        // behind an open/recover cannot submit forceSettle against
        // a channel that already closed or expired while queued.
        if (pair && !submitTx && typeof api.query?.computeChannel?.channels === 'function') {
          const fresh = await readForceSettleState(api, channelId);
          if (fresh.stateName !== 'open') {
            throw new Error(`forceSettle skipped inside lock: channel state is now ${fresh.stateName ?? 'unknown'}, not Open`);
          }
          const openedAt = strictFiniteNumber(fresh.channel?.openedAt);
          const maxDur = strictFiniteNumber(fresh.channel?.sla?.maxDuration);
          if (Number.isFinite(openedAt) && Number.isFinite(maxDur) && typeof api.rpc?.chain?.getHeader === 'function') {
            try {
              const blk = (await api.rpc.chain.getHeader()).number.toNumber();
              if (blk > openedAt + maxDur) {
                throw new Error(`forceSettle skipped inside lock: channel already expired (block ${blk} > ${openedAt + maxDur})`);
              }
            } catch (e) {
              if (/forceSettle skipped inside lock/.test(String(e?.message || e))) throw e;
            }
          }
        }
        return submitForceSettle({ api, chain, claim, pair, channelId, env, submitTx });
      },
      nonceLockOpts || { lockPath: nonceLockPath(env) },
    );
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


// Submit forceSettle. With a signer pair, bypass SDK
// chain.forceSettle (tip 0, immortal era) and sign directly with
// the recover tip + mortal era. The api here is HttpProvider-backed
// (httpsApi in spend_multiturn.mjs): @polkadot/api signAndSend with
// a subscription callback throws "Subscriptions are not supported
// with the HttpProvider", so sign offline, submit the raw extrinsic
// via author.submitExtrinsic, then poll channel state until it is
// Settling and read challengeEnd from chain. Hold the nonce lock
// until either Settling is proven, the account nonce advances on
// finalized chain, or finality passes eraBirth + era so a still-live
// mempool tx never races a subsequent open.
export async function submitForceSettle({
  api, chain, claim, pair, channelId, env = process.env, submitTx = null,
  pollMs = 3_000, timeoutMs = null,
}) {
  if (submitTx) return submitTx(claim);
  if (!pair) return chain.forceSettle(claim);
  const tipRaw = forceSettleTipRaw(env);
  const era = mortalEraPeriod(forceSettleEraPeriod(env));
  const waitBudgetMs = timeoutMs ?? recoverWaitBudgetMs(era);
  let eraBirth = null;
  if (typeof api.rpc?.chain?.getHeader === 'function') {
    try { eraBirth = (await api.rpc.chain.getHeader()).number.toNumber(); } catch { eraBirth = null; }
  }
  const tx = api.tx.computeChannel.forceSettle(...forceSettleArgs(claim));
  const nonceObj = await api.rpc.system.accountNextIndex(pair.address);
  const submittedNonce = typeof nonceObj?.toNumber === 'function' ? nonceObj.toNumber() : Number(nonceObj);
  await tx.signAsync(pair, { nonce: nonceObj, tip: tipRaw, era });
  const submitted = await api.rpc.author.submitExtrinsic(tx.toHex());
  const txHash = submitted?.toHex?.() ?? String(submitted);
  const started = Date.now();
  const deadline = started + waitBudgetMs;
  const canCheckFinalizedNonce = () =>
    eraBirth !== null && Number.isFinite(submittedNonce) &&
    typeof api.rpc?.chain?.getFinalizedHead === 'function' &&
    typeof api.rpc?.chain?.getHeader === 'function' &&
    typeof api.query?.system?.account === 'function';
  const readFinalizedNonce = async () => {
    const finHash = await api.rpc.chain.getFinalizedHead();
    const finHeader = await api.rpc.chain.getHeader(finHash);
    const apiAt = typeof api.at === 'function' ? await api.at(finHash) : api;
    const acct = await apiAt.query.system.account(pair.address);
    const acctNonce = typeof acct?.nonce?.toNumber === 'function'
      ? acct.nonce.toNumber() : Number(acct?.nonce ?? NaN);
    return {
      accountNonceNow: Number.isFinite(acctNonce) ? acctNonce : null,
      finalizedBlock: finHeader.number.toNumber(),
    };
  };
  const holdLockUntilNonceSettledOrExpired = async () => {
    if (!canCheckFinalizedNonce()) return;
    const remaining = Math.max(0, (started + recoverWaitBudgetMs(era)) - Date.now());
    if (remaining <= 0) return;
    await waitForRecoverTxProof({
      poll: readFinalizedNonce,
      submittedNonce, eraBirth, eraPeriod: era,
      budgetMs: remaining, pollMs: Math.max(pollMs, 10),
    });
  };
  let timer = null;
  try {
    for (;;) {
      let chRaw;
      try {
        chRaw = await api.query.computeChannel.channels(channelId ?? claim?.channelId);
      } catch (e) {
        if (Date.now() >= deadline) {
          await holdLockUntilNonceSettledOrExpired();
          throw new Error(`forceSettle submit timed out after ${Math.round(waitBudgetMs / 1000)}s; outcome unknown, verify on-chain before retrying (last poll error: ${String(e?.message || e).slice(0, 120)})`);
        }
        await new Promise((r) => { timer = setTimeout(r, pollMs); });
        continue;
      }
      const channel = chRaw?.toJSON?.() ?? null;
      const stateName = channelStateName(channel);
      if (stateName === 'settling') {
        const challengeEnd = settlingChallengeEnd(channel);
        if (challengeEnd === null) {
          throw new Error('forceSettle channel Settling but challengeEnd unproven; verify on-chain before retrying');
        }
        return { txHash, challengeEnd };
      }
      if (stateName === 'closed') {
        // Miner close or timeout landed while forceSettle may still
        // sit in the pool: hold nonce lock until our tx's nonce is
        // finalized or its mortal era expires.
        await holdLockUntilNonceSettledOrExpired();
        throw new Error('forceSettle channel Closed without Settling; verify on-chain before retrying');
      }
      // Fast-detect finalized on-chain dispatch failure (e.g.
      // RequiredToplocEvidenceMissing / ChannelExpired): nonce
      // advanced on finalized chain yet channel is still Open.
      if (canCheckFinalizedNonce()) {
        try {
          const st = await readFinalizedNonce();
          if (st.accountNonceNow !== null && st.accountNonceNow > submittedNonce) {
            throw new Error(`forceSettle tx ${txHash} consumed nonce ${submittedNonce} on finalized chain without transitioning channel to Settling (dispatched/reverted on-chain)`);
          }
          if (st.finalizedBlock > eraBirth + era && st.accountNonceNow !== null && st.accountNonceNow <= submittedNonce) {
            throw new Error(`forceSettle tx ${txHash} expired unincluded past mortal era ${eraBirth}+${era}`);
          }
        } catch (e) {
          if (/forceSettle tx /.test(String(e?.message || e))) throw e;
        }
      }
      if (Date.now() >= deadline) {
        await holdLockUntilNonceSettledOrExpired();
        throw new Error(`forceSettle submit timed out after ${Math.round(waitBudgetMs / 1000)}s; outcome unknown, verify on-chain before retrying`);
      }
      await new Promise((r) => { timer = setTimeout(r, pollMs); });
    }
  } finally {
    if (timer !== null) clearTimeout(timer);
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
