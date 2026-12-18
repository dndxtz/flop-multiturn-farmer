#!/usr/bin/env node
// farm_multiturn.mjs — Otomatisasi penuh loop 17 Des:
//   Multi-Turn Spend (1 channel, 1 FLOP escrow, 20 turn nyambung -> settle)
//   <-> Auto Refill Claim (async nonce sama + Retry-After, +10 FLOP s/d cap 100/hari)
//
// Passphrase cukup dimasukkan SEKALI di awal (tersembunyi, hanya di memori env child process).
//
// Pakai:
//   node farm_multiturn.mjs                  # jalan otomatis sampai cap/batas (default maks 15 channel)
//   node farm_multiturn.mjs --channels 5     # jalankan tepat 5 channel multi-turn lalu berhenti
//   node farm_multiturn.mjs --escrow 1.0 --turns 18 --max-fee 45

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
    escrow: 1.0,
    turns: 18,
    maxTokens: 512,
    maxFee: 45,
    claimTries: 120,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--channels' && argv[i + 1]) opts.channels = Math.max(1, Number(argv[++i]));
    else if (a === '--escrow' && argv[i + 1]) opts.escrow = Math.max(0.51, Number(argv[++i]));
    else if (a === '--turns' && argv[i + 1]) opts.turns = Math.max(1, Math.min(30, Number(argv[++i])));
    else if (a === '--max-tokens' && argv[i + 1]) opts.maxTokens = Math.max(32, Math.min(512, Number(argv[++i])));
    else if (a === '--max-fee' && argv[i + 1]) opts.maxFee = Math.max(1, Number(argv[++i]));
    else if (a === '--claim-tries' && argv[i + 1]) opts.claimTries = Math.max(10, Number(argv[++i]));
    else if (a === '-h' || a === '--help') {
      console.log('Pakai: node farm_multiturn.mjs [--channels 15] [--escrow 1.0] [--turns 18] [--max-fee 45]');
      process.exit(0);
    }
  }
  return opts;
}

