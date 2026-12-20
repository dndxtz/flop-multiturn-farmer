#!/usr/bin/env node
// farm_multiturn.mjs — Automated FLOP Testnet multi-turn farming loop:
//   Multi-Turn Spend (1 channel, 0.55 FLOP escrow, up to 25 chained turns -> settle)
//   <-> Auto Refill Claim (async same-nonce + Retry-After, +10 FLOP up to 100/24h cap)
//
// Passphrase is entered ONCE (hidden prompt, or one stdin line when
// FLOP_PASSPHRASE_STDIN=1) and kept in memory only. Child scripts receive it
// over a stdin pipe (FLOP_PASSPHRASE_STDIN=1), never via argv or environment.
// Progress is checkpointed to ~/.flop/farm-state.json after each channel and
// claim; rerunning with the same parameters resumes an incomplete run
// (--fresh starts over, a completed run always starts fresh).
//
// Usage:
//   node farm_multiturn.mjs                  # run automatically (default max 15 channels)
//   node farm_multiturn.mjs --channels 5     # run 5 multi-turn channels then stop
//   node farm_multiturn.mjs --escrow 0.55 --turns 25 --max-fee 45
//   node farm_multiturn.mjs --dry-run        # validate only; no claim/channel/tx

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady } from '@polkadot/util-crypto';
import { connectFlopApi } from '@flop-labs/sdk';
import {
  buildChildEnv, debugLog, expandHome, formatFlop, getConfig, getPassphrase,
  numArg, parseFlopToRaw, toRawBigInt,
} from './lib/common.mjs';
import { farmStateResumable, loadFarmState, saveFarmState } from './lib/state.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const opts = {
    keystore: path.join(os.homedir(), '.flop', 'keystore.json'),
    key: null,
    channels: 15,
    escrow: 0.55,
    turns: 25,
    maxTokens: 16,
    maxFee: 45,
    claimTries: 120,
    claimEvery: 2,
    state: path.join(os.homedir(), '.flop', 'farm-state.json'),
    fresh: false,
    dryRun: false,
    rpc: null, reader: null, faucet: null,
    flopmeshMiners: null, indexer: null, blacklist: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--channels' && argv[i + 1]) opts.channels = Math.max(1, Math.floor(numArg(argv[++i], opts.channels)));
    else if (a === '--escrow' && argv[i + 1]) opts.escrow = Math.max(0.51, numArg(argv[++i], opts.escrow));
    else if (a === '--turns' && argv[i + 1]) opts.turns = Math.max(1, Math.min(40, Math.floor(numArg(argv[++i], opts.turns))));
    else if (a === '--max-tokens' && argv[i + 1]) opts.maxTokens = Math.max(8, Math.min(1024, Math.floor(numArg(argv[++i], opts.maxTokens))));
    else if (a === '--max-fee' && argv[i + 1]) opts.maxFee = Math.max(1, numArg(argv[++i], opts.maxFee));
    else if (a === '--claim-tries' && argv[i + 1]) opts.claimTries = Math.max(10, Math.floor(numArg(argv[++i], opts.claimTries)));
    else if (a === '--claim-every' && argv[i + 1]) opts.claimEvery = Math.max(0, Math.floor(numArg(argv[++i], opts.claimEvery)));
    else if (a === '--keystore' && argv[i + 1]) opts.keystore = expandHome(argv[++i]);
    else if (a === '--key' && argv[i + 1]) opts.key = expandHome(argv[++i]);
    else if (a === '--state' && argv[i + 1]) opts.state = expandHome(argv[++i]);
    else if (a === '--fresh') opts.fresh = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--rpc' && argv[i + 1]) opts.rpc = String(argv[++i]);
    else if (a === '--reader' && argv[i + 1]) opts.reader = String(argv[++i]);
    else if (a === '--faucet' && argv[i + 1]) opts.faucet = String(argv[++i]);
    else if (a === '--flopmesh-miners' && argv[i + 1]) opts.flopmeshMiners = String(argv[++i]);
    else if (a === '--indexer' && argv[i + 1]) opts.indexer = String(argv[++i]);
    else if (a === '--blacklist' && argv[i + 1]) opts.blacklist = String(argv[++i]);
    else if (a === '-h' || a === '--help') {
      console.log('Usage: node farm_multiturn.mjs [--channels 15] [--escrow 0.55] [--turns 25] [--max-fee 45] [--claim-every 2] [--state PATH] [--fresh] [--dry-run]');
      process.exit(0);
    }
  }
  return opts;
}

