#!/usr/bin/env node
// recover.mjs — Refund stuck FLOP escrow from expired compute channels (computeChannel.timeout).
// Usage:
//   node recover.mjs --status [--agent <SS58>]   # read-only check, 0 transactions
//   node recover.mjs [--keystore ~/.flop/keystore.json]
//   FLOP_PASSPHRASE_STDIN=1 node recover.mjs < passphrase-file  # headless (stdin)
//   Legacy FLOP_KPASS env is still accepted for manual use; farm never sets it.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady } from '@polkadot/util-crypto';
import {
  debugLog, expandHome, formatFlop, getConfig, getFlagValue, getPassphrase,
  parseFlopToRaw, recoverDecision, strictFiniteNumber, toRawBigInt,
  splitList,
} from './lib/common.mjs';
import { connectVerifiedRpc, rpcUrlsForScheme } from './lib/rpc.mjs';
import { recoverTipRaw, resolveAdaptiveTip } from './lib/auto-tip.mjs';
import { channelStateName, finalizeDecision, settlingChallengeEnd } from './lib/force-settle.mjs';
import { acquireNonceLock } from './lib/nonce-lock.mjs';
import {
  RECOVER_STATUS_WAIT_MS, RECOVER_WAIT_CEILING_MS,
  canStartAnotherRecoverTx, mortalEraPeriod, recoverWaitBudgetMs,
  remainingRecoverProofBudgetMs, waitForRecoverTxProof,
} from './lib/recover-wait.mjs';

