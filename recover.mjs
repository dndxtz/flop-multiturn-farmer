#!/usr/bin/env node
// recover.mjs — Refund stuck FLOP escrow from expired compute channels (computeChannel.timeout).
// Usage:
//   node recover.mjs --status [--agent <SS58>]   # read-only check, 0 transactions
//   node recover.mjs [--keystore ~/.flop/keystore.json]
//   FLOP_KPASS=... node recover.mjs              # headless mode

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { connectFlopApi } from '@flop-labs/sdk';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady } from '@polkadot/util-crypto';

const argv = process.argv.slice(2);
const flag = (n) => { const i = argv.indexOf(n); return i >= 0 ? (argv[i + 1] ?? true) : null; };
const RPC = flag('--rpc') || 'wss://testnet.flop.network';
const READER = 'https://testnet-reader.flop.network';
const KEYSTORE = (flag('--keystore') || path.join(os.homedir(), '.flop', 'keystore.json')).replace(/^~/, os.homedir());
const STATUS_ONLY = argv.includes('--status');
const FORCE = argv.includes('--force');
const AGENT = flag('--agent');
if (argv.includes('-h') || argv.includes('--help')) {
  console.log('Usage: node recover.mjs [--status] [--agent SS58] [--keystore PATH] [--rpc WSS_URL] [--force]');
  process.exit(0);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function promptHidden(label) {
  return new Promise((resolve, reject) => {
    process.stdout.write(label);
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      let data = '';
      stdin.setEncoding('utf8');
      stdin.on('data', (c) => { data += c; });
      stdin.on('end', () => resolve(data.replace(/\r?\n$/, '')));
      stdin.on('error', reject);
      return;
    }
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let buf = '';
    const onData = (ch) => {
      if (ch === '\r' || ch === '\n' || ch === '\u0004') {
        stdin.setRawMode(false); stdin.pause(); stdin.removeListener('data', onData);
        process.stdout.write('\n'); resolve(buf);
      } else if (ch === '\u0003') {
        stdin.setRawMode(false); process.stdout.write('\n'); process.exit(130);
      } else if (ch === '\u007f' || ch === '\b') buf = buf.slice(0, -1);
      else buf += ch;
    };
    stdin.on('data', onData);
  });
}

async function openChannels(agent) {
  for (let i = 1; i <= 5; i++) {
    try {
      const r = await fetch(`${READER}/api/compute-channels?agent=${agent}`, { headers: { 'user-agent': 'flop-recover-standalone/1.0' }, signal: AbortSignal.timeout(20_000) });
      const j = await r.json();
      if (!Array.isArray(j.data)) throw new Error('unexpected reader response');
      return j.data.filter((c) => c.status === 'open');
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
    let pass = process.env.FLOP_KPASS || '';
    if (!pass) pass = await promptHidden(`Keystore password (${KEYSTORE}): `);
    await cryptoWaitReady();
    const kr = new Keyring({ type: 'ed25519' });
    pair = kr.addFromJson(JSON.parse(fs.readFileSync(KEYSTORE, 'utf8')));
    pair.decodePkcs8(pass);
  }

  const api = await connectFlopApi(RPC, undefined, { timeoutMs: 25_000 });
  try {
    const blockNow = (await api.query.system.number()).toNumber();
    console.log(`block now    : ${blockNow}`);
    let refunded = 0, skipped = 0, failed = 0;

    for (const c of chans) {
      const ch = (await api.query.computeChannel.channels(c.channelId)).toJSON();
      if (!ch) { skipped++; continue; }
      const esc = Number(BigInt(ch.escrow)) / 1e18;
      const age = blockNow - ch.openedAt;
      const maxDur = ch.sla?.maxDuration ?? 0;
      const isOpen = ch.state && Object.prototype.hasOwnProperty.call(ch.state, 'open');
      console.log(`\n${c.channelId.slice(0, 16)}…  escrow ${esc} FLOP | age ${age}/${maxDur}`);
      if (!isOpen) { console.log('  skip: channel is no longer open'); skipped++; continue; }
      if (age <= maxDur) { console.log(`  skip: ${maxDur - age} blocks remaining until maxDuration`); skipped++; continue; }
      const tx = api.tx.computeChannel.timeout(c.channelId);
      let estFee = 0n;
      let feeFlop = 0;
      try {
        const info = await tx.paymentInfo(agent);
        estFee = BigInt(info.partialFee.toString());
        feeFlop = Number(estFee) / 1e18;
      } catch {}

      if (!FORCE && estFee > 0n && estFee >= BigInt(ch.escrow)) {
        console.log(`  skip (anti-loss guard): timeout fee (~${feeFlop.toFixed(4)} FLOP) >= escrow (${esc} FLOP) — wait for lower fees or pass --force`);
        skipped++;
        continue;
      }
      if (STATUS_ONLY) {
        const net = estFee > 0n ? ` | est fee ~${feeFlop.toFixed(4)} FLOP (net +${(esc - feeFlop).toFixed(4)} FLOP)` : '';
        console.log(`  ELIGIBLE for ${esc} FLOP refund${net}`);
        continue;
      }

      try {
        const acct = await api.query.system.account(pair.address);
        const freeBal = BigInt(acct.data.free.toString());
        if (estFee > 0n && freeBal <= estFee) {
          console.log(`  skip: free balance (${(Number(freeBal) / 1e18).toFixed(4)} FLOP) too low for timeout fee (~${feeFlop.toFixed(4)} FLOP)`);
          skipped++;
          continue;
        }
        let done;
        let settled = false;
        let unsub;
        const finished = new Promise((r) => { done = r; });
        const finish = () => { if (!settled) { settled = true; try { unsub?.(); } catch {} done(); } };
        unsub = await tx.signAndSend(pair, ({ status, dispatchError, txHash }) => {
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
        if (!settled) { try { unsub?.(); } catch {} }
      } catch (e) {
        console.log(`  ERROR: ${String(e.message).slice(0, 140)}`);
        failed++;
      }
    }
    console.log(`\nsummary: refunded ${refunded} · skipped ${skipped} · failed ${failed}`);
  } finally {
    await Promise.race([api.disconnect().catch(() => {}), sleep(3000)]);
  }
}

main().then(() => process.exit(0)).catch((e) => { console.error('ERROR:', e?.message || e); process.exit(1); });