async function rpcQuery(rpc, fn) {
  let api;
  try {
    api = await connectFlopApi(rpc, undefined, { timeoutMs: 12_000 });
    return await fn(api);
  } catch (e) {
    debugLog('farm-rpc', e);
    return null;
  } finally {
    if (api) await Promise.race([api.disconnect().catch((e) => debugLog('farm-rpc', e)), sleep(3000)]);
  }
}

function rpcBalanceRaw(rpc, address) {
  return rpcQuery(rpc, async (api) => {
    const ac = await api.query.system.account(address);
    return toRawBigInt(ac.data.free.toString());
  });
}

function rpcFeeMultiplierRaw(rpc) {
  return rpcQuery(rpc, async (api) => {
    const m = await api.query.transactionPayment.nextFeeMultiplier();
    return toRawBigInt(String(m));
  });
}

async function fetchJson(url) {
  try {
    const r = await fetch(url, {
      headers: { accept: 'application/json', 'user-agent': 'technocore-farm/1.0' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) return null;
    return await r.json();
  } catch (e) {
    debugLog('farm-fetch', e);
    return null;
  }
}

function runNodeScript(scriptName, args, pass) {
  return spawnSync(process.execPath, [path.join(__dirname, scriptName), ...args], {
    cwd: __dirname,
    env: buildChildEnv(),
    input: pass + '\n',
    stdio: ['pipe', 'inherit', 'inherit'],
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const config = getConfig();
  const rpc = (opts.rpc ? opts.rpc.split(',')[0].trim() : config.rpc);
  const reader = (opts.reader ? opts.reader.split(',')[0].trim() : config.reader).replace(/\/$/, '');
  if (!fs.existsSync(opts.keystore)) {
    console.error(`Keystore not found: ${opts.keystore}`);
    process.exit(1);
  }

  const pass = await getPassphrase('DID/keystore passphrase (prompted once): ');

  await cryptoWaitReady();
  const kr = new Keyring({ type: 'ed25519' });
  const pair = kr.addFromJson(JSON.parse(fs.readFileSync(opts.keystore, 'utf8')));
  try {
    pair.decodePkcs8(pass);
  } catch (e) {
    console.error(`Invalid passphrase (${e.message}).`);
    process.exit(1);
  }

  const address = pair.address;
  const gasReserve = opts.maxFee >= 60 ? '1.35' : '0.65';
  const minRunBalRaw = parseFlopToRaw(String(opts.escrow)) + parseFlopToRaw(gasReserve);
  const maxFeeRaw = parseFlopToRaw(String(opts.maxFee));

  const claimArgs = () => [
    '--tries', String(opts.claimTries),
    ...(opts.key ? ['--key', opts.key] : []),
    ...(opts.faucet ? ['--faucet', opts.faucet] : []),
    ...(opts.reader ? ['--reader', opts.reader] : []),
  ];
  const spendArgs = (extra = []) => [
    '--keystore', opts.keystore,
    '--escrow', String(opts.escrow),
    '--turns', String(opts.turns),
    '--max-tokens', String(opts.maxTokens),
    '--max-fee', String(opts.maxFee),
    ...(opts.rpc ? ['--rpc', opts.rpc] : []),
    ...(opts.reader ? ['--reader', opts.reader] : []),
    ...(opts.flopmeshMiners ? ['--flopmesh-miners', opts.flopmeshMiners] : []),
    ...(opts.indexer ? ['--indexer', opts.indexer] : []),
    ...(opts.blacklist ? ['--blacklist', opts.blacklist] : []),
    ...extra,
  ];
  const recoverArgs = () => [
    '--rpc', rpc,
    '--keystore', opts.keystore,
    ...(opts.reader ? ['--reader', opts.reader] : []),
  ];

  // Checkpoint / resume
  let channelsDone = 0;
  let claimsDone = 0;
  let startedAt = new Date().toISOString();
  const saved = opts.fresh ? null : loadFarmState(opts.state);
  if (farmStateResumable(saved, { address, params: opts })) {
    channelsDone = Number(saved.channelsDone || 0);
    claimsDone = Number(saved.claimsDone || 0);
    startedAt = saved.startedAt || startedAt;
    console.log(`Resuming checkpoint: ${channelsDone}/${opts.channels} channels, ${claimsDone} claims (${opts.state})`);
  } else if (saved && !opts.fresh) {
    console.log('Existing checkpoint is completed or for different address/params; starting fresh.');
  }
  const checkpoint = (status) => {
    if (opts.dryRun) return;
    saveFarmState(opts.state, {
      address, params: opts, channelsDone, claimsDone, status, startedAt,
    });
  };

  console.log('======================================================');
  console.log(`AUTOMATED MULTI-TURN FARM — ${address}`);
  console.log(`Target : max ${opts.channels} channels · escrow ${opts.escrow} FLOP · ${opts.turns} turns/channel`);
  console.log('======================================================');

  if (opts.dryRun) {
    const bal = await rpcBalanceRaw(rpc, address);
    if (bal === null) {
      console.error('[dry-run] RPC balance check failed.');
      process.exit(1);
    }
    const feeRaw = await rpcFeeMultiplierRaw(rpc);
    const chRes = await fetchJson(`${reader}/api/compute-channels?agent=${address}`);
    const openRows = chRes && Array.isArray(chRes.data) ? chRes.data.filter((c) => c.status === 'open') : [];
    console.log(`[dry-run] Balance ${formatFlop(bal)} FLOP · min run balance ${formatFlop(minRunBalRaw)} FLOP`);
    console.log(`[dry-run] Fee multiplier ${feeRaw === null ? '?' : formatFlop(feeRaw, 2)}x (ceiling ${opts.maxFee}x) · open channels ${openRows.length}`);
    console.log(`[dry-run] Checkpoint ${channelsDone}/${opts.channels} channels done`);
    if (bal < minRunBalRaw) {
      console.log('[dry-run] Balance below minimum: a real run would claim from the faucet first. No claim sent.');
      return;
    }
    if (feeRaw !== null && feeRaw > maxFeeRaw) {
      console.log('[dry-run] Fee above ceiling: a real run would wait. No channel opened.');
      return;
    }
    const sRes = runNodeScript('spend_multiturn.mjs', spendArgs(['--dry-run']), pass);
    if (sRes.status !== 0) process.exit(sRes.status || 1);
    console.log('[dry-run] OK — no claim, channel, or transaction was sent.');
    return;
  }

  checkpoint('running');
  let consecutiveSpendFails = 0;

  while (channelsDone < opts.channels) {
    const bal = await rpcBalanceRaw(rpc, address);
    if (bal === null) {
      console.log('\n[RPC] Temporary balance check failed — retrying in 20s...');
      await sleep(20_000);
      continue;
    }
    if (bal < minRunBalRaw) {
      console.log(`\n[BALANCE ${formatFlop(bal)} FLOP < ${formatFlop(minRunBalRaw, 2)} FLOP] -> Auto-claiming faucet refill...`);
      const cRes = runNodeScript('claim_async.mjs', claimArgs(), pass);
      if (cRes.status !== 0) {
        console.log('-> Refill claim unavailable or daily cap reached. Stopping cleanly.');
        break;
      }
      claimsDone++;
      checkpoint('running');
      let postBal = null;
      for (let w = 0; w < 9; w++) {
        await sleep(10_000);
        postBal = await rpcBalanceRaw(rpc, address);
        if (postBal !== null && postBal >= minRunBalRaw) break;
      }
      if (postBal === null) {
        console.log('-> RPC balance re-check failed — retrying next cycle...');
        await sleep(20_000);
        continue;
      }
      if (postBal < minRunBalRaw) {
        console.log('-> Balance still insufficient after claim. Stopping.');
        break;
      }
      continue;
    }

    const chRes = await fetchJson(`${reader}/api/compute-channels?agent=${address}`);
    const openRows = chRes && Array.isArray(chRes.data) ? chRes.data.filter((c) => c.status === 'open') : [];
    const pend = openRows.length;

    // Only count active (< 2h) open channels toward the pending-channel brake;
    // older expired low-escrow channels skipped by anti-loss gas guard must not deadlock farming.
    const twoHoursAgo = Date.now() - 2 * 3600 * 1000;
    const activePend = openRows.filter((c) => !c.updatedAt || Number(c.updatedAt) >= twoHoursAgo).length;
    if (activePend >= 3) {
      console.log(`\n[PENDING ${activePend} active (<2h) open channels >= 3] Running auto-recover via recover.mjs...`);
      runNodeScript('recover.mjs', recoverArgs(), pass);
      await sleep(180_000);
      continue;
    }
    if (pend > 0 && channelsDone > 0 && channelsDone % 2 === 0) {
      console.log('\n[AUTO-RECOVER CHECK] Checking if older open channels passed maxDuration...');
      runNodeScript('recover.mjs', recoverArgs(), pass);
    }

    // Fee check first (free) — if gas is high, wait 60s without counting a failure.
    const feeRaw = await rpcFeeMultiplierRaw(rpc);
    if (feeRaw !== null && feeRaw > maxFeeRaw) {
      const nowStr = new Date().toLocaleTimeString('id-ID', { hour12: false });
      console.log(`[${nowStr}] Testnet fee ${formatFlop(feeRaw, 2)}x > ceiling ${opts.maxFee}x — waiting 60s for lower fees...`);
      await sleep(60_000);
      continue;
    }

    console.log(`\n>>> CHANNEL #${channelsDone + 1}/${opts.channels} | Balance: ${formatFlop(bal)} FLOP <<<`);
    const sRes = runNodeScript('spend_multiturn.mjs', spendArgs(), pass);

    if (sRes.status === 0) {
      channelsDone++;
      consecutiveSpendFails = 0;
      console.log(`Channel #${channelsDone} completed!`);
      checkpoint(channelsDone >= opts.channels ? 'completed' : 'running');
      if (opts.claimEvery > 0 && channelsDone % opts.claimEvery === 0 && channelsDone < opts.channels) {
        console.log(`\n[AUTO-REFILL] ${opts.claimEvery} channels settled -> claiming +10 FLOP refill...`);
        const cRes = runNodeScript('claim_async.mjs', claimArgs(), pass);
        if (cRes.status === 0) {
          claimsDone++;
          checkpoint('running');
          console.log('-> Refill claimed! Waiting 15s for on-chain finality...');
          await sleep(15_000);
        } else {
          console.log('-> Refill skipped/unavailable for now (continuing with remaining balance).');
        }
      }
      console.log('Pausing 8s before next channel...');
      await sleep(8000);
    } else {
      consecutiveSpendFails++;
      console.log(`Spend failed (${consecutiveSpendFails}/3).`);
      if (consecutiveSpendFails >= 3) {
        console.log('-> Failed 3 times in a row, stopping safely.');
        break;
      }
      console.log('Waiting 30s before retrying...');
      await sleep(30_000);
    }
  }

  checkpoint(channelsDone >= opts.channels ? 'completed' : 'stopped');
  const finalBal = (await rpcBalanceRaw(rpc, address)) ?? 0n;
  const vou = await fetchJson(`${reader}/api/accounts/${address}/vouchers`);
  console.log('\n================ FARM SUMMARY ================');
  console.log(`SS58 Address   : ${address}`);
  console.log(`Channels OK    : ${channelsDone}`);
  console.log(`Refills OK     : ${claimsDone}`);
  console.log(`Final balance  : ${formatFlop(finalBal)} FLOP`);
  if (vou) {
    const unitsRaw = (vou.streams || []).reduce((a, s) => a + toRawBigInt(s.totalUnits || 0), 0n);
    const mints = (vou.streams || []).reduce((a, s) => a + Number(s.mints || 0), 0);
    console.log(`Total Vouchers : ${formatFlop(unitsRaw, 6)} units (${mints} mints)`);
  }
  console.log('================================================');
}

main().then(() => process.exit(0)).catch((e) => { console.error('ERROR:', e?.message || e); process.exit(1); });