const argv = process.argv.slice(2);
const config = getConfig();
const RPCS = splitList(getFlagValue(argv, '--rpc') || config.rpcs.join(','));
const READERS = splitList(getFlagValue(argv, '--reader') || (config.readers || [config.reader]).join(',')).map((u) => u.replace(/\/$/, ''));
// Validate fee inputs before any network or signing work: a
// non-numeric tip used to reach BigInt(Math.round(NaN * 1e18)) and
// throw mid-run, and a negative tip silently inverted the
// anti-loss guard (fee + tip below the real cost).
function parseTipRaw() {
  const flag = getFlagValue(argv, '--tip');
  if (argv.includes('--tip') && flag === null) {
    console.error('Invalid --tip: missing value (expected a non-negative FLOP amount).');
    process.exit(1);
  }
  const raw = flag ?? (process.env.FLOP_RECOVER_TIP_FLOP || '0.07');
  try {
    const tipRaw = parseFlopToRaw(String(raw).trim());
    if (tipRaw < 0n) throw new Error('negative tip');
    return tipRaw;
  } catch {
    console.error(`Invalid --tip ${JSON.stringify(raw)}: expected a non-negative FLOP amount.`);
    process.exit(1);
  }
}
const TIP_RAW = parseTipRaw();
function parseTipMaxFlop() {
  const flag = getFlagValue(argv, '--tip-max');
  if (argv.includes('--tip-max') && flag === null) {
    console.error('Invalid --tip-max: missing value (expected a FLOP amount in 0..5).');
    process.exit(1);
  }
  const raw = flag ?? process.env.FLOP_RECOVER_TIP_MAX_FLOP;
  if (raw === undefined || raw === null || String(raw).trim() === '') return 0;
  const val = Number(String(raw).trim());
  if (!Number.isFinite(val) || val < 0 || val > 5) {
    console.error(`Invalid --tip-max ${JSON.stringify(raw)}: expected a number in 0..5.`);
    process.exit(1);
  }
  return val;
}
const TIP_MAX_FLOP = parseTipMaxFlop();
const ERA_PERIOD = (() => {
  const flag = getFlagValue(argv, '--era');
  if (argv.includes('--era') && flag === null) {
    console.error('Invalid --era: missing value (expected a positive integer).');
    process.exit(1);
  }
  const era = Number(flag ?? (process.env.FLOP_RECOVER_ERA_PERIOD || 128));
  if (!Number.isSafeInteger(era) || era <= 0 || era > 65_536) {
    console.error(`Invalid --era ${JSON.stringify(flag ?? process.env.FLOP_RECOVER_ERA_PERIOD)}: expected an integer in 1..65536.`);
    process.exit(1);
  }
  return era;
})();
const KEYSTORE = expandHome(getFlagValue(argv, '--keystore') || path.join(os.homedir(), '.flop', 'keystore.json'));
const STATUS_ONLY = argv.includes('--status');
const FORCE = argv.includes('--force');
// Exact channels a sweep must never touch (active slot journals
// passed by the supervisor). Repeatable; validated before any
// network or signing work so a malformed exclusion fails closed
// instead of silently recovering a live channel.
const EXCLUDE_CHANNELS = (() => {
  const ids = new Set();
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '--exclude-channel') continue;
    const value = argv[i + 1];
    if (!value || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
      console.error('Invalid --exclude-channel: expected a 0x-prefixed 32-byte channel id.');
      process.exit(1);
    }
    ids.add(value.toLowerCase());
  }
  return ids;
})();
// Optional explicit channel ids (e.g. PendingAck channels omitted by
// the reader API, supplied from local journals/metrics by supervisor).
const EXTRA_CHANNELS = (() => {
  const ids = [];
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '--channel') continue;
    const value = argv[i + 1];
    if (!value || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
      console.error('Invalid --channel: expected a 0x-prefixed 32-byte channel id.');
      process.exit(1);
    }
    const low = value.toLowerCase();
    if (!seen.has(low)) { seen.add(low); ids.push(low); }
  }
  return ids;
})();
const AGENT = getFlagValue(argv, '--agent');
if (argv.includes('-h') || argv.includes('--help')) {
  console.log('Usage: node recover.mjs [--status] [--agent SS58] [--keystore PATH] [--rpc WSS_URL] [--reader URL] [--tip FLOP] [--era BLOCKS] [--channel 0x<channelId>] [--exclude-channel 0x<channelId>] [--force]');
  process.exit(0);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ACTIVE_READER_STATUSES = new Set(['open', 'pending_ack', 'pendingack', 'settling']);

async function openChannels(agent) {
  for (let i = 1; i <= 5; i++) {
    try {
      const reader = READERS[(i - 1) % READERS.length];
      const r = await fetch(`${reader}/api/compute-channels?agent=${agent}`, { headers: { 'user-agent': 'flop-recover-standalone/1.0' }, signal: AbortSignal.timeout(20_000) });
      const j = await r.json();
      if (!Array.isArray(j.data)) throw new Error('unexpected reader response');
      return j.data.filter((c) => ACTIVE_READER_STATUSES.has(String(c?.status || '').toLowerCase()));
    } catch (e) {
      console.log(`   reader ${i}/5 failed (${String(e.message).slice(0, 60)})...`);
      await sleep(5000);
    }
  }
  if (EXTRA_CHANNELS.length > 0) {
    console.log('   reader unreachable; continuing with explicit --channel ids only');
    return [];
  }
  throw new Error('reader unreachable');
}

const PROCESS_STARTED_AT = Date.now();
const EFFECTIVE_ERA_PERIOD = mortalEraPeriod(ERA_PERIOD);

async function main() {
  let agent = AGENT;
  if (!agent && fs.existsSync(KEYSTORE)) {
    agent = JSON.parse(fs.readFileSync(KEYSTORE, 'utf8')).address;
  }
  if (!agent) {
    console.error('Pass --agent <SS58> or ensure ~/.flop/keystore.json exists.');
    process.exit(1);
  }

  console.log(`agent : ${agent}`);
  console.log(`mode  : ${STATUS_ONLY ? 'CHECK ONLY (0 tx)' : 'TIMEOUT + REFUND'}`);

  const readerChans = await openChannels(agent);
  const seenChans = new Set(readerChans.map((c) => String(c.channelId || '').toLowerCase()));
  const chans = [...readerChans];
  for (const id of EXTRA_CHANNELS) {
    if (!seenChans.has(id)) {
      seenChans.add(id);
      chans.push({ channelId: id, source: 'explicit' });
    }
  }
  console.log(`open channels: ${chans.length} (reader ${readerChans.length}, explicit ${chans.length - readerChans.length})`);
  if (!chans.length) { console.log('No stuck escrow channels. Done.'); return; }

  let pair = null;
  if (!STATUS_ONLY) {
    const pass = await getPassphrase(`Keystore password (${KEYSTORE}): `);
    await cryptoWaitReady();
    const kr = new Keyring({ type: 'ed25519' });
    pair = kr.addFromJson(JSON.parse(fs.readFileSync(KEYSTORE, 'utf8')));
    pair.decodePkcs8(pass);
  }

  // signAndSend(..., callback) requires a WebSocket provider; filter
  // to wss:// so failover never lands on HTTPS and throws mid-sweep.
  const wssRpcs = rpcUrlsForScheme(RPCS, 'wss');
  const { api, url: rpcUrl } = await connectVerifiedRpc(wssRpcs.length ? wssRpcs : RPCS, {
    timeoutMs: 25_000,
    log: (line) => console.log(`   ${line}`),
  });
  console.log(`rpc   : ${rpcUrl}`);
  let sweepTipRaw = TIP_RAW;
  if (!STATUS_ONLY && TIP_MAX_FLOP > 0) {
    const tipDecision = await resolveAdaptiveTip({
      api,
      baseTipFlop: Number(TIP_RAW) / 1e18,
      maxTipFlop: TIP_MAX_FLOP,
      targetCall: { section: 'computeChannel', method: 'timeout' },
      log: (line) => console.log(`   ${line}`),
    });
    sweepTipRaw = parseFlopToRaw(String(tipDecision.tipFlop));
  }
  const tipForChannel = (feeRaw, escrowRaw) => {
    const tipRaw = recoverTipRaw({
      adaptiveTipRaw: sweepTipRaw, baseTipRaw: TIP_RAW, feeRaw, escrowRaw, force: FORCE,
    });
    if (tipRaw !== sweepTipRaw) {
      console.log(`  [auto-tip] using base tip ${formatFlop(tipRaw)} FLOP: fee + adaptive tip ${formatFlop(sweepTipRaw)} would reach escrow`);
    }
    return tipRaw;
  };
  // Serialize account nonce against slot opens / force-settle.
  const releaseNonceLock = STATUS_ONLY ? null : await acquireNonceLock();
  try {
    let blockNow = (await api.query.system.number()).toNumber();
    console.log(`block now    : ${blockNow}`);
    let refunded = 0, skipped = 0, failed = 0, failClosed = 0;
    let nextNonce = null;
    let budgetExhausted = false;

    // Submit one recover tx and hold the nonce lock (and, via
    // this process staying alive, the supervisor open_lock) until
    // the tx is proven landed or provably dead. Never sign another
    // tx if remaining process budget cannot cover proof waiting.
    const submitRecoverTx = async (tx, successLabel, tipRaw) => {
      if (!canStartAnotherRecoverTx({
        eraPeriod: EFFECTIVE_ERA_PERIOD,
        elapsedSinceStartMs: Date.now() - PROCESS_STARTED_AT,
        ceilingMs: RECOVER_WAIT_CEILING_MS,
      })) {
        budgetExhausted = true;
        console.log(`  skip: remaining process budget below ${Math.round(recoverWaitBudgetMs(EFFECTIVE_ERA_PERIOD) / 1000)}s needed to prove tx; deferring remaining channels to next sweep`);
        return 'deferred';
      }
      if (nextNonce === null) nextNonce = (await api.rpc.system.accountNextIndex(pair.address)).toNumber();
      const nonce = nextNonce;
      const eraBirth = (await api.rpc.chain.getHeader()).number.toNumber();
      let done; let settled = false; let unsub = null; let outcome = null;
      const finished = new Promise((r) => { done = r; });
      const finish = (value) => {
        if (!settled) {
          settled = true; outcome = value;
          try { unsub?.(); } catch (e) { debugLog('recover', e); }
          done();
        }
      };
      unsub = await tx.signAndSend(pair, { nonce, tip: tipRaw, era: EFFECTIVE_ERA_PERIOD }, ({ status, dispatchError, txHash }) => {
        if (settled) return;
        if (dispatchError) {
          const msg = dispatchError.isModule
            ? (() => { const m = api.registry.findMetaError(dispatchError.asModule); return `${m.section}.${m.method}`; })()
            : dispatchError.toString();
          console.log(`  REJECTED ${msg}`);
          finish('rejected');
        } else if (status.isFinalized) {
          console.log(`  ${successLabel} tx ${txHash.toHex()}`);
          finish('landed');
        } else if (status.isInvalid || status.isDropped || status.isUsurped || status.isFinalityTimeout) {
          console.log(`  POOL_DROPPED (${status.type}) tx ${txHash.toHex()}`);
          finish('dropped');
        }
      });
      if (settled) { try { unsub?.(); } catch (e) { debugLog('recover', e); } }
      const submittedTxHash = tx.hash?.toHex?.() || null;
      // Advance only once submission succeeded: incrementing
      // before signAndSend left a nonce gap that blocked every
      // later refund in the run when submission threw.
      nextNonce = nonce + 1;
      await Promise.race([finished, sleep(RECOVER_STATUS_WAIT_MS)]);
      if (settled) {
        if (outcome === 'dropped') nextNonce = null;
        return outcome;
      }
      console.log(`  no finalized status within 90s (tx ${submittedTxHash}, nonce ${nonce}, eraBirth ${eraBirth}, era ${EFFECTIVE_ERA_PERIOD}); holding nonce/open locks until proven landed or dead`);
      const budgetMs = remainingRecoverProofBudgetMs({
        eraPeriod: EFFECTIVE_ERA_PERIOD,
        elapsedSinceStartMs: Date.now() - PROCESS_STARTED_AT,
        statusWaitMs: RECOVER_STATUS_WAIT_MS,
        ceilingMs: RECOVER_WAIT_CEILING_MS,
      });
      const proof = await waitForRecoverTxProof({
        submittedNonce: nonce, eraBirth, eraPeriod: EFFECTIVE_ERA_PERIOD, budgetMs,
        poll: async () => {
          if (settled && outcome === 'landed') {
            return { accountNonceNow: nonce + 1, finalizedBlock: eraBirth };
          }
          const finHash = await api.rpc.chain.getFinalizedHead();
          const finHeader = await api.rpc.chain.getHeader(finHash);
          // Read account nonce AT the finalized block so a reorg or
          // lagging best-head load-balancer node cannot lie.
          const apiAt = typeof api.at === 'function' ? await api.at(finHash) : api;
          const acct = await apiAt.query.system.account(pair.address);
          return {
            accountNonceNow: acct.nonce.toNumber(),
            finalizedBlock: finHeader.number.toNumber(),
          };
        },
        log: (line) => console.log(`  ${line}`),
      });
      const callbackOutcome = outcome;
      settled = true;
      try { unsub?.(); } catch (e) { debugLog('recover', e); }
      if (callbackOutcome === 'landed') return 'landed';
      if (proof.outcome === 'nonce_consumed') {
        console.log(`  nonce ${nonce} proven consumed on finalized chain (tx ${submittedTxHash}); verify refund on-chain before retrying`);
      } else if (proof.outcome === 'era_expired_dead') {
        console.log(`  tx ${submittedTxHash} provably dead: finality past era ${eraBirth}+${EFFECTIVE_ERA_PERIOD} with nonce ${nonce} unconsumed; locks released`);
        nextNonce = null; // nonce reusable; refetch for the next channel
      } else {
        console.log(`  TIMEOUT: tx ${submittedTxHash} outcome unproven at the safe wait ceiling; stopping sweep so no second tx collides on nonce`);
        budgetExhausted = true;
      }
      return proof.outcome;
    };

    for (const c of chans) {
      if (budgetExhausted) { skipped++; continue; }
      if (EXCLUDE_CHANNELS.has(String(c.channelId).toLowerCase())) {
        console.log(`\n${c.channelId.slice(0, 16)}…  excluded (active slot channel), never recovered by a sweep`);
        skipped++;
        continue;
      }
      try { blockNow = (await api.query.system.number()).toNumber(); } catch (e) { debugLog('recover', e); }
      const ch = (await api.query.computeChannel.channels(c.channelId)).toJSON();
      if (!ch) { skipped++; continue; }
      // For explicit --channel hints, verify channel belongs to this agent.
      const chAgent = ch.agent || ch.agentAccount || null;
      if (chAgent && String(chAgent) !== String(agent)) {
        skipped++;
        continue;
      }
      const stateName = channelStateName(ch);
      const escrowRaw = toRawBigInt(ch.escrow);
      // Force-settled channel: pay the miner via finalize once the
      // challenge window has elapsed. Never touches Open channels.
      if (stateName === 'settling') {
        const challengeEnd = settlingChallengeEnd(ch);
        console.log(`\n${c.channelId.slice(0, 16)}…  SETTLING escrow ${formatFlop(escrowRaw)} FLOP | challengeEnd ${challengeEnd}`);
        const ftx = api.tx.computeChannel.finalize(c.channelId);
        let fFee = 0n;
        let fTipRaw = TIP_RAW;
        let fInfoOk = true;
        try {
          const fBaseFee = toRawBigInt((await ftx.paymentInfo(agent)).partialFee.toString());
          fTipRaw = tipForChannel(fBaseFee, escrowRaw);
          fFee = fBaseFee + fTipRaw;
        } catch (e) {
          fInfoOk = false;
          console.log(`  paymentInfo failed (${String(e?.message || e).slice(0, 100)}) — fail-closed`);
        }
        const fd = finalizeDecision({
          stateName: 'settling', block: blockNow, challengeEnd,
          escrowRaw, feeRaw: fFee, paymentInfoOk: fInfoOk, force: FORCE,
        });
        if (fd.failClosed) failClosed++;
        if (fd.action !== 'finalize') {
          console.log(`  ${fd.action}: ${fd.reason}`);
          skipped++;
          continue;
        }
        if (STATUS_ONLY) { console.log('  ELIGIBLE for finalize (miner payout)'); continue; }
        try {
          const acct = await api.query.system.account(pair.address);
          const freeBal = toRawBigInt(acct.data.free.toString());
          if (freeBal <= fFee) {
            console.log(`  skip: free balance (${formatFlop(freeBal)} FLOP) too low for finalize fee+tip (~${formatFlop(fFee)} FLOP)`);
            skipped++;
            continue;
          }
          const outcome = await submitRecoverTx(ftx, 'FINALIZED', fTipRaw);
          if (outcome === 'landed') refunded++;
          else if (outcome === 'deferred') skipped++;
          else failed++;
        } catch (e) {
          nextNonce = null;
          console.log(`  ERROR: ${String(e.message).slice(0, 140)}`);
          failed++;
        }
        continue;
      }
      const isOpen = stateName === 'open';
      const isPendingAck = stateName === 'pendingack';
      if (!isOpen && !isPendingAck) {
        skipped++;
        continue;
      }
      // strictFiniteNumber: a null openedAt must yield an unproven
      // (NaN) age for recoverDecision to fail closed on, not
      // blockNow - 0, which reads as long expired.
      const openedAt = strictFiniteNumber(ch.openedAt);
      const age = Number.isFinite(openedAt) ? blockNow - openedAt : NaN;
      const maxDur = ch.sla?.maxDuration; // missing stays undefined: fail-closed
      const pendingAckInner = ch.state && typeof ch.state === 'object'
        ? (ch.state.pendingAck ?? ch.state.pending_ack ?? ch.state.PendingAck) : null;
      const rawAckDeadline = ch.ackDeadline ?? ch.ack_deadline ??
        pendingAckInner?.ackDeadline ?? pendingAckInner?.ack_deadline ??
        (Number.isFinite(openedAt) && openedAt > 0 ? openedAt + 600 : NaN);
      const ackDeadline = strictFiniteNumber(rawAckDeadline);

      if (isPendingAck) {
        console.log(`\n${c.channelId.slice(0, 16)}…  PENDING_ACK escrow ${formatFlop(escrowRaw)} FLOP | block ${blockNow} / ackDeadline ${ackDeadline}`);
        if (!api.tx.computeChannel.expireForceOpen) {
          console.log('  FAIL-CLOSED: computeChannel.expireForceOpen extrinsic unavailable on chain; refusing to call timeout() on PendingAck');
          failClosed++;
          continue;
        }
      } else {
        console.log(`\n${c.channelId.slice(0, 16)}…  escrow ${formatFlop(escrowRaw)} FLOP | age ${age}/${maxDur}`);
      }
      const tx = isPendingAck
        ? api.tx.computeChannel.expireForceOpen(c.channelId)
        : api.tx.computeChannel.timeout(c.channelId);
      let estFee = 0n;
      let paymentInfoOk = true;
      try {
        const info = await tx.paymentInfo(agent);
        estFee = toRawBigInt(info.partialFee.toString());
      } catch (e) {
        paymentInfoOk = false;
        console.log(`  paymentInfo failed (${String(e?.message || e).slice(0, 100)}) — fail-closed, no refund for this channel`);
      }

      const tipRaw = paymentInfoOk ? tipForChannel(estFee, escrowRaw) : TIP_RAW;
      const decision = recoverDecision({
        isOpen, isPendingAck, age, maxDur, blockNow, ackDeadline,
        escrowRaw, feeRaw: estFee + tipRaw, force: FORCE,
        statusOnly: STATUS_ONLY, paymentInfoOk,
      });
      if (decision.failClosed) failClosed++;
      if (decision.action === 'skip') {
        console.log(`  skip: ${decision.reason}` +
          (decision.reason.includes('anti-loss')
            ? ` (fee+tip ~${formatFlop(estFee + tipRaw)} FLOP >= escrow ${formatFlop(escrowRaw)} FLOP) — wait for lower fees or pass --force`
            : ''));
        skipped++;
        continue;
      }
      if (decision.action === 'eligible') {
        const net = estFee > 0n ? ` | est fee+tip ~${formatFlop(estFee + tipRaw)} FLOP (net +${formatFlop(escrowRaw - estFee - tipRaw)} FLOP)` : '';
        console.log(`  ELIGIBLE for ${formatFlop(escrowRaw)} FLOP refund${net}`);
        continue;
      }

      try {
        const acct = await api.query.system.account(pair.address);
        const freeBal = toRawBigInt(acct.data.free.toString());
        if (freeBal <= estFee + tipRaw) {
          console.log(`  skip: free balance (${formatFlop(freeBal)} FLOP) too low for timeout fee+tip (~${formatFlop(estFee + tipRaw)} FLOP)`);
          skipped++;
          continue;
        }
        const outcome = await submitRecoverTx(tx, isPendingAck ? 'EXPIRED_FORCE_OPEN' : 'OK', tipRaw);
        if (outcome === 'landed') refunded++;
        else if (outcome === 'deferred') skipped++;
        else failed++;
      } catch (e) {
        // Submission may or may not have reached the pool; refetch
        // accountNextIndex for the next channel instead of guessing
        // whether this nonce was consumed.
        nextNonce = null;
        console.log(`  ERROR: ${String(e.message).slice(0, 140)}`);
        failed++;
      }
    }
    console.log(`\nsummary: refunded ${refunded} · skipped ${skipped} · failed ${failed} · fail-closed ${failClosed}`);
    if (failClosed > 0) {
      console.error(`FAIL-CLOSED: ${failClosed} channel(s) not refunded because age/fee/maxDuration could not be verified. Investigate before retrying.`);
    }
    if (failClosed > 0 || failed > 0) process.exitCode = 1;
  } finally {
    await releaseNonceLock?.();
    await Promise.race([api.disconnect().catch((e) => debugLog('recover', e)), sleep(3000)]);
  }
}

main().then(() => process.exit(process.exitCode || 0)).catch((e) => { console.error('ERROR:', e?.message || e); process.exit(1); });
