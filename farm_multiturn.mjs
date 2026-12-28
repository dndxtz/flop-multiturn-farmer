#!/usr/bin/env node
// farm_multiturn.mjs — legacy automated FLOP Testnet loop.
// Strategy values are explicit placeholders chosen by the operator;
// this file intentionally supplies no ready-made setup.
//
// Passphrase is entered ONCE (hidden prompt, or one stdin line when
// FLOP_PASSPHRASE_STDIN=1) and kept in memory only. Child scripts receive it
// over a stdin pipe (FLOP_PASSPHRASE_STDIN=1), never via argv or environment.
// Progress is checkpointed to ~/.flop/farm-state.json after each channel and
// claim; rerunning with the same parameters resumes an incomplete run
// (--fresh starts over, a completed run always starts fresh).
//
// Usage: supply every required strategy flag shown by --help.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady } from '@polkadot/util-crypto';
import {
  buildChildEnv, debugLog, expandHome, fetchVoucherTotals, formatFlop, getConfig, getPassphrase,
  MAX_TURNS_LIMIT, normalizeOpenMode, numArg, parseFlopToRaw, readJsonSafe, toRawBigInt,
} from './lib/common.mjs';
import { channelAffordable, circuitBreakerDecision, preflightDecision } from './lib/guard.mjs';
import { EXIT_UNKNOWN } from './lib/journal.mjs';
import { gatherPreflight } from './lib/reconcile.mjs';
import { connectVerifiedRpc } from './lib/rpc.mjs';
import { farmResumeGate, farmStateResumable, loadFarmState, saveFarmState } from './lib/state.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function numericOption(raw, transform = (value) => value) {
  const value = numArg(raw, null);
  return value === null || !Number.isFinite(value) ? null : transform(value);
}

