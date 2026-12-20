#!/usr/bin/env node
// farm_multiturn.mjs — Automated FLOP Testnet multi-turn farming loop:
//   Multi-Turn Spend (1 channel, 0.55 FLOP escrow, up to 25 chained turns -> settle)
//   <-> Auto Refill Claim (async same-nonce + Retry-After, +10 FLOP up to 100/24h cap)
//
// Passphrase is entered ONCE via hidden prompt and kept in memory only.
//
// Usage:
//   node farm_multiturn.mjs                  # run automatically (default max 15 channels)
//   node farm_multiturn.mjs --channels 5     # run 5 multi-turn channels then stop
//   node farm_multiturn.mjs --escrow 0.55 --turns 25 --max-fee 45

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FLOP_NM = fs.existsSync(path.join(__dirname, 'node_modules', '@flop-labs', 'sdk'))
  ? path.join(__dirname, 'node_modules')
  : path.join(os.homedir(), '.flop', 'node_modules');
const keyringMod = await import(pathToFileURL(path.join(FLOP_NM, '@polkadot', 'keyring', 'index.js')).href);
const utilCrypto = await import(pathToFileURL(path.join(FLOP_NM, '@polkadot', 'util-crypto', 'index.js')).href);
const Keyring = keyringMod.Keyring || keyringMod.default?.Keyring;
const cryptoWaitReady = utilCrypto.cryptoWaitReady || utilCrypto.default?.cryptoWaitReady;

const READER = 'https://testnet-reader.flop.network';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const numArg = (v, fallback) => { const s = String(v ?? '').trim(); if (!s) return fallback; const n = Number(s); return Number.isFinite(n) ? n : fallback; };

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
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener('data', onData);
        process.stdout.write('\n');
        resolve(buf);
      } else if (ch === '\u0003') {
        stdin.setRawMode(false);
        process.stdout.write('\n');
        process.exit(130);
      } else if (ch === '\u007f' || ch === '\b') {
        buf = buf.slice(0, -1);
      } else {
        buf += ch;
      }
    };
    stdin.on('data', onData);
  });
}

function parseArgs(argv) {
  const opts = {
    keystore: path.join(os.homedir(), '.flop', 'keystore.json'),
    channels: 15,
    escrow: 0.55,
    turns: 25,
    maxTokens: 16,
    maxFee: 45,
    claimTries: 120,
    claimEvery: 2,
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
    else if (a === '-h' || a === '--help') {
      console.log('Usage: node farm_multiturn.mjs [--channels 15] [--escrow 0.55] [--turns 25] [--max-fee 45] [--claim-every 2]');
      process.exit(0);
    }
  }
  return opts;
}

