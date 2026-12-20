#!/usr/bin/env node
// spend_multiturn.mjs — Turbo G_n multi-turn compute channel (1 channel, up to 25 chained long-context turns, 0.55 FLOP escrow)
// Built for FLOP Testnet G_n-metered voucher rules: high-cap miners + dense initial context maximize verified compute per FLOP.

//
// Usage:
//   node spend_multiturn.mjs                     # 1 channel, 0.55 FLOP escrow, up to 25 chained turns
//   node spend_multiturn.mjs --escrow 0.55 --turns 25 --max-tokens 16
//   node spend_multiturn.mjs --max-fee 45        # max fee multiplier ceiling (default 45x)

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __here = path.dirname(fileURLToPath(import.meta.url));
const FLOP_NM = fs.existsSync(path.join(__here, 'node_modules', '@flop-labs', 'sdk'))
  ? path.join(__here, 'node_modules')
  : path.join(os.homedir(), '.flop', 'node_modules');
const loadMod = (rel) => import(pathToFileURL(path.join(FLOP_NM, rel)).href);

const sdk = await loadMod('@flop-labs/sdk/dist/index.js');
const ccDirect = await loadMod('@flop-labs/sdk/dist/compute-channel/direct-session.js');
const ccCrypto = await loadMod('@flop-labs/sdk/dist/compute-channel/crypto.js');
const ccOffers = await loadMod('@flop-labs/sdk/dist/compute-channel/offers.js');
const ccSession = await loadMod('@flop-labs/sdk/dist/compute-channel/session.js');
const ccProto = await loadMod('@flop-labs/sdk/dist/compute-channel/protocol.js');
const ccHttp = await loadMod('@flop-labs/sdk/dist/compute-channel/transport-http.js');
const ccTranscript = await loadMod('@flop-labs/sdk/dist/compute-channel/transcript.js');
const ccChainRt = await loadMod('@flop-labs/sdk/dist/compute-channel/direct-session-chain.js');
const ccChat = await loadMod('@flop-labs/sdk/dist/compute-channel/direct-chat.js');
const ccFee = await loadMod('@flop-labs/sdk/dist/compute-channel/fee-guard.js');
const keyringMod = await loadMod('@polkadot/keyring/index.js');
const utilCrypto = await loadMod('@polkadot/util-crypto/index.js');
const utilMod = await loadMod('@polkadot/util/index.js');

const { connectFlopApi } = sdk;
const { sameSessionAccount } = ccDirect;
const { SessionKey, ready: cryptoReady } = ccCrypto;
const { signOfferAcceptance } = ccOffers;
const { ChannelSession } = ccSession;
const { STRUCTURED_CHAT_TURN_VERSION, encodeChatTurnEnvelope, u8aEq } = ccProto;
const { decodeTextTurnOutput } = ccHttp;
const { forceSettlePayable } = ccTranscript;
const { createDirectSessionRuntime } = ccChainRt;
const { renderDirectChat } = ccChat;
const { assertFeeMultiplierWithin } = ccFee;
const Keyring = keyringMod.Keyring || keyringMod.default?.Keyring;
const { cryptoWaitReady, randomAsU8a, decodeAddress } = utilCrypto;
const { u8aToHex } = utilMod;

const RPCS = ['wss://testnet.flop.network'];
const FLOPMESH_MINERS = 'https://flopmesh.com/api/miners';
const INDEXER_URL = 'https://flopmesh.com';
const READER = 'https://testnet-reader.flop.network';
const BLACKLIST = new Set(['5eeojaplt8ckftq66ebeuuuwtw7mdt9hflszx1kc6ac9tgtp']);
const BAN_CACHE_PATH = path.join(os.homedir(), '.flop', 'miner-bans.json');

function loadBannedMiners() {
  try {
    if (!fs.existsSync(BAN_CACHE_PATH)) return new Set();
    const j = JSON.parse(fs.readFileSync(BAN_CACHE_PATH, 'utf8'));
    const now = Date.now();
    return new Set(Object.entries(j || {}).filter(([, exp]) => Number(exp) > now).map(([k]) => k.toLowerCase()));
  } catch { return new Set(); }
}

function banMiner(addr, minutes = 60) {
  try {
    const dirPath = path.dirname(BAN_CACHE_PATH);
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    let j = {};
    try { if (fs.existsSync(BAN_CACHE_PATH)) j = JSON.parse(fs.readFileSync(BAN_CACHE_PATH, 'utf8')) || {}; } catch {}
    const now = Date.now();
    for (const [k, exp] of Object.entries(j)) { if (Number(exp) <= now) delete j[k]; }
    j[String(addr).toLowerCase()] = now + minutes * 60 * 1000;
    fs.writeFileSync(BAN_CACHE_PATH, JSON.stringify(j, null, 2) + '\n', { mode: 0o600 });
  } catch {}
}