function parseArgs(argv) {
  const opts = {
    keystore: path.join(os.homedir(), '.flop', 'keystore.json'),
    key: null,
    channels: null,
    escrow: null,
    turns: null,
    maxTokens: null,
    maxFee: null,
    claimTries: null,
    claimEvery: null,
    state: path.join(os.homedir(), '.flop', 'farm-state.json'),
    fresh: false,
    dryRun: false,
    skipPreflight: false,
    maxLoss: null,
    sessionTimeout: null,
    spendStrategy: {},
    openMode: null,
    openModeExplicit: false,
    rpc: null, reader: null, faucet: null,
    flopmeshMiners: null, indexer: null, blacklist: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--channels' && argv[i + 1]) opts.channels = numericOption(argv[++i], (value) => Math.max(1, Math.floor(value)));
    else if (a === '--escrow' && argv[i + 1]) opts.escrow = numericOption(argv[++i], (value) => Math.max(0.51, value));
    else if (a === '--turns' && argv[i + 1]) opts.turns = numericOption(argv[++i], (value) => Math.max(1, Math.min(MAX_TURNS_LIMIT, Math.floor(value))));
    else if (a === '--max-tokens' && argv[i + 1]) opts.maxTokens = numericOption(argv[++i], (value) => Math.max(8, Math.min(1024, Math.floor(value))));
    else if (a === '--max-fee' && argv[i + 1]) opts.maxFee = numericOption(argv[++i], (value) => Math.max(1, value));
    else if (a === '--claim-tries' && argv[i + 1]) opts.claimTries = numericOption(argv[++i], (value) => Math.max(10, Math.floor(value)));
    else if (a === '--claim-every' && argv[i + 1]) opts.claimEvery = numericOption(argv[++i], (value) => Math.max(0, Math.floor(value)));
    else if ([
      '--min-turns', '--max-duration', '--min-duration', '--safe-blocks',
      '--close-margin-blocks', '--open-era-period', '--open-tip-flop',
      '--min-voucher-est', '--fallback-min-voucher-est',
      '--min-planned-escrow', '--max-parallel', '--prompt-tokens',
      '--prompt-mode',
    ].includes(a) && argv[i + 1]) opts.spendStrategy[a] = argv[++i];
    else if (a === '--keystore' && argv[i + 1]) opts.keystore = expandHome(argv[++i]);
    else if (a === '--key' && argv[i + 1]) opts.key = expandHome(argv[++i]);
    else if (a === '--state' && argv[i + 1]) opts.state = expandHome(argv[++i]);
    else if (a === '--offer-only') {
      opts.openMode = 'offer'; opts.openModeExplicit = true;
    }
    else if (a === '--force-open') {
      opts.openMode = 'force'; opts.openModeExplicit = true;
    }
    else if (a === '--open-mode') {
      // Never consume a following flag as the value: swallowing
      // --dry-run here would silently turn a dry run live.
      const value = argv[i + 1] && !argv[i + 1].startsWith('--')
        ? argv[++i] : null;
      opts.openMode = normalizeOpenMode(value);
      opts.openModeExplicit = true;
    }
    else if (a === '--fresh') opts.fresh = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--skip-preflight') opts.skipPreflight = true;
    else if (a === '--max-loss' && argv[i + 1]) opts.maxLoss = numericOption(argv[++i], (value) => Math.max(0, value));
    else if (a === '--session-timeout' && argv[i + 1]) opts.sessionTimeout = numericOption(argv[++i], (value) => value);
    else if (a === '--rpc' && argv[i + 1]) opts.rpc = String(argv[++i]);
    else if (a === '--reader' && argv[i + 1]) opts.reader = String(argv[++i]);
    else if (a === '--faucet' && argv[i + 1]) opts.faucet = String(argv[++i]);
    else if (a === '--flopmesh-miners' && argv[i + 1]) opts.flopmeshMiners = String(argv[++i]);
    else if (a === '--indexer' && argv[i + 1]) opts.indexer = String(argv[++i]);
    else if (a === '--blacklist' && argv[i + 1]) opts.blacklist = String(argv[++i]);
    else if (a === '-h' || a === '--help') {
      console.log('Usage: node farm_multiturn.mjs --channels <N> --escrow <FLOP> --turns <N> --max-tokens <N> --max-fee <N> --claim-tries <N> --claim-every <N> --min-turns <N> --max-duration <SECONDS> --min-duration <SECONDS> --safe-blocks <N> --close-margin-blocks <N> --open-era-period <N> --open-tip-flop <FLOP> --min-voucher-est <N> --fallback-min-voucher-est <N> --min-planned-escrow <FLOP> --max-parallel <N> --prompt-tokens <N> --prompt-mode <repeat|natural> [--open-mode <offer|force>] [--offer-only] [--force-open]');
      process.exit(0);
    }
  }
  if (opts.openModeExplicit && !opts.openMode) {
    console.error('Invalid --open-mode value: expected offer or force. ' +
      'Refusing to fall back to force-open.');
    process.exit(1);
  }
  const required = ['channels', 'escrow', 'turns', 'maxTokens', 'maxFee',
    'claimTries', 'claimEvery'];
  const requiredSpend = ['--min-turns', '--max-duration', '--min-duration',
    '--safe-blocks', '--close-margin-blocks', '--open-era-period',
    '--open-tip-flop', '--min-voucher-est', '--fallback-min-voucher-est',
    '--min-planned-escrow', '--max-parallel', '--prompt-tokens',
    '--prompt-mode'];
  const missing = [
    ...required.filter((key) => opts[key] === null).map((key) => `--${key}`),
    ...requiredSpend.filter((flag) => !(flag in opts.spendStrategy)),
  ];
  const invalidSpend = requiredSpend.filter((flag) => {
    if (!(flag in opts.spendStrategy)) return false;
    if (flag === '--prompt-mode') {
      return !['repeat', 'natural'].includes(opts.spendStrategy[flag]);
    }
    return numericOption(opts.spendStrategy[flag]) === null;
  });
  if (invalidSpend.length) {
    console.error(`Invalid required strategy options: ${invalidSpend.join(', ')}. ` +
      'Replace every placeholder with a numeric value for your own setup.');
    process.exit(1);
  }
  if (missing.length) {
    console.error(`Missing required strategy options: ${missing.join(', ')}. ` +
      'Choose values for your own setup; placeholders are not defaults.');
    process.exit(1);
  }
  return opts;
}

async function rpcQuery(rpc, fn) {
  let api;
  try {
    api = (await connectVerifiedRpc([rpc], { timeoutMs: 12_000 })).api;
    return await fn(api);
  } catch (e) {
    debugLog('farm-rpc', e);
    return null;
  } finally {
    if (api) await Promise.race([api.disconnect().catch((e) => debugLog('farm-rpc', e)), sleep(3000)]);
  }
}

async function rpcFirstOk(rpcs, fn) {
  for (const rpc of [].concat(rpcs)) {
    const v = await rpcQuery(rpc, fn);
    if (v !== null && v !== undefined) return v;
  }
  return null;
}