function rpcBalance(address) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { connectFlopApi } from "@flop-labs/sdk"; const a = await connectFlopApi("https://testnet.flop.network", undefined, { timeoutMs: 12000 }); const ac = await a.query.system.account(process.argv[1]); console.log(Number(BigInt(ac.data.free.toString())) / 1e18); await a.disconnect().catch(() => {}); process.exit(0);`,
    address
  ], { cwd: path.dirname(FLOP_NM), encoding: 'utf8', timeout: 25_000 });
  if (r.status === 0 && r.stdout) {
    const v = Number(r.stdout.trim());
    if (Number.isFinite(v)) return v;
  }
  return null;
}

async function fetchJson(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 15_000);
  try {
    const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'technocore-farm/1.0' }, signal: ctrl.signal });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
  finally { clearTimeout(t); }
}

function runNodeScript(scriptName, args, pass) {
  const env = { ...process.env, FLOP_KPASS: pass, TECHNOCORE_PASS: pass };
  return spawnSync(process.execPath, [path.join(__dirname, scriptName), ...args], {
    cwd: __dirname,
    env,
    stdio: 'inherit',
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(opts.keystore)) {
    console.error(`Keystore not found: ${opts.keystore}`);
    process.exit(1);
  }

  let pass = process.env.FLOP_KPASS || process.env.TECHNOCORE_PASS || '';
  if (!pass) {
    pass = await promptHidden('DID/keystore passphrase (prompted once): ');
  }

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
  const minRunBal = opts.escrow + 0.55; // keep safe fee buffer
  let channelsDone = 0;
  let claimsDone = 0;
  let consecutiveSpendFails = 0;

  console.log('======================================================');
  console.log(`AUTOMATED MULTI-TURN FARM — ${address}`);
  console.log(`Target : max ${opts.channels} channels · escrow ${opts.escrow} FLOP · ${opts.turns} turns/channel`);
  console.log('======================================================');

  while (channelsDone < opts.channels) {
    const bal = rpcBalance(address);
    if (bal === null) {
      console.log("\n[RPC] Temporary balance check failed — retrying in 20s...");
      await sleep(20_000);
      continue;
    }
    const chRes = await fetchJson(`${READER}/api/compute-channels?agent=${address}`);
    const pend = chRes && Array.isArray(chRes.data) ? chRes.data.filter((c) => c.status === 'open').length : 0;

    // Only count recent (< 6h) open channels toward the pending-channel brake;
    // older expired low-escrow channels skipped by anti-loss gas guard must not deadlock farming.
    const sixHoursAgo = Date.now() - 6 * 3600 * 1000;
    const recentPend = chRes && Array.isArray(chRes.data)
      ? chRes.data.filter((c) => c.status === 'open' && (!c.updatedAt || Number(c.updatedAt) >= sixHoursAgo)).length
      : pend;
    if (recentPend >= 3) {
      console.log(`\n[PENDING ${recentPend} recent open channels >= 3] Running auto-recover via recover.mjs...`);
      runNodeScript('recover.mjs', ['--rpc', 'wss://testnet.flop.network', '--keystore', opts.keystore], pass);
      await sleep(300_000);
      continue;
    }
    if (pend > 0 && channelsDone > 0 && channelsDone % 2 === 0) {
      console.log('\n[AUTO-RECOVER CHECK] Checking if older open channels passed maxDuration...');
      runNodeScript('recover.mjs', ['--rpc', 'wss://testnet.flop.network', '--keystore', opts.keystore], pass);
    }

    if (bal < minRunBal) {
      console.log(`\n[BALANCE ${bal.toFixed(4)} FLOP < ${minRunBal.toFixed(2)} FLOP] -> Auto-claiming faucet refill...`);
      const cRes = runNodeScript('claim_async.mjs', ['--tries', String(opts.claimTries)], pass);
      if (cRes.status !== 0) {
        console.log('-> Refill claim unavailable or daily cap reached. Stopping cleanly.');
        break;
      }
      claimsDone++;
      // Tunggu saldo masuk on-chain (maks 90 dtk)
      let postBal = null;
      for (let w = 0; w < 9; w++) {
        await sleep(10_000);
        postBal = rpcBalance(address);
        if (postBal !== null && postBal >= minRunBal) break;
      }
      if (postBal === null) {
        console.log("-> RPC balance re-check failed — retrying next cycle...");
        await sleep(20_000);
        continue;
      }
      if (postBal < minRunBal) {
        console.log('-> Balance still insufficient after claim. Stopping.');
        break;
      }
      continue;
    }

    // Cek fee multiplier dulu (gratis) — kalau gas tinggi, tunggu 60s tanpa dihitung gagal
    try {
      const feeRes = spawnSync(process.execPath, ['--input-type=module', '-e',
        'import { connectFlopApi } from "@flop-labs/sdk"; const a = await connectFlopApi("https://testnet.flop.network", undefined, { timeoutMs: 12000 }); const m = await a.query.transactionPayment.nextFeeMultiplier(); console.log(Number(BigInt(String(m))) / 1e18); await a.disconnect();'
      ], { cwd: path.dirname(FLOP_NM), encoding: 'utf8', timeout: 20_000 });
      const curFee = Number((feeRes.stdout || '').trim());
      if (Number.isFinite(curFee) && curFee > opts.maxFee) {
        const nowStr = new Date().toLocaleTimeString('id-ID', { hour12: false });
        console.log(`[${nowStr}] Testnet fee ${curFee.toFixed(2)}x > ceiling ${opts.maxFee}x — waiting 60s for lower fees...`);
        await sleep(60_000);
        continue;
      }
    } catch {}

    console.log(`\n>>> CHANNEL #${channelsDone + 1}/${opts.channels} | Balance: ${bal.toFixed(4)} FLOP <<<`);
    const sRes = runNodeScript('spend_multiturn.mjs', [
      '--escrow', String(opts.escrow),
      '--turns', String(opts.turns),
      '--max-tokens', String(opts.maxTokens),
      '--max-fee', String(opts.maxFee),
    ], pass);

    if (sRes.status === 0) {
      channelsDone++;
      consecutiveSpendFails = 0;
      console.log(`Channel #${channelsDone} completed!`);
      if (opts.claimEvery > 0 && channelsDone % opts.claimEvery === 0 && channelsDone < opts.channels) {
        console.log(`\n[AUTO-REFILL] ${opts.claimEvery} channels settled -> claiming +10 FLOP refill...`);
        const cRes = runNodeScript('claim_async.mjs', ['--tries', String(opts.claimTries)], pass);
        if (cRes.status === 0) {
          claimsDone++;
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

  const finalBal = rpcBalance(address) ?? 0;
  const vou = await fetchJson(`${READER}/api/accounts/${address}/vouchers`);
  console.log('\n================ FARM SUMMARY ================');
  console.log(`SS58 Address   : ${address}`);
  console.log(`Channels OK    : ${channelsDone}`);
  console.log(`Refills OK     : ${claimsDone}`);
  console.log(`Final balance  : ${finalBal.toFixed(4)} FLOP`);
  if (vou) {
    const units = (vou.streams || []).reduce((a, s) => a + Number(BigInt(s.totalUnits || 0)) / 1e18, 0);
    const mints = (vou.streams || []).reduce((a, s) => a + Number(s.mints || 0), 0);
    console.log(`Total Vouchers : ${units.toFixed(6)} units (${mints} mints)`);
  }
  console.log('================================================');
}

main().then(() => process.exit(0)).catch((e) => { console.error('ERROR:', e?.message || e); process.exit(1); });