// Dense ~24,000-token technical dossier for Long-Input / Short-Output (/no_think) Turbo G_n mode.
// Prefill is 50-100x faster than decode on GPU while metering the same ~30 G_n/token on qwen/qwen3-14b.
const BASE_SPEC_SECTIONS = [
  'Section 1 (Network Topology & Identity): A decentralized verifiable AI inference marketplace connects autonomous Agents, GPU Miners, and Validators over a Substrate-based settlement layer. Each Agent holds an Ed25519 DID (did:key) deterministically mapped to an SS58 account. Miners register calibrated hardware profiles (measured GFLOPS/sec burst caps, model hashes, precision BF16/FP16/FP8, decode policy hashes) and publish signed session offers to a public offer mailbox.',
  'Section 2 (Channel Lifecycle & Offer Discovery): Agents discover signed miner offers from the mailbox, cross-reference live load, free capacity slots, latency, maxDuration, and calibrated burst caps, verify usedOfferNonces and minerCalibrated on-chain (zero gas), ping HTTPS reachability, and submit openChannelWithOffer. Once Open, the Agent authenticates with a signed x-flop-session-challenge header, calls /session/open, and streams verified turns to /session/turn.',
  'Section 3 (Receipts, Acknowledgements & Checkpoints): Each /session/turn returns a cryptographically signed TurnReceipt containing output tokens, metered G_n, and a cumulative Merkle root over the transcript. The Agent verifies modelHash, measuredRoot, and decodePolicyHash locally, then posts a signed TurnAck and co-signed checkpoint (finalRoot, aggregateGn, payable) enforcing the MaxUnackedGn fence.',
  'Section 4 (Transformer Metering & Prefill Efficiency): Work is metered in G_n units reflecting prefill plus autoregressive decode across the full context (~30 G_n/token for 14B models). Because GPU prefill is compute-bound and 50x-100x faster than memory-bandwidth-bound autoregressive decode, pairing a dense ~24,000-token input specification with /no_think and 16-token completions achieves ~720,000 G_n per turn in seconds while staying safely below the 32,768-token model window.',
  'Section 5 (TOPLOC Commitments & Cooperative Close): Before /session/close, the Agent waits until finalized on-chain allowance (min(snapshotCap, currentCap) * elapsedBlocks) >= aggregateGn, refreshes x-flop-session-challenge, and submits the final close claim. The miner uploads TOPLOC activation commitments and DA transcript evidence, then settles on-chain (85% miner, 15% audit/validator pools). Clients operate in 100% cooperative-close mode and never force-settle.',
  'Section 6 (Economics, Vouchers & Recovery): Agent Vouchers equal min(escrow, aggregateGn * fixedPrice) (~50M G_n = 1.0 voucher). Compact 0.55 FLOP escrows satisfy the >= 0.425 FLOP net miner payout threshold for +10 FLOP faucet refills while minimizing locked capital. Expired open channels are recovered via permissionless computeChannel.timeout protected by an anti-loss gas guard (skip when timeout fee >= escrow).',
];

function buildLongContextDossier() {
  const blocks = ['VERIFIABLE COMPUTE PROTOCOL SPECIFICATION & TELEMETRY ARCHIVE (v5.0 LONG-INPUT /NO_THINK):'];
  // 28 structured domain appendices (~24,000 tokens total, safely under 32,768 across 25+ turns)
  for (let i = 1; i <= 36; i++) {
    const sec = BASE_SPEC_SECTIONS[(i - 1) % BASE_SPEC_SECTIONS.length];
    blocks.push(
      `Appendix A-${String(i).padStart(2, '0')} [Epoch ${1600 + i} Audit Record · Node Cluster C-${(i % 7) + 1} · Profile P${(i % 4) + 1}]: ${sec} ` +
      `Operational telemetry for cluster C-${(i % 7) + 1} recorded burst cap ${140000 + i * 1120} GFLOPS/s, ${1200 + (i % 4) * 600}-block SLA window, ` +
      `mean prefill latency ${1800 + (i * 73) % 900}ms, decode throughput ${58 + (i % 19)} tok/s, zero TOPLOC spot-check mismatches across ${400 + i * 17} finalized settlements, ` +
      `and invariant verification hash 0x${(i * 2654435761).toString(16).padStart(8, '0')}${(i * 1597334677).toString(16).padStart(8, '0')}. ` +
      `State transition trace confirms Conservation (escrow == minerPaid + auditPool + refund), Monotonicity (aggregateGn[k] > aggregateGn[k-1]), ` +
      `Allowance (aggregateGn <= min(snapshotCap, currentCap) * elapsedBlocks), and Liveness (timeout callable after openedAt + maxDuration).`
    );
  }
  return blocks.join('\n\n');
}

const INITIAL_CONTEXT = buildLongContextDossier();