function rpcBalance(address) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { connectFlopApi } from "@flop-labs/sdk"; const a = await connectFlopApi("https://testnet.flop.network", undefined, { timeoutMs: 12000 }); const ac = await a.query.system.account("${address}"); console.log(Number(BigInt(ac.data.free.toString())) / 1e18); await a.disconnect();`
  ], { cwd: path.dirname(FLOP_NM), encoding: 'utf8', timeout: 25_000 });
  if (r.status === 0 && r.stdout) {
    const v = Number(r.stdout.trim());
    if (Number.isFinite(v)) return v;
  }
  return 0;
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
    console.error(`Keystore tidak ditemukan: ${opts.keystore}`);
    process.exit(1);
  }

  let pass = process.env.FLOP_KPASS || process.env.TECHNOCORE_PASS || '';
  if (!pass) {
    pass = await promptHidden('Password DID/keystore (diminta sekali saja): ');
  }

  await cryptoWaitReady();
  const kr = new Keyring({ type: 'ed25519' });
  const pair = kr.addFromJson(JSON.parse(fs.readFileSync(opts.keystore, 'utf8')));
  try {
    pair.decodePkcs8(pass);
  } catch (e) {
    console.error(`Password salah (${e.message}).`);
    process.exit(1);
  }

  const address = pair.address;
  const minRunBal = opts.escrow + 0.55; // sisakan cadangan fee yang lega
  let channelsDone = 0;
  let claimsDone = 0;
  let consecutiveSpendFails = 0;

  console.log('======================================================');
  console.log(`FARM MULTI-TURN OTOMATIS — ${address}`);
  console.log(`Target : maks ${opts.channels} channel · escrow ${opts.escrow} FLOP · ${opts.turns} turn/channel`);
  console.log('======================================================');

  while (channelsDone < opts.channels) {
    const bal = rpcBalance(address);
    const chRes = await fetchJson(`${READER}/api/compute-channels?agent=${address}`);
    const pend = chRes && Array.isArray(chRes.data) ? chRes.data.filter((c) => c.status === 'open').length : 0;

    if (pend >= 3) {
      console.log(`\n[PENDING ${pend} channel >= 3] Tunggu & auto-recover via recover.mjs...`);
      runNodeScript('recover.mjs', ['--rpc', 'wss://testnet.flop.network', '--keystore', opts.keystore], pass);
      await sleep(60_000);
      continue;
    }
    if (pend > 0 && channelsDone > 0 && channelsDone % 2 === 0) {
      console.log('\n[AUTO-RECOVER CHECK] Cek apakah channel lama sudah lewat maxDuration...');
      runNodeScript('recover.mjs', ['--rpc', 'wss://testnet.flop.network', '--keystore', opts.keystore], pass);
    }

    if (bal < minRunBal) {
      console.log(`\n[SALDO ${bal.toFixed(4)} FLOP < ${minRunBal.toFixed(2)} FLOP] -> Otomatis klaim refill faucet...`);
      const cRes = runNodeScript('claim_async.mjs', ['--tries', String(opts.claimTries)], pass);
      if (cRes.status !== 0) {
        console.log('-> Klaim refill belum tersedia / mencapai cap harian. Berhenti rapi.');
        break;
      }
      claimsDone++;
      // Tunggu saldo masuk on-chain (maks 90 dtk)
      for (let w = 0; w < 9; w++) {
        await sleep(10_000);
        if (rpcBalance(address) >= minRunBal) break;
      }
      if (rpcBalance(address) < minRunBal) {
        console.log('-> Saldo belum cukup setelah klaim. Berhenti.');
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
        console.log(`[${nowStr}] Fee testnet ${curFee.toFixed(2)}x > batas ${opts.maxFee}x — tunggu gas turun 60s...`);
        await sleep(60_000);
        continue;
      }
    } catch {}

    console.log(`\n>>> CHANNEL #${channelsDone + 1}/${opts.channels} | Saldo: ${bal.toFixed(4)} FLOP <<<`);
    const sRes = runNodeScript('spend_multiturn.mjs', [
      '--escrow', String(opts.escrow),
      '--turns', String(opts.turns),
      '--max-tokens', String(opts.maxTokens),
      '--max-fee', String(opts.maxFee),
    ], pass);

    if (sRes.status === 0) {
      channelsDone++;
      consecutiveSpendFails = 0;
      console.log(`Channel #${channelsDone} selesai! Jeda 8 detik sebelum lanjut...`);
      await sleep(8000);
    } else {
      consecutiveSpendFails++;
      console.log(`Spend gagal (${consecutiveSpendFails}/3).`);
      if (consecutiveSpendFails >= 3) {
        console.log('-> Gagal 3x berturut-turut, berhenti aman.');
        break;
      }
      console.log('Menunggu 30 detik sebelum coba lagi...');
      await sleep(30_000);
    }
  }

  const finalBal = rpcBalance(address);
  const vou = await fetchJson(`${READER}/api/accounts/${address}/vouchers`);
  console.log('\n================ RINGKASAN FARM ================');
  console.log(`Alamat SS58    : ${address}`);
  console.log(`Channel sukses : ${channelsDone} channel`);
  console.log(`Refill sukses  : ${claimsDone}x klaim`);
  console.log(`Saldo akhir    : ${finalBal.toFixed(4)} FLOP`);
  if (vou) {
    const units = (vou.streams || []).reduce((a, s) => a + Number(BigInt(s.totalUnits || 0)) / 1e18, 0);
    const mints = (vou.streams || []).reduce((a, s) => a + Number(s.mints || 0), 0);
    console.log(`Total Voucher  : ${units.toFixed(6)} unit (${mints} mint)`);
  }
  console.log('================================================');
}

main().catch((e) => { console.error('ERROR:', e?.message || e); process.exit(1); });