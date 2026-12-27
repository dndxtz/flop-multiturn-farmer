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
  recoverDecision, toRawBigInt,
  splitList,
} from './lib/common.mjs';
import { connectVerifiedRpc } from './lib/rpc.mjs';

const argv = process.argv.slice(2);
const config = getConfig();
const RPCS = splitList(getFlagValue(argv, '--rpc') || config.rpcs.join(','));
const READERS = splitList(getFlagValue(argv, '--reader') || (config.readers || [config.reader]).join(',')).map((u) => u.replace(/\/$/, ''));
const TIP_FLOP = Number(getFlagValue(argv, '--tip') || process.env.FLOP_OPEN_TIP_FLOP || 0.07);
const ERA_PERIOD = Number(getFlagValue(argv, '--era') || 64);
const KEYSTORE = expandHome(getFlagValue(argv, '--keystore') || path.join(os.homedir(), '.flop', 'keystore.json'));
const STATUS_ONLY = argv.includes('--status');
const FORCE = argv.includes('--force');
const AGENT = getFlagValue(argv, '--agent');
if (argv.includes('-h') || argv.includes('--help')) {
  console.log('Usage: node recover.mjs [--status] [--agent SS58] [--keystore PATH] [--rpc WSS_URL] [--reader URL] [--force]');
  process.exit(0);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function openChannels(agent) {
  for (let i = 1; i <= 5; i++) {
    try {
      const reader = READERS[(i - 1) % READERS.length];
      const r = await fetch(`${reader}/api/compute-channels?agent=${agent}`, { headers: { 'user-agent': 'flop-recover-standalone/1.0' }, signal: AbortSignal.timeout(20_000) });
      const j = await r.json();
      if (!Array.isArray(j.data)) throw new Error('unexpected reader response');
      return j.data.filter((c) => ['open', 'pending_ack', 'pendingAck'].includes(c.status));
    } catch (e) {
      console.log(`   reader ${i}/5 failed (${String(e.message).slice(0, 60)})...`);
      await sleep(5000);
    }
  }
  throw new Error('reader unreachable');
}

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

  const chans = await openChannels(agent);
  console.log(`open channels: ${chans.length}`);
  if (!chans.length) { console.log('No stuck escrow channels. Done.'); return; }

  let pair = null;
  if (!STATUS_ONLY) {
    const pass = await getPassphrase(`Keystore password (${KEYSTORE}): `);
    await cryptoWaitReady();
    const kr = new Keyring({ type: 'ed25519' });
    pair = kr.addFromJson(JSON.parse(fs.readFileSync(KEYSTORE, 'utf8')));
    pair.decodePkcs8(pass);
  }

  const { api, url: rpcUrl } = await connectVerifiedRpc(RPCS, {
    timeoutMs: 25_000,
    log: (line) => console.log(`   ${line}`),
  });
  console.log(`rpc   : ${rpcUrl}`);
  try {
    const blockNow = (await api.query.system.number()).toNumber();
    console.log(`block now    : ${blockNow}`);
    let refunded = 0, skipped = 0, failed = 0, failClosed = 0;
    let nextNonce = null;

    for (const c of chans) {
      const ch = (await api.query.computeChannel.channels(c.channelId)).toJSON();
      if (!ch) { skipped++; continue; }
      const escrowRaw = toRawBigInt(ch.escrow);
      const age = blockNow - ch.openedAt;
      const maxDur = ch.sla?.maxDuration; // missing stays undefined: fail-closed
      const isOpen = Boolean(ch.state && Object.prototype.hasOwnProperty.call(ch.state, 'open'));
      const isPendingAck = Boolean(ch.state && (Object.prototype.hasOwnProperty.call(ch.state, 'pendingAck') || Object.prototype.hasOwnProperty.call(ch.state, 'pending_ack')));
      console.log(`\n${c.channelId.slice(0, 16)}…  escrow ${formatFlop(escrowRaw)} FLOP | age ${age}/${maxDur}`);
      const tx = isPendingAck && api.tx.computeChannel.expireForceOpen ? api.tx.computeChannel.expireForceOpen(c.channelId) : api.tx.computeChannel.timeout(c.channelId);
      let estFee = 0n;
      let paymentInfoOk = true;
      try {
        const info = await tx.paymentInfo(agent);
        estFee = toRawBigInt(info.partialFee.toString());
      } catch (e) {
        paymentInfoOk = false;
        console.log(`  paymentInfo failed (${String(e?.message || e).slice(0, 100)}) — fail-closed, no refund for this channel`);
      }

      const decision = recoverDecision({
        isOpen: isOpen || isPendingAck, age, maxDur, escrowRaw, feeRaw: estFee + toRawBigInt(Math.round(TIP_FLOP * 1e18)), force: FORCE,
        statusOnly: STATUS_ONLY, paymentInfoOk,
      });
      if (decision.failClosed) failClosed++;
      if (decision.action === 'skip') {
        console.log(`  skip: ${decision.reason}` +
          (decision.reason.includes('anti-loss')
            ? ` (fee ~${formatFlop(estFee)} FLOP >= escrow ${formatFlop(escrowRaw)} FLOP) — wait for lower fees or pass --force`
            : ''));
        skipped++;
        continue;
      }
      if (decision.action === 'eligible') {
        const net = estFee > 0n ? ` | est fee ~${formatFlop(estFee)} FLOP (net +${formatFlop(escrowRaw - estFee)} FLOP)` : '';
        console.log(`  ELIGIBLE for ${formatFlop(escrowRaw)} FLOP refund${net}`);
        continue;
      }

      try {
        const acct = await api.query.system.account(pair.address);
        const freeBal = toRawBigInt(acct.data.free.toString());
        if (estFee > 0n && freeBal <= estFee) {
          console.log(`  skip: free balance (${formatFlop(freeBal)} FLOP) too low for timeout fee (~${formatFlop(estFee)} FLOP)`);
          skipped++;
          continue;
        }
        let done;
        let settled = false;
        let unsub;
        const finished = new Promise((r) => { done = r; });
        const finish = () => { if (!settled) { settled = true; try { unsub?.(); } catch (e) { debugLog('recover', e); } done(); } };
        if (nextNonce === null) nextNonce = (await api.rpc.system.accountNextIndex(pair.address)).toNumber();
        const nonce = nextNonce++;
        unsub = await tx.signAndSend(pair, { nonce, tip: BigInt(Math.round(TIP_FLOP * 1e18)), era: ERA_PERIOD }, ({ status, dispatchError, txHash }) => {
          if (settled) return;
          if (dispatchError) {
            const msg = dispatchError.isModule
              ? (() => { const m = api.registry.findMetaError(dispatchError.asModule); return `${m.section}.${m.method}`; })()
              : dispatchError.toString();
            console.log(`  REJECTED ${msg}`);
            failed++; finish();
          } else if (status.isInBlock || status.isFinalized) {
            console.log(`  OK tx ${txHash.toHex()}`);
            refunded++; finish();
          }
        });
        await Promise.race([finished, sleep(90_000)]);
        if (!settled) { try { unsub?.(); } catch (e) { debugLog('recover', e); } }
      } catch (e) {
        console.log(`  ERROR: ${String(e.message).slice(0, 140)}`);
        failed++;
      }
    }
    console.log(`\nsummary: refunded ${refunded} · skipped ${skipped} · failed ${failed} · fail-closed ${failClosed}`);
    if (failClosed > 0) {
      console.error(`FAIL-CLOSED: ${failClosed} channel(s) not refunded because fee/maxDuration could not be verified. Investigate before retrying.`);
      process.exitCode = 1;
    }
  } finally {
    await Promise.race([api.disconnect().catch((e) => debugLog('recover', e)), sleep(3000)]);
  }
}

main().then(() => process.exit(0)).catch((e) => { console.error('ERROR:', e?.message || e); process.exit(1); });