const PROMPTS = [
  INITIAL_CONTEXT + '\n\n/no_think Confirm receipt of Appendices A-01 through A-36 and state the cluster ID of Appendix A-01 in 1 short sentence.',
  '/no_think State the epoch number and burst cap recorded in Appendix A-02 in 1 short sentence.',
  '/no_think State the SLA window and invariant verification status of Appendix A-03 in 1 short sentence.',
  '/no_think State the prefill latency and cluster ID of Appendix A-04 in 1 short sentence.',
  '/no_think State the decode throughput and settlement count of Appendix A-05 in 1 short sentence.',
  '/no_think State the epoch number and profile ID of Appendix A-06 in 1 short sentence.',
  '/no_think Confirm the Conservation invariant from Appendix A-07 in 1 short sentence.',
  '/no_think Confirm the Monotonicity invariant from Appendix A-08 in 1 short sentence.',
  '/no_think Confirm the Allowance invariant from Appendix A-09 in 1 short sentence.',
  '/no_think Confirm the Liveness invariant from Appendix A-10 in 1 short sentence.',
  '/no_think State the cluster ID and burst cap of Appendix A-11 in 1 short sentence.',
  '/no_think State the epoch number and SLA window of Appendix A-12 in 1 short sentence.',
  '/no_think State the decode throughput of Appendix A-13 in 1 short sentence.',
  '/no_think State the settlement count of Appendix A-14 in 1 short sentence.',
  '/no_think State the profile ID of Appendix A-15 in 1 short sentence.',
  '/no_think State the prefill latency of Appendix A-16 in 1 short sentence.',
  '/no_think State the burst cap of Appendix A-17 in 1 short sentence.',
  '/no_think State the epoch number of Appendix A-18 in 1 short sentence.',
  '/no_think State the cluster ID of Appendix A-19 in 1 short sentence.',
  '/no_think State the SLA window of Appendix A-20 in 1 short sentence.',
  '/no_think State the decode throughput of Appendix A-21 in 1 short sentence.',
  '/no_think State the settlement count of Appendix A-22 in 1 short sentence.',
  '/no_think State the profile ID of Appendix A-23 in 1 short sentence.',
  '/no_think State the prefill latency of Appendix A-24 in 1 short sentence.',
  '/no_think State the burst cap of Appendix A-25 in 1 short sentence.',
  '/no_think State the epoch number of Appendix A-26 in 1 short sentence.',
  '/no_think State the cluster ID of Appendix A-27 in 1 short sentence.',
  '/no_think State the final summary status of Appendix A-36 in 1 short sentence.',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const numArg = (v, fallback) => { const s = String(v ?? '').trim(); if (!s) return fallback; const n = Number(s); return Number.isFinite(n) ? n : fallback; };

function isSafeEndpoint(raw) {
  try {
    const u = new URL(String(raw || ''));
    if (u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!h || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return false;
    if (h === '::1' || h === '0.0.0.0' || /^fe80:/i.test(h) || /^f[cd][0-9a-f]{2}:/i.test(h)) return false;
    if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return false;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return false;
    if (/^::ffff:/i.test(h) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h)) return false;
    return true;
  } catch {
    return false;
  }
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
    keystore: path.join(os.homedir(), '.flop', 'keystore.json'),
    escrow: 0.55,
    turns: 25,
    maxTokens: 16,
    maxDuration: 900,
    maxFee: 45,
    miner: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--keystore' && argv[i + 1]) opts.keystore = argv[++i].replace(/^~/, os.homedir());
    else if (a === '--escrow' && argv[i + 1]) opts.escrow = Math.max(0.51, numArg(argv[++i], opts.escrow));
    else if (a === '--turns' && argv[i + 1]) opts.turns = Math.max(1, Math.min(40, Math.floor(numArg(argv[++i], opts.turns))));
    else if (a === '--max-tokens' && argv[i + 1]) opts.maxTokens = Math.max(8, Math.min(1024, Math.floor(numArg(argv[++i], opts.maxTokens))));
    else if (a === '--max-duration' && argv[i + 1]) opts.maxDuration = Math.max(180, Math.floor(numArg(argv[++i], opts.maxDuration)));
    else if (a === '--max-fee' && argv[i + 1]) opts.maxFee = Math.max(1, numArg(argv[++i], opts.maxFee));
    else if (a === '--miner' && argv[i + 1]) opts.miner = argv[++i];
    else if (a === '-h' || a === '--help') {
      console.log('Usage: node spend_multiturn.mjs [--escrow 0.55] [--turns 25] [--max-tokens 16] [--max-fee 45]');
      process.exit(0);
    }
  }
  return opts;
}

async function fetchJson(url, timeoutMs = 20_000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'technocore-multiturn/1.0' }, signal: ctrl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

