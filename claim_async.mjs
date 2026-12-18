#!/usr/bin/env node
// claim_async.mjs — Async auto-retry Testnet FLOP faucet claimer (nol dependency, Node >= 18).
// Pola aman:
//   * Passphrase TIDAK pernah lewat argumen CLI (baca dari --passphrase-file, env TECHNOCORE_PASS, atau prompt tersembunyi).
//   * Cek /chain (verifikasi network=testnet + genesisHash) sebelum signing.
//   * 503 faucet_busy -> retry dengan NONCE SAMA sesuai header Retry-After server (~30 dtk).
//   * 429 Cloudflare / ip_cooldown / agent_spend_missing -> STOP segera (tidak memperparah throttle).
//   * Tampilkan ringkasan saldo sebelum & sesudah + jumlah percobaan.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FAUCET = 'https://faucet.flop.network';
const RPC = 'https://testnet.flop.network';
const READERS = ['https://testnet-reader.flop.network', 'https://testnet.flopscan.io'];
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const ACCOUNT_STORAGE_PREFIX = '0x26aa394eea5630e07c48ae0c9558cef7b99d880ec681799c0cf30e8886371da9';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function b58Encode(buf) {
  let n = BigInt('0x' + (buf.length ? buf.toString('hex') : '0'));
  let out = '';
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  let zeros = 0;
  while (zeros < buf.length && buf[zeros] === 0) zeros++;
  return '1'.repeat(zeros) + out;
}

function blake2b(data, outLen) {
  return crypto.createHash('blake2b512').update(data).digest().subarray(0, outLen);
}

function ss58FromPub32(pub32) {
  const payload = Buffer.concat([Buffer.from([42]), pub32]);
  const checksum = blake2b(Buffer.concat([Buffer.from('SS58PRE'), payload]), 2);
  return b58Encode(Buffer.concat([payload, checksum]));
}

function accountStorageKey(pub32) {
  const digest = blake2b(pub32, 16);
  return ACCOUNT_STORAGE_PREFIX + digest.toString('hex') + pub32.toString('hex');
}

async function httpJson(url, body, timeoutMs = 30_000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined
        ? { accept: 'application/json', 'user-agent': 'technocore-claim-async/1.0' }
        : { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'technocore-claim-async/1.0' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text.slice(0, 240) }; }
    return { status: res.status, json, headers: res.headers };
  } catch (e) {
    return { status: 0, json: { error: String(e?.message || e) }, headers: new Headers() };
  } finally {
    clearTimeout(timer);
  }
}

async function rpcBalance(address) {
  try {
    const r = await readerGet(`/api/accounts/${address}`);
    if (r && r.balance !== undefined) return Number(BigInt(r.balance)) / 1e18;
  } catch {}
  return 0;
}