function rpcBalanceRaw(rpcs, address) {
  return rpcFirstOk(rpcs, async (api) => {
    const ac = await api.query.system.account(address);
    return toRawBigInt(ac.data.free.toString());
  });
}

function rpcFeeMultiplierRaw(rpcs) {
  return rpcFirstOk(rpcs, async (api) => {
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
  const rpcs = opts.rpc ? opts.rpc.split(',').map((x) => x.trim()).filter(Boolean) : config.rpcs;
  const rpc = rpcs[0];
  const readers = opts.reader ? opts.reader.split(',').map((x) => x.trim()).filter(Boolean) : config.readers;
  const reader = readers[0].replace(/\/$/, '');
  const faucet = (opts.faucet || config.faucet).replace(/\/$/, '');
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
    ...Object.entries(opts.spendStrategy).flatMap(([flag, value]) => [flag, value]),
    ...(opts.openMode ? ['--open-mode', opts.openMode] : []),
    ...(opts.rpc ? ['--rpc', opts.rpc] : []),
    ...(opts.reader ? ['--reader', opts.reader] : []),
    ...(opts.skipPreflight ? ['--skip-preflight'] : []),
    ...(opts.sessionTimeout ? ['--session-timeout', String(opts.sessionTimeout)] : []),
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
  let pendingOpen = saved?.pendingOpen || null;
  let runStartBalanceRaw = null;
  let stopReason = null;
  const checkpoint = (status) => {
    if (opts.dryRun) return;
    saveFarmState(opts.state, {
      address, params: opts, channelsDone, claimsDone, status, startedAt,
      pendingOpen, stopReason,
    });
  };

  console.log('======================================================');
  console.log(`AUTOMATED MULTI-TURN FARM — ${address}`);
  console.log(`Target : max ${opts.channels} channels · escrow ${opts.escrow} FLOP · ${opts.turns} turns/channel`);
  console.log('======================================================');

  if (opts.dryRun) {
    const bal = await rpcBalanceRaw(rpcs, address);
    if (bal === null) {
      console.error('[dry-run] RPC balance check failed.');
      process.exit(1);
    }
    const feeRaw = await rpcFeeMultiplierRaw(rpcs);
    const chRes = await fetchJson(`${reader}/api/compute-channels?agent=${address}`);
    const openRows = chRes && Array.isArray(chRes.data) ? chRes.data.filter((c) => c.status === 'open') : [];
    console.log(`[dry-run] Balance ${formatFlop(bal)} FLOP · min run balance ${formatFlop(minRunBalRaw)} FLOP`);
    console.log(`[dry-run] Fee multiplier ${feeRaw === null ? '?' : formatFlop(feeRaw, 2)}x (ceiling ${opts.maxFee}x) · open channels ${openRows.length}`);
    console.log(`[dry-run] Checkpoint ${channelsDone}/${opts.channels} channels done`);
    if (runStartBalanceRaw === null) runStartBalanceRaw = bal;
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

  // A pending unreconciled open (farm state or spend's marker file) must be
  // reconciled by spend's gate before any new channel; never retry blind.
  const pendingFile = readJsonSafe(path.join(os.homedir(), '.flop', 'pending-open.json'));
  if (!pendingOpen && pendingFile?.txHash && pendingFile.address === address) pendingOpen = pendingFile;
  if (farmResumeGate({ pendingOpen }).action === 'reconcile_first') {
    console.log(`Pending unreconciled open (tx ${pendingOpen.txHash}) — spend will reconcile before opening anything.`);
  }
  checkpoint('running');
  let consecutiveSpendFails = 0;
  let settledThisRun = 0;

  while (channelsDone < opts.channels) {
    const bal = await rpcBalanceRaw(rpcs, address);
    if (bal === null) {
      console.log('\n[RPC] Temporary balance check failed — retrying in 20s...');
      await sleep(20_000);
      continue;
    }
    if (runStartBalanceRaw === null) runStartBalanceRaw = bal;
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
        postBal = await rpcBalanceRaw(rpcs, address);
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
    const feeRaw = await rpcFeeMultiplierRaw(rpcs);
    if (feeRaw === null) {
      console.log('[FEE] multiplier unreadable — fail-closed, waiting 60s...');
      await sleep(60_000);
      continue;
    }
    if (feeRaw > maxFeeRaw) {
      const nowStr = new Date().toLocaleTimeString('id-ID', { hour12: false });
      console.log(`[${nowStr}] Testnet fee ${formatFlop(feeRaw, 2)}x > ceiling ${opts.maxFee}x — waiting 60s for lower fees...`);
      await sleep(60_000);
      continue;
    }

    // Preflight gate: refill claims above may run on degraded infra, but
    // opening a channel may not. Wait and re-check instead of spending.
    for (;;) {
      const pf = await gatherPreflight({ rpcs: opts.rpc ? opts.rpc.split(',') : config.rpcs, readers, faucet, address });
      const gate = preflightDecision({ ...pf, skip: opts.skipPreflight, balanceSufficient: channelAffordable({ balanceRaw: pf.balanceRaw, escrowRaw: parseFlopToRaw(String(opts.escrow)) }) });
      if (gate.ok) {
        if (gate.skipped) console.log(`[preflight] SKIPPED via --skip-preflight despite: ${gate.failures.join('; ')}`);
        else console.log(`[preflight] rpc=${gate.rpcVia} reader=${pf.readerOk} chain=${pf.chainOk} faucetReady=${pf.faucetReady} OK.${gate.warnings?.length ? ` Warnings: ${gate.warnings.join('; ')}` : ''}`);
        break;
      }
      console.log(`\n[PREFLIGHT] ${gate.failures.join('; ')} — not opening a channel, re-checking in 60s...`);
      await sleep(60_000);
    }

    console.log(`\n>>> CHANNEL #${channelsDone + 1}/${opts.channels} | Balance: ${formatFlop(bal)} FLOP <<<`);
    const sRes = runNodeScript('spend_multiturn.mjs', spendArgs(), pass);

    if (sRes.status === 0) {
      channelsDone++;
      settledThisRun++;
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
    } else if (sRes.status === EXIT_UNKNOWN) {
      // Unreconciled/open channel: circuit breaker. No 30s retry into a
      // second escrow — that retry doubled the 2026-12-21 loss.
      const pf2 = readJsonSafe(path.join(os.homedir(), '.flop', 'pending-open.json'));
      if (pf2?.txHash) pendingOpen = pf2;
      stopReason = 'unreconciled open submission; farm stopped by circuit breaker';
      console.log(`STOP [circuit breaker]: ${stopReason}. Pending: ${JSON.stringify(pendingOpen)}`);
      checkpoint('stopped');
      break;
    } else if (sRes.status === 2) {
      console.log('[PREFLIGHT] spend refused on infrastructure gate — waiting 60s...');
      await sleep(60_000);
      continue;
    } else {
      consecutiveSpendFails++;
      console.log(`Spend failed (${consecutiveSpendFails}/3).`);
      const balAfter = await rpcBalanceRaw(rpcs, address);
      const cb = circuitBreakerDecision({
        unreconciledOpen: false,
        startBalanceRaw: runStartBalanceRaw ?? bal,
        currentBalanceRaw: balAfter ?? bal,
        settledThisRun,
        escrowRaw: parseFlopToRaw(String(opts.escrow)),
        maxLossRaw: opts.maxLoss !== null ? parseFlopToRaw(String(opts.maxLoss)) : null,
      });
      if (cb.trip) {
        stopReason = cb.reason;
        console.log(`STOP [circuit breaker]: ${cb.reason}`);
        checkpoint('stopped');
        break;
      }
      if (consecutiveSpendFails >= 3) {
        console.log('-> Failed 3 times in a row, stopping safely.');
        break;
      }
      console.log('Waiting 30s before retrying...');
      await sleep(30_000);
    }
  }

  checkpoint(channelsDone >= opts.channels ? 'completed' : 'stopped');
  const finalBal = (await rpcBalanceRaw(rpcs, address)) ?? 0n;
  let vou = null; let vouError = null;
  try {
    vou = await fetchVoucherTotals({ readers, address, fetchJson, sleep });
  } catch (e) { vouError = e; debugLog('farm-vouchers', e); }
  console.log('\n================ FARM SUMMARY ================');
  console.log(`SS58 Address   : ${address}`);
  console.log(`Channels OK    : ${channelsDone}`);
  console.log(`Refills OK     : ${claimsDone}`);
  console.log(`Final balance  : ${formatFlop(finalBal)} FLOP`);
  if (vou) {
    console.log(`Total Vouchers : ${formatFlop(vou.unitsRaw, 6)} units (${vou.mints} mints)`);
  } else {
    console.log(`Total Vouchers : unavailable (${String(vouError?.message || vouError)})`);
  }
  console.log('================================================');
}

main().then(() => process.exit(0)).catch((e) => { console.error('ERROR:', e?.message || e); process.exit(1); });