async function discoverMiners(maxEscrow = 0.55) {
  const j = await fetchJson(FLOPMESH_MINERS);
  const banned = loadBannedMiners();
  const rows = (j.data || []).filter((m) =>
    m.miner && isSafeEndpoint(m.endpoint) && m.ready && !m.gasPaused &&
    !m.calibrationBlocked && !m.calibration_blocked &&
    m.capacity_fits !== false &&
    !BLACKLIST.has(String(m.miner).toLowerCase()) &&
    !banned.has(String(m.miner).toLowerCase()) &&
    Number(m.capacity_free_slots || 0) >= 2 &&
    Number(m.waiting || 0) === 0 &&
    Number(m.minEscrowFlop || 0) >= 0.05 && Number(m.minEscrowFlop || 0) <= maxEscrow
  );
  // Prioritaskan miner dengan slot kosong terbanyak & load paling ringan, lalu latency rendah
  // Avoid overloaded miners (load > 15) when lighter miners are available
  const light = rows.filter((m) => Number(m.in_progress || 0) <= 15);
  const pool = light.length >= 3 ? light : rows;
  pool.sort((a, b) => {
    const aCap = Number(a.cap_gflops || 0);
    const bCap = Number(b.cap_gflops || 0);
    const aHigh = (aCap >= 140_000 && Number(a.in_progress || 0) <= 12 && Number(a.capacity_free_slots || 0) >= 3) ? 1 : 0;
    const bHigh = (bCap >= 140_000 && Number(b.in_progress || 0) <= 12 && Number(b.capacity_free_slots || 0) >= 3) ? 1 : 0;
    if (bHigh !== aHigh) return bHigh - aHigh;
    const durDiff = Number(b.maxDurationSeconds || 0) - Number(a.maxDurationSeconds || 0);
    if (Math.abs(durDiff) >= 600) return durDiff;
    const capBucketDiff = Math.floor(bCap / 20_000) - Math.floor(aCap / 20_000);
    if (capBucketDiff !== 0) return capBucketDiff;
    return (Number(a.in_progress || 0) - Number(b.in_progress || 0)) ||
      (Number(b.capacity_free_slots || 0) - Number(a.capacity_free_slots || 0)) ||
      (Number(a.latencyMs || 1e9) - Number(b.latencyMs || 1e9));
  });
  return pool;
}

async function connectWithRetry() {
  for (let i = 1; i <= 3; i++) {
    for (const ep of RPCS) {
      try {
        const api = await connectFlopApi(ep, undefined, { timeoutMs: 20_000 });
        console.log(`Connected to   : ${ep}`);
        return api;
      } catch (e) {
        console.log(`   RPC ${ep} (${i}/3) failed: ${String(e.message).slice(0, 70)}`);
      }
    }
    await sleep(4000);
  }
  throw new Error('Unable to connect to testnet RPC');
}

async function getFreeBalance(api, address) {
  const acct = await api.query.system.account(address);
  return Number(BigInt(acct.data.free.toString())) / 1e18;
}