async function readerGet(apiPath) {
  for (const base of READERS) {
    const r = await httpJson(base + apiPath, undefined, 15_000);
    if (r.status === 200 && !r.json.error) return r.json;
  }
  return null;
}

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
    key: path.join(os.homedir(), '.technocore', 'identity.pem'),
    passphraseFile: null,
    maxTries: Number(process.env.FLOP_TRIES || 40),
    defaultWaitSec: Number(process.env.FLOP_WAIT_SEC || 30),
    statusOnly: false,
    nonce: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--key' && argv[i + 1]) opts.key = argv[++i].replace(/^~/, os.homedir());
    else if (a === '--passphrase-file' && argv[i + 1]) opts.passphraseFile = argv[++i].replace(/^~/, os.homedir());
    else if (a === '--tries' && argv[i + 1]) opts.maxTries = Math.max(1, Number(argv[++i]));
    else if (a === '--nonce' && argv[i + 1]) opts.nonce = String(argv[++i]);
    else if (a === '--status') opts.statusOnly = true;
    else if (a === '-h' || a === '--help') {
      console.log('Pakai: node claim_async.mjs [--key PATH] [--passphrase-file PATH] [--tries N] [--nonce N] [--status]');
      process.exit(0);
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(opts.key)) {
    console.error(`Identity tidak ditemukan: ${opts.key}\nJalankan init dulu: node init_did.mjs`);
    process.exit(1);
  }

  let pass = process.env.TECHNOCORE_PASS || '';
  if (!pass && opts.passphraseFile) {
    pass = fs.readFileSync(opts.passphraseFile, 'utf8').replace(/\r?\n$/, '');
  }
  if (!pass) {
    pass = await promptHidden(`Passphrase untuk ${opts.key}: `);
  }

  let priv;
  try {
    priv = crypto.createPrivateKey({ key: fs.readFileSync(opts.key), passphrase: pass, format: 'pem' });
  } catch (e) {
    console.error(`Gagal decrypt identity (${e.code || e.message}) — cek passphrase kamu.`);
    process.exit(1);
  }

  const spki = crypto.createPublicKey(priv).export({ type: 'spki', format: 'der' });
  const pub32 = spki.subarray(spki.length - 32);
  const address = ss58FromPub32(pub32);

  const [balBefore, chainRes, limRes, spend] = await Promise.all([
    rpcBalance(address),
    httpJson(`${FAUCET}/chain`),
    httpJson(`${FAUCET}/limits`),
    readerGet(`/api/accounts/${address}/inference-spend`),
  ]);

  if (chainRes.status !== 200 || chainRes.json.network !== 'testnet' || !chainRes.json.genesisHash) {
    console.error(`Gagal verifikasi /chain testnet (HTTP ${chainRes.status}, network=${chainRes.json?.network}). Berhenti demi keamanan.`);
    process.exit(1);
  }

  const genesis = chainRes.json.genesisHash;
  const f = limRes.json?.faucet || {};
  console.log(`Alamat SS58    : ${address}`);
  console.log(`Saldo sebelum  : ${balBefore.toFixed(4)} FLOP`);
  console.log(`Faucet         : status=${f.status ?? '?'} · pending=${f.pendingGrants ?? '?'}`);
  if (spend) {
    const spentFlop = Number(BigInt(spend.totalSpentRaw || 0)) / 1e18;
    console.log(`Spend settled  : ${spentFlop.toFixed(4)} FLOP (${spend.settledChannels}/${spend.channelCount} channel)`);
  }

  if (opts.statusOnly) {
    console.log('\n(--status: tidak mengirim klaim)');
    return;
  }

  // Jika faucet sedang low_balance / belum open, pantau GET /limits tiap 60 dtk (aman, bukan spam POST)
  let waitLow = 0;
  let curStatus = f.status;
  while (curStatus && curStatus !== 'open') {
    waitLow++;
    const nowStr = new Date().toLocaleTimeString('id-ID', { hour12: false });
    console.log(`[${nowStr}] Faucet sedang ${curStatus} (tunggu refill, cek #${waitLow}) — cek ulang /limits 60s lagi...`);
    await sleep(60_000);
    const l2 = await httpJson(`${FAUCET}/limits`);
    curStatus = l2.json?.faucet?.status || curStatus;
  }
  if (waitLow > 0) console.log('Faucet sudah OPEN! Langsung klaim sekarang...');

  const nonce = opts.nonce || String(Date.now());
  const msg = Buffer.from(`flop-faucet-agent/v1|${genesis}|${address}|${nonce}`, 'utf8');
  const signature = '0x' + crypto.sign(null, msg, priv).toString('hex');
  const payload = { address, nonce, signature };

  console.log(`\nMulai klaim async: nonce=${nonce} (maks ${opts.maxTries} percobaan, nonce SAMA di tiap retry 503)`);
  const startedAt = Date.now();
  let busyCount = 0;

  for (let attempt = 1; attempt <= opts.maxTries; attempt++) {
    const r = await httpJson(`${FAUCET}/v1/testnet/agent-claims`, payload, 45_000);
    const reason = String(r.json.reason || r.json.error || `http_${r.status}`);

    if (r.json.success || r.json.txHash || r.json.amount) {
      const elapsedMin = ((Date.now() - startedAt) / 60000).toFixed(1);
      console.log(`\nKLAIM BERHASIL! +${r.json.amount ?? '?'} FLOP  tx=${r.json.txHash ?? '-'}`);
      await sleep(8000);
      const balAfter = await rpcBalance(address).catch(() => balBefore);
      console.log('------------------------------------------------');
      console.log(`Saldo sebelum  : ${balBefore.toFixed(4)} FLOP`);
      console.log(`Saldo sekarang : ${balAfter.toFixed(4)} FLOP (estimasi +${r.json.amount ?? '?'} FLOP)`);
      console.log(`Percobaan      : ${busyCount}x 503 faucet_busy dalam ~${elapsedMin} menit (total ${attempt} req)`);
      console.log(`Nonce          : ${nonce}`);
      console.log('------------------------------------------------');
      return;
    }

    if (r.status === 429) {
      const ra = Number(r.headers.get('retry-after') || 0);
      console.error(`STOP [429 Cloudflare]: Retry-After ${ra || '?'}s. Jangan retry — tunggu sampai cooldown selesai.`);
      process.exit(1);
    }

    const isBusy = r.status === 503 && /busy|queue/i.test(reason + JSON.stringify(r.json));
    if (isBusy) {
      busyCount++;
      const ra = Number(r.headers.get('retry-after') || r.json.retryAfterSeconds || 0);
      const waitSec = ra > 0 ? ra : opts.defaultWaitSec;
      const waitMs = Math.max(3000, waitSec * 1000 + 500 + Math.random() * 2000);
      console.log(`[${attempt}/${opts.maxTries}] 503 faucet_busy — tunggu ${(waitMs / 1000).toFixed(1)}s` +
        (ra > 0 ? ` (Retry-After ${ra}s)` : ' (default)') + ' lalu ulang nonce SAMA...');
      if (attempt < opts.maxTries) {
        await sleep(waitMs);
        continue;
      }
      console.error(`Batas ${opts.maxTries} percobaan tercapai. Jalankan ulang nanti dengan --nonce ${nonce}.`);
      process.exit(1);
    }

    if (r.status === 0) {
      console.log(`[${attempt}/${opts.maxTries}] Network timeout (${reason}) — tunggu 15s lalu cek ulang nonce SAMA...`);
      if (attempt < opts.maxTries) { await sleep(15_000); continue; }
    }

    console.error(`DITOLAK (HTTP ${r.status}): ${reason}`);
    if (/cooldown/i.test(reason)) console.error('-> Tunggu 24 jam (atau ganti IP). Jangan retry.');
    else if (/spend/i.test(reason)) console.error('-> Spend dulu min 0.5 FLOP settled (node spend_multiturn.mjs), baru klaim lagi.');
    process.exit(1);
  }
}

main().catch((e) => { console.error('FATAL:', e?.message || e); process.exit(1); });