async function runMultiTurnChannel(api, pair, target, opts) {
  const maxFlop = BigInt(Math.round(opts.escrow * 1e6)) * (10n ** 12n);
  const maxFeeRaw = BigInt(Math.round(opts.maxFee)) * (10n ** 18n);

  let liveApi = api;
  const makeRt = (curApi) => createDirectSessionRuntime({
    api: curApi,
    signer: pair,
    miner: target.miner,
    model: target.model,
    endpoint: target.endpoint,
    maxFlop,
    maxTokens: opts.maxTokens,
    maxDurationSeconds: opts.maxDuration,
    via: 'offer',
    indexerUrl: INDEXER_URL,
    maxFeeMultiplierRaw: maxFeeRaw,
  });
  let rt = await makeRt(liveApi);

  const identity = await rt.resolveIdentity();
  const structuredOnly = await rt.structuredChatOnly(identity);
  const wireVersion = structuredOnly ? STRUCTURED_CHAT_TURN_VERSION : 'flop.chat-turn.v1';
  const rendered = wireVersion === STRUCTURED_CHAT_TURN_VERSION;

  const seed = randomAsU8a(32);
  const key = SessionKey.fromSeed(seed);
  const offers = (await rt.offers(identity)).filter(({ offer }) =>
    !offer.forward &&
    sameSessionAccount(offer.miner, target.miner) &&
    u8aEq(offer.modelHash, identity.modelHash) &&
    offer.precision === identity.precision &&
    offer.minEscrow <= maxFlop &&
    offer.maxDuration >= rt.maxDuration
  );
  // Prefer newest offers (highest expiry) and check usedOfferNonces on-chain (free, 0 gas)
  offers.sort((a, b) => (b.offer.expiry > a.offer.expiry ? 1 : b.offer.expiry < a.offer.expiry ? -1 : 0));
  let signed = null;
  for (const cand of offers) {
    let used = false;
    try {
      if (api.query.computeChannel?.usedOfferNonces) {
        const res = await api.query.computeChannel.usedOfferNonces(target.miner, cand.offer.nonce);
        used = Boolean(res && !res.isEmpty && res.toJSON());
      }
    } catch {}
    if (!used) { signed = cand; break; }
  }
  if (!signed) {
    throw new Error('Miner has no matching live signed offer for this escrow/duration');
  }

  const accepted = {
    agent: rt.agentAddress,
    offer: signed.offer,
    measuredRoot: identity.measuredRoot,
    decodePolicyHash: identity.decodePolicyHash,
    agentKey: key.publicKey,
    escrow: maxFlop,
  };
  const openParams = {
    ...accepted,
    minerSignature: signed.minerSignature,
    agentSignature: signOfferAcceptance(rt.genesisHash, accepted, key),
  };

  // Check miner calibration on-chain first (free, 0 gas) — skip cap=0 / calibrationBlocked miners
  if (!await rt.minerCalibrated()) {
    throw new Error('Miner calibration inactive / cap=0 (skipped before channel open)');
  }
  assertFeeMultiplierWithin(await rt.nextFeeMultiplier?.(), maxFeeRaw, 'multi-turn open');

  console.log('Opening 1 compute channel on-chain...');
  const openedTx = await rt.chain.openChannelWithOffer(openParams);
  const channelId = openedTx.channelId;
  console.log(`Channel opened : ${u8aToHex(channelId)}`);
  try {

  let opened;
  let remainingBlocks;
  for (let w = 0; w < 40; w++) {
    const { block, channel } = await rt.snapshot(channelId);
    if (channel && channel.state === 'Open') {
      opened = channel;
      remainingBlocks = opened.openedAt + opened.maxDuration - block;
      break;
    }
    await rt.pause();
  }
  if (!opened) throw new Error('Channel did not reach Open state at finalized head');

  const info = await rt.info(channelId, key);
  if (!info.isReady || !info.modelIdentity) {
    throw new Error('Miner /session/info not ready after channel open');
  }

  const transport = rt.transport(channelId, key, remainingBlocks);
  const session = ChannelSession.fromOpenChannel({
    chain: rt.chain,
    transport,
    enclaveKey: opened.enclaveKey,
    agentKey: key,
    measuredRoot: identity.measuredRoot,
    modelIdentity: info.modelIdentity,
    maxUnackedGn: info.maxUnackedGn,
    basePerTurn: rt.basePerTurn,
  }, {
    channelId,
    decodePolicyHash: identity.decodePolicyHash,
    escrow: maxFlop,
    pricePerGn: opened.pricePerGn,
  });

  await rt.open(channelId, key);

  const messages = [];
  let turnsOk = 0;
  let totalGn = 0n;
  let lastTurnTokens = 0;

  for (let t = 0; t < opts.turns; t++) {
    const userPrompt = PROMPTS[t % PROMPTS.length];
    messages.push({ role: 'user', content: userPrompt });

    // Pre-turn cap allowance brake: ensure next turn will not exceed 75% of miner maxDuration (capped at 1200 blocks)
    const snapCapPre = opened.snapshotCap ?? 0n;
    if (turnsOk >= 1 && snapCapPre > 0n) {
      const maxSafeBlk = opened.maxDuration ? (BigInt(opened.maxDuration) * 3n) / 4n : 1200n;
      const capBlocks = maxSafeBlk < 1200n ? maxSafeBlk : 1200n;
      const avgGnPerTurn = totalGn / BigInt(turnsOk);
      if (totalGn + avgGnPerTurn > snapCapPre * capBlocks) {
        messages.pop();
        console.log(`  -> Pre-turn cap target reached (next ~${avgGnPerTurn} G_n would exceed ${snapCapPre}/blk x ${capBlocks} blk) — proceeding to settle!`);
        break;
      }
    }

    // Exact context-window safety brake: track metered tokens (receipt.gN / 30) safely below 32,768
    const estPromptTokens = Math.ceil(messages.reduce((acc, m) => acc + String(m.content || '').length, 0) / 4.0);
    const nextProjTokens = Math.max(estPromptTokens, lastTurnTokens) + opts.maxTokens + 300;
    if (turnsOk >= 1 && nextProjTokens >= 31_200) {
      messages.pop();
      console.log(`  -> Exact context safety brake (~${Math.max(estPromptTokens, lastTurnTokens)} prompt + ${opts.maxTokens} output approaching 32.7k limit) — proceeding to settle!`);
      break;
    }

    const req = {
      version: wireVersion,
      model: target.model,
      messages: [...messages],
      max_tokens: opts.maxTokens,
    };
    encodeChatTurnEnvelope(req);

    let receipt = null;
    let stopAll = false;
    for (let retry = 1; retry <= 4; retry++) {
      try {
        receipt = await session.chatTurn(req, (turn) => {
          const nextPayable = forceSettlePayable(rt.basePerTurn, turnsOk + 1, totalGn + turn.gN, opened.pricePerGn);
          if (nextPayable > maxFlop) {
            throw new Error(`TARIFF_LIMIT: payable ${(Number(nextPayable) / 1e18).toFixed(4)} > escrow ${opts.escrow}`);
          }
          if (rendered) renderDirectChat(turn, req);
        });
        break;
      } catch (turnErr) {
        const m = String(turnErr?.message || turnErr);
        const isUnknownChan = /unknown channel|session\/open/i.test(m);
        const isAuthExpired = /401|unauthorized/i.test(m);
        const isTransient = isUnknownChan || isAuthExpired || /500|502|503|429|Pre-lock|queue|AbortError|timeout|ECONNRESET|fetch failed|ETIMEDOUT|EAI_AGAIN|socket|network/i.test(m);
        if (isTransient && retry < 4) {
          console.log(`  [Turn #${t + 1} retry ${retry}/3] ${isUnknownChan ? 'Re-open /session/open...' : 'Miner momentarily busy'} — waiting 6s before retry...`);
          await sleep(6000);
          if (isAuthExpired) { try { await rt.info(channelId, key); } catch {} }
          if (isUnknownChan) { try { await rt.open(channelId, key); } catch {} }
          continue;
        }
        messages.pop();
        if (/TARIFF_LIMIT|exceeds escrow|TURN_TOO_LARGE|context length|too many tokens|maximum context/i.test(m)) {
          console.log(`  -> Stopped at turn ${turnsOk}: ${m.slice(0, 120)}. Proceeding to settle!`);
          stopAll = true;
          break;
        }
        if (turnsOk >= 1) {
          console.log(`  -> Turn #${t + 1} failed after ${retry}x (${m.slice(0, 120)}), keeping ${turnsOk} verified turns — proceeding to settle!`);
          stopAll = true;
          break;
        }
        throw turnErr;
      }
    }
    if (stopAll || !receipt) break;

    const replyText = rendered
      ? renderDirectChat(receipt, req).content
      : new TextDecoder().decode(decodeTextTurnOutput(receipt.output));

    messages.push({ role: 'assistant', content: replyText });
    turnsOk++;
    totalGn = session.aggregateGn();
    lastTurnTokens = Math.ceil(Number(receipt.gN || 0) / 30);
    const payable = forceSettlePayable(rt.basePerTurn, turnsOk, totalGn, opened.pricePerGn);
    const pct = Number((payable * 100n) / maxFlop);
    console.log(`  Turn ${String(turnsOk).padStart(2, ' ')}/${opts.turns} OK | turn_Gn=${receipt.gN} | total_Gn=${totalGn} | tariff=${(Number(payable) / 1e18).toFixed(4)}/${opts.escrow} FLOP (${pct}%)`);

    if (pct >= 75) {
      console.log('  -> Cumulative tariff reached ~75%+ of escrow — proceeding to settle!');
      break;
    }
    const snapCap = opened.snapshotCap ?? 0n;
    const maxSafeBlk = opened.maxDuration ? (BigInt(opened.maxDuration) * 3n) / 4n : 1200n;
    const capBlocks = maxSafeBlk < 1200n ? maxSafeBlk : 1200n;
    if (snapCap > 0n && totalGn >= snapCap * capBlocks) {
      console.log(`  -> total_Gn (${totalGn}) reached optimal cap target (${snapCap}/block x ${capBlocks} blocks) — proceeding to settle!`);
      break;
    }
    await sleep(1500);
  }

  if (turnsOk === 0) {
    throw new Error('No turns succeeded before settlement');
  }

  // Tunggu sampai allowance kalibrasi on-chain (cap * dur) BENAR-BENAR >= totalGn!
  // PENTING: Jangan pernah panggil closeCooperative sebelum totalGn <= cap * dur,
  // kalau terlalu cepat blockchain akan menolak settle miner!
  console.log(`\nWaiting for finalized settlement allowance for ${turnsOk} turns (total_Gn=${totalGn})...`);
  let scanFrom;
  let lastKnownBlock = opened.openedAt;
  let wsBroken = false;
  let lastLogAt = 0;
  let wsFails = 0;
  const allowanceStart = Date.now();
  for (;;) {
    if (Date.now() - allowanceStart > 60 * 60 * 1000) {
      scanFrom = lastKnownBlock;
      console.log("   [allowance] 60m wait cap reached — proceeding to cooperative close...");
      break;
    }
    let snap;
    try {
      snap = await rt.snapshot(channelId);
      wsFails = 0;
    } catch (wsErr) {
      wsFails++;
      console.log(`   [allowance] WS reconnect (${wsFails}/10: ${String(wsErr?.message || wsErr).slice(0, 60)}) — waiting 6s...`);
      if (wsFails === 2 || wsFails === 5 || wsFails === 8) {
        try {
          console.log("   [allowance] Re-establishing fresh RPC WebSocket & runtime...");
          await Promise.race([liveApi.disconnect().catch(() => {}), sleep(2000)]);
          liveApi = await connectWithRetry();
          rt = await makeRt(liveApi);
          wsFails = 0;
          continue;
        } catch (reErr) {
          console.log(`   [allowance] Fresh RPC reconnect failed (${String(reErr?.message || reErr).slice(0, 60)})`);
        }
      }
      if (wsFails >= 10) {
        scanFrom = lastKnownBlock;
        wsBroken = true;
        console.log('   [allowance] Persistent WS disconnect — proceeding directly to cooperative close over HTTPS...');
        break;
      }
      await sleep(6000);
      continue;
    }
    const { block, channel } = snap;
    if (block !== undefined && block !== null) lastKnownBlock = block;
    if (!channel || channel.state !== 'Open') throw new Error('Channel is no longer Open before settlement');
    const cap = channel.snapshotCap === null || channel.currentCap === null
      ? 0n : (channel.snapshotCap < channel.currentCap ? channel.snapshotCap : channel.currentCap);
    if (block > channel.openedAt + channel.maxDuration || (totalGn > 0n && (cap <= 0n || totalGn > cap * channel.maxDuration))) {
      throw new Error(`Miner calibration allowance (cap=${cap} * maxDur=${channel.maxDuration}) cannot cover total_Gn=${totalGn}`);
    }
    const elapsed = block > channel.authoredOpenedAt ? block - channel.authoredOpenedAt : 1n;
    const dur = elapsed < channel.maxDuration ? elapsed : channel.maxDuration;
    const allowance = cap * dur;
    if (totalGn <= allowance) {
      console.log(`   Allowance satisfied! (${allowance} >= ${totalGn} G_n at block ${block})`);
      scanFrom = block;
      break;
    }
    const now = Date.now();
    if (now - lastLogAt >= 15_000) {
      const needBlocks = cap > 0n ? (totalGn - allowance + cap - 1n) / cap : 0n;
      console.log(`   [allowance] ${allowance} / ${totalGn} G_n (cap=${cap}, ~${needBlocks} blocks remaining)...`);
      lastLogAt = now;
    }
    await sleep(6000);
  }

  // Refresh session auth challenge before /session/close (important after long multi-turn runs)
  try {
    await rt.info(channelId, key);
  } catch (reInfoErr) {
    console.log(`   Pre-close info refresh failed (${String(reInfoErr.message).slice(0, 80)}), continuing to close...`);
  }

  console.log('Closing & settling channel (cooperative close)...');
  let settlement;
  try {
    settlement = await session.closeCooperative(async (claim) => {
      // Kirim /session/close dan tampilkan status aslinya (tidak ditelan diam-diam!)
      let timer;
      try {
        const res = await Promise.race([
          rt.close(claim, key, scanFrom),
          new Promise((_, rej) => {
            timer = setTimeout(() => rej(new Error('cooperative close timeout 600s')), 600_000);
            timer.unref?.();
          }),
        ]);
        if (!res) throw new Error('miner has no cooperative submitter');
        return res;
      } catch (closeErr) {
        if (closeErr?.cause) {
          console.log(`   Close error detail: ${String(closeErr.cause?.message || closeErr.cause).slice(0, 200)}`);
        }
        throw closeErr;
      } finally {
        if (timer) clearTimeout(timer);
      }
    });
  } catch (coopErr) {
    console.log(`   Cooperative close failed (${String(coopErr.message).slice(0, 90)}), checking on-chain channel state...`);
    const snap = await rt.snapshot(channelId).catch(() => null);
    if (snap?.channel && snap.channel.state !== 'Open') {
      console.log(`   Channel is already ${snap.channel.state} on-chain!`);
      settlement = { txHash: '(settled-by-miner)' };
    } else {
      if (!wsBroken) banMiner(target.miner, 60);
      throw new Error('Cooperative close did not finalize within 600s — miner banned 60m, skipping force-settle (cooperative-only mode)');
    }
  }

  return { channelId: u8aToHex(channelId), turnsOk, totalGn, settleTx: settlement.txHash };
  } catch (afterOpenErr) {
    afterOpenErr.channelOpened = true;
    throw afterOpenErr;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(opts.keystore)) {
    console.error(`Keystore not found: ${opts.keystore}`);
    process.exit(1);
  }

  let pass = process.env.FLOP_KPASS || '';
  if (!pass) {
    pass = await promptHidden(`Keystore password (${opts.keystore}): `);
  }

  await cryptoWaitReady();
  await cryptoReady();
  const kr = new Keyring({ type: 'ed25519' });
  const pair = kr.addFromJson(JSON.parse(fs.readFileSync(opts.keystore, 'utf8')));
  try {
    pair.decodePkcs8(pass);
  } catch (e) {
    console.error(`Failed to unlock keystore (${e.message}) — check your password.`);
    process.exit(1);
  }

  const address = pair.address;
  console.log(`SS58 Address   : ${address}`);
  console.log(`Target         : 1 channel · escrow ${opts.escrow} FLOP · max ${opts.turns} chained turns · max_tokens ${opts.maxTokens}`);

  // Cek pending channel
  try {
    const chRes = await fetchJson(`${READER}/api/compute-channels?agent=${address}`);
    const openRows = Array.isArray(chRes?.data) ? chRes.data.filter((c) => c.status === 'open') : [];
    const twoHoursAgo = Date.now() - 2 * 3600 * 1000;
    const recentPend = openRows.filter((c) => !c.updatedAt || Number(c.updatedAt) >= twoHoursAgo).length;
    const pend = openRows.length;
    if (recentPend >= 3) {
      console.error(`STOP: ${recentPend} active (<2h) open pending channels detected (>= 3). Recover them first with recover.mjs.`);
      process.exit(1);
    }
    if (pend > 0) {
      console.log(`Note: ${pend} older open channel(s) awaiting expiry (will auto-refund after maxDuration). Proceeding...`);
    }
  } catch { /* lanjut jika reader sibuk */ }

  const api = await connectWithRetry();
  try {
    const mult = await api.query.transactionPayment.nextFeeMultiplier();
    const multNum = Number(BigInt(String(mult))) / 1e18;
    const balStart = await getFreeBalance(api, address);
    console.log(`Fee multiplier : ${multNum.toFixed(2)}x (ceiling ${opts.maxFee}x)`);
    console.log(`Start balance  : ${balStart.toFixed(4)} FLOP`);

    if (balStart < opts.escrow + 0.15) {
      console.error(`Balance ${balStart.toFixed(4)} FLOP is insufficient for ${opts.escrow} FLOP escrow + fee buffer.`);
      process.exit(1);
    }
    if (multNum > opts.maxFee) {
      console.error(`Fee multiplier ${multNum.toFixed(2)}x exceeds ceiling ${opts.maxFee}x. Wait or raise --max-fee.`);
      process.exit(1);
    }

    const miners = await discoverMiners(opts.escrow);
    if (!miners.length) throw new Error('No ready miners found with >= 2 free slots');

    let result = null;
    const candidates = opts.miner ? miners.filter((x) => x.miner === opts.miner) : miners.slice(0, 5);
  for (const target of candidates) {
      // Pre-flight HTTP ping ke endpoint miner (0 FLOP!) — langsung skip kalau 502/503/504/timeout
      try {
        const pingCtrl = new AbortController();
        const pt = setTimeout(() => pingCtrl.abort(), 6000);
        const pr = await fetch(target.endpoint, { method: 'GET', signal: pingCtrl.signal }).finally(() => clearTimeout(pt));
        if (pr.status >= 502 && pr.status <= 504) {
          console.log(`   Skip miner ${target.miner.slice(0, 14)}… (endpoint HTTP ${pr.status})`);
          continue;
        }
      } catch (pe) {
        console.log(`   Skip miner ${target.miner.slice(0, 14)}… (endpoint unreachable: ${String(pe.message).slice(0, 50)})`);
        continue;
      }
      console.log(`\nTrying miner   : ${target.miner.slice(0, 14)}… | load=${target.in_progress} | free=${target.capacity_free_slots} | minEscrow=${target.minEscrowFlop} | ${target.model}`);
      try {
        result = await runMultiTurnChannel(api, pair, target, opts);
        break;
      } catch (e) {
        const msg = String(e?.message || e);
        console.log(`   Failed on this miner: ${msg.slice(0, 200)}`);
        if (e?.channelOpened || /Channel dibuka|not ready|tidak kunjung/i.test(msg)) {
          console.error('STOP: Channel was already opened — stopping to avoid opening a second channel.');
          process.exit(1);
        }
      }
    }

    if (!result) throw new Error('All candidate miners failed before opening a channel');

    await sleep(6000);
    const balEnd = await getFreeBalance(api, address).catch(() => balStart);
    let vou = null;
    try { vou = await fetchJson(`${READER}/api/accounts/${address}/vouchers`); } catch {}

    console.log('\n================ MULTI-TURN SUMMARY ================');
    console.log(`SS58 Address   : ${address}`);
    console.log(`Channel ID     : ${result.channelId}`);
    console.log(`Turns completed: ${result.turnsOk} chained turns`);
    console.log(`Total G_n      : ${result.totalGn}`);
    console.log(`Settle TX      : ${result.settleTx}`);
    console.log(`Balance        : ${balStart.toFixed(4)} -> ${balEnd.toFixed(4)} FLOP`);
    if (vou) {
      const units = (vou.streams || []).reduce((a, s) => a + Number(BigInt(s.totalUnits || 0)) / 1e18, 0);
      const mints = (vou.streams || []).reduce((a, s) => a + Number(s.mints || 0), 0);
      console.log(`Total Vouchers : ${units.toFixed(6)} units (${mints} mints)`);
    }
    console.log('======================================================');
  } finally {
    await Promise.race([api.disconnect().catch(() => {}), sleep(3000)]);
  }
}

main().then(() => process.exit(0)).catch((e) => { console.error('ERROR:', e?.message || e); process.exit(1); });