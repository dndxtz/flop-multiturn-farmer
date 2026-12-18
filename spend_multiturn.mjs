#!/usr/bin/env node
// spend_multiturn.mjs — Multi-turn compute channel (1 channel, 15-20 turn konteks nyambung, escrow 1 FLOP)
// Sesuai update FLOP Testnet 17 Des 2026: voucher dihitung dari komputasi nyata (G_n),
// dibatasi oleh escrow. Multi-turn konteks nyambung memaksimalkan voucher per 1 FLOP!
//
// Pakai:
//   node spend_multiturn.mjs                     # 1 channel, escrow 1.0 FLOP, sampai 18 turn nyambung
//   node spend_multiturn.mjs --escrow 1.0 --turns 18 --max-tokens 256
//   node spend_multiturn.mjs --max-fee 45        # batas fee multiplier (default 45x)

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const __here = path.dirname(new URL(import.meta.url).pathname);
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
const INDEXER_URL = 'https://mailbox.testnet.flop.network';
const READER = 'https://testnet-reader.flop.network';
const BLACKLIST = new Set(['5eeojaplt8ckftq66ebeuuuwtw7mdt9hflszx1kc6ac9tgtp']);

// Prompt berantai yang menjaga konteks terus tumbuh (memaksimalkan G_n komputasi nyata)
const INITIAL_CONTEXT = [
  'SYSTEM SPECIFICATION BRIEF — VERIFIABLE DECENTRALIZED COMPUTE NETWORK (v4.2):',
  'Section 1 (Architecture): A decentralized AI inference marketplace connects autonomous Agents, GPU Miners, and Validators over a Substrate-based settlement layer. Each Agent holds an Ed25519 DID (did:key) that maps deterministically to an SS58 account. Miners register hardware calibration profiles (measured GFLOPS/sec burst caps, supported model hashes, quantization precision such as FP16/BF16/INT8, and decode policy hashes) and publish signed session offers to a public offer mailbox.',
  'Section 2 (Channel Lifecycle): To purchase compute, an Agent accepts a miner-signed offer by submitting openChannelWithOffer on-chain, locking an escrow amount in native tokens for a bounded maxDuration (in blocks). Once finalized in state Open, the Agent authenticates with the miner HTTPS endpoint via a signed x-flop-session-challenge header, calls /session/open, and streams verified inference turns to /session/turn. Each turn returns a cryptographically signed TurnReceipt containing the output tokens, exact G_n compute units metered, and a cumulative Merkle root over the transcript.',
  'Section 3 (Acknowledgements & Checkpoints): After verifying each TurnReceipt locally against the committed modelHash, measuredRoot, and decodePolicyHash, the Agent posts a signed TurnAck and a co-signed cumulative checkpoint (finalRoot, aggregateGn, payable). This prevents unpaid-tail exposure (MaxUnackedGn fence) and ensures both parties hold verifiable settlement state at every turn boundary.',
  'Section 4 (Metering, TOPLOC & Settlement): Work is metered in G_n units reflecting prefill plus autoregressive decode computation across the full conversation context. Because transformer attention and KV-cache reads scale with context length, multi-turn sessions with continuous context deliver substantially higher verified compute density per on-chain channel open than single-turn prompts. During cooperative close (/session/close), the miner publishes TOPLOC activation commitments and DA transcript evidence, then submits computeChannel.settle on-chain. The runtime enforces that aggregateGn <= min(snapshotCap, currentCap) * elapsedBlocks and that cooperative settlement pays the escrowed amount split between the miner (85%) and audit/validator pools (15%).',
  'Section 5 (Disputes & Recovery): If a miner fails to deliver or stalls before posting TOPLOC evidence, the channel remains Open until openedAt + maxDuration, after which any party may invoke permissionless computeChannel.timeout to refund 100% of the locked escrow to the Agent. Conversely, if a miner posts fraudulent receipts or mismatched activations, Validators running probabilistic spot-checks trigger TOPLOC escalations and slashing.',
  'Section 6 (Economics & Vouchers): Agent Vouchers are minted upon finalized settlement proportional to verified G_n compute processed, bounded by channel escrow. Network transaction fees dynamically adjust via pallet_transaction_payment::NextFeeMultiplier (capped at 100x on runtime 1014057). Optimal agent strategies therefore batch 15 to 25 chained high-context turns inside a single 1.0 FLOP channel to amortize on-chain open/settle fees while maximizing verified G_n per FLOP spent.',
  'Section 7 (Operational Parameters): Typical 14B parameter models (qwen/qwen3-14b) serve 32,768-token context windows with 256 to 512 output tokens per turn, calibrated burst caps between 4,000 and 20,000 G_n per block, and offer windows of 1,200 to 3,600 blocks. Clients must pre-verify usedOfferNonces on-chain, ping miner endpoints before locking escrow, filter out overloaded miners, refresh x-flop-session-challenge before closing, and wait for calibrated settlement allowance prior to cooperative close.',
].join('\n\n');

const PROMPTS = [
  INITIAL_CONTEXT + '\n\nTask 1: Perform a comprehensive architectural review of Sections 1 through 7 above. Analyze every cryptographic boundary, state transition, and potential bottleneck in detail.',
  'Building directly on your explanation above, compare optimistic verification with TEE hardware attestation for LLM inference. Cover latency, cost, and security trade-offs.',
  'Continuing our analysis, design a concrete threat model for a dishonest miner trying to cheat a compute channel, and list 5 specific mitigations.',
  'Expand on mitigation #1 and #2 from your previous response with step-by-step protocol message flows between Agent, Miner, and Validator.',
  'Now analyze how cumulative turn acknowledgements and co-signed checkpoints prevent unpaid-tail exposure in multi-turn compute channels.',
  'Based on everything we covered so far, walk through the exact economic incentives of cooperative close vs force-settle vs timeout refund.',
  'Summarize all key formulas and invariants from our discussion into a technical specification table, then analyze edge cases when network fees spike.',
  'Compare fixed-escrow pricing with G_n-metered compute pricing for long-context multi-turn conversations. Give concrete numerical examples.',
  'Continuing from those numerical examples, explain why longer conversation context increases G_n per turn quadratically or linearly depending on KV-cache reuse.',
  'Design an optimal client scheduling algorithm that balances channel duration, miner load, and remaining escrow across 20 chained turns.',
  'Critique the scheduling algorithm you just proposed: identify 4 failure modes under high network congestion and show how to harden each one.',
  'Write a concise pseudocode implementation of the hardened multi-turn session manager incorporating all 4 fixes from above.',
  'Review your own pseudocode line by line for race conditions, nonce reuse, and escrow exhaustion bugs, and propose improvements.',
  'Now explain how validator spot-checking and calibration scores keep miners honest over long epochs without slowing down every inference turn.',
  'Synthesize our entire 14-turn technical deep dive into an architecture blueprint for an autonomous AI agent operating on a verifiable compute marketplace.',
  'Identify the top 5 open research problems remaining in your architecture blueprint and propose concrete experiments to evaluate each.',
  'For experiment #1 and #2 above, define exact metrics, baseline comparisons, and success criteria.',
  'Conclude our entire discussion with a comprehensive executive summary and a checklist for production deployment.',
  'Add a glossary of every technical term we used across all previous turns with crisp one-sentence definitions.',
  'Finally, generate 5 challenging review questions and detailed model answers based strictly on our entire conversation above.',
];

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
    escrow: 1.0,
    turns: 18,
    maxTokens: 512,
    maxDuration: 900,
    maxFee: 45,
    miner: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--keystore' && argv[i + 1]) opts.keystore = argv[++i].replace(/^~/, os.homedir());
    else if (a === '--escrow' && argv[i + 1]) opts.escrow = Math.max(0.51, Number(argv[++i]));
    else if (a === '--turns' && argv[i + 1]) opts.turns = Math.max(1, Math.min(30, Number(argv[++i])));
    else if (a === '--max-tokens' && argv[i + 1]) opts.maxTokens = Math.max(32, Math.min(512, Number(argv[++i])));
    else if (a === '--max-duration' && argv[i + 1]) opts.maxDuration = Math.max(180, Number(argv[++i]));
    else if (a === '--max-fee' && argv[i + 1]) opts.maxFee = Math.max(1, Number(argv[++i]));
    else if (a === '--miner' && argv[i + 1]) opts.miner = argv[++i];
    else if (a === '-h' || a === '--help') {
      console.log('Pakai: node spend_multiturn.mjs [--escrow 1.0] [--turns 18] [--max-tokens 256] [--max-fee 45]');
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

async function discoverMiners(maxEscrow = 1.0) {
  const j = await fetchJson(FLOPMESH_MINERS);
  const rows = (j.data || []).filter((m) =>
    m.miner && m.endpoint && m.ready && !m.gasPaused &&
    !m.calibrationBlocked && !m.calibration_blocked &&
    m.capacity_fits !== false &&
    !BLACKLIST.has(String(m.miner).toLowerCase()) &&
    Number(m.capacity_free_slots || 0) >= 2 &&
    Number(m.waiting || 0) === 0 &&
    Number(m.minEscrowFlop || 0) >= 0.05 && Number(m.minEscrowFlop || 0) <= maxEscrow
  );
  // Prioritaskan miner dengan slot kosong terbanyak & load paling ringan, lalu latency rendah
  // Hindari miner overload (load > 15) kalau masih ada yang lebih ringan
  const light = rows.filter((m) => Number(m.in_progress || 0) <= 15);
  const pool = light.length >= 3 ? light : rows;
  pool.sort((a, b) =>
    (Number(a.in_progress || 0) - Number(b.in_progress || 0)) ||
    (Number(b.capacity_free_slots || 0) - Number(a.capacity_free_slots || 0)) ||
    (Number(a.latencyMs || 1e9) - Number(b.latencyMs || 1e9))
  );
  return pool;
}

async function connectWithRetry() {
  for (let i = 1; i <= 3; i++) {
    for (const ep of RPCS) {
      try {
        const api = await connectFlopApi(ep, undefined, { timeoutMs: 20_000 });
        console.log(`Terhubung ke   : ${ep}`);
        return api;
      } catch (e) {
        console.log(`   RPC ${ep} (${i}/3) gagal: ${String(e.message).slice(0, 70)}`);
      }
    }
    await sleep(4000);
  }
  throw new Error('Tidak bisa terhubung ke RPC testnet');
}

async function getFreeBalance(api, address) {
  const acct = await api.query.system.account(address);
  return Number(BigInt(acct.data.free.toString())) / 1e18;
}

async function runMultiTurnChannel(api, pair, target, opts) {
  const maxFlop = BigInt(Math.round(opts.escrow * 1e6)) * (10n ** 12n);
  const maxFeeRaw = BigInt(Math.round(opts.maxFee)) * (10n ** 18n);

  const rt = await createDirectSessionRuntime({
    api,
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
  // Prioritaskan offer paling baru (expiry tertinggi) & cek on-chain usedOfferNonces (GRATIS, nol gas!)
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
    throw new Error('Miner belum punya live signed offer yang cocok untuk escrow/durasi ini');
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

  // Cek kalibrasi miner on-chain dulu (GRATIS, 0 FLOP!) — skip miner cap=0 / calibrationBlocked sebelum buka channel!
  if (!await rt.minerCalibrated()) {
    throw new Error('Miner kalibrasi tidak aktif / cap=0 (skip sebelum buka channel)');
  }
  assertFeeMultiplierWithin(await rt.nextFeeMultiplier?.(), maxFeeRaw, 'multi-turn open');

  console.log('Membuka 1 compute channel on-chain...');
  const openedTx = await rt.chain.openChannelWithOffer(openParams);
  const channelId = openedTx.channelId;
  console.log(`Channel dibuka : ${u8aToHex(channelId)}`);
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
  if (!opened) throw new Error('Channel tidak kunjung berstatus Open di finalized head');

  const info = await rt.info(channelId, key);
  if (!info.isReady || !info.modelIdentity) {
    throw new Error('Miner /session/info tidak ready setelah channel open');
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

  for (let t = 0; t < opts.turns; t++) {
    const userPrompt = PROMPTS[t % PROMPTS.length];
    messages.push({ role: 'user', content: userPrompt });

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
        const isTransient = isUnknownChan || /500|502|503|429|Pre-lock|queue|AbortError|timeout|ECONNRESET/i.test(m);
        if (isTransient && retry < 4) {
          console.log(`  [Turn #${t + 1} retry ${retry}/3] ${isUnknownChan ? 'Re-open /session/open...' : 'Miner sibuk sesaat'} — tunggu 6s lalu lanjut...`);
          await sleep(6000);
          if (isUnknownChan) { try { await rt.open(channelId, key); } catch {} }
          continue;
        }
        messages.pop();
        if (/TARIFF_LIMIT|exceeds escrow|TURN_TOO_LARGE/i.test(m)) {
          console.log(`  -> Berhenti di turn ${turnsOk}: ${m.slice(0, 120)}. Lanjut settle!`);
          stopAll = true;
          break;
        }
        if (turnsOk >= 1) {
          console.log(`  -> Turn #${t + 1} gagal setelah ${retry}x (${m.slice(0, 120)}), tapi ${turnsOk} turn aman — lanjut settle!`);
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
    const payable = forceSettlePayable(rt.basePerTurn, turnsOk, totalGn, opened.pricePerGn);
    const pct = Number((payable * 100n) / maxFlop);
    console.log(`  Turn ${String(turnsOk).padStart(2, ' ')}/${opts.turns} OK | turn_Gn=${receipt.gN} | total_Gn=${totalGn} | tarif=${(Number(payable) / 1e18).toFixed(4)}/${opts.escrow} FLOP (${pct}%)`);

    if (pct >= 75) {
      console.log('  -> Tarif sudah mendekati batas escrow (~75%+), lanjut settle sekarang!');
      break;
    }
    const snapCap = opened.snapshotCap ?? 0n;
    if (snapCap > 0n && totalGn >= snapCap * 450n) {
      console.log(`  -> total_Gn (${totalGn}) sudah optimal untuk cap miner (${snapCap}/blok), lanjut settle sekarang!`);
      break;
    }
    await sleep(1500);
  }

  if (turnsOk === 0) {
    throw new Error('Tidak ada turn yang berhasil sebelum settle');
  }

  // Tunggu sampai allowance kalibrasi on-chain (cap * dur) BENAR-BENAR >= totalGn!
  // PENTING: Jangan pernah panggil closeCooperative sebelum totalGn <= cap * dur,
  // kalau terlalu cepat blockchain akan menolak settle miner!
  console.log(`\nMenunggu finalized settlement allowance untuk ${turnsOk} turn (total_Gn=${totalGn})...`);
  let scanFrom;
  let lastLogAt = 0;
  for (;;) {
    const { block, channel } = await rt.snapshot(channelId);
    if (!channel || channel.state !== 'Open') throw new Error('Channel sudah tidak Open saat hendak settle');
    const cap = channel.snapshotCap === null || channel.currentCap === null
      ? 0n : (channel.snapshotCap < channel.currentCap ? channel.snapshotCap : channel.currentCap);
    if (block > channel.openedAt + channel.maxDuration || (totalGn > 0n && (cap <= 0n || totalGn > cap * channel.maxDuration))) {
      throw new Error(`Allowance kalibrasi miner (cap=${cap} * maxDur=${channel.maxDuration}) tidak bisa menutup total_Gn=${totalGn}`);
    }
    const elapsed = block > channel.authoredOpenedAt ? block - channel.authoredOpenedAt : 1n;
    const dur = elapsed < channel.maxDuration ? elapsed : channel.maxDuration;
    const allowance = cap * dur;
    if (totalGn <= allowance) {
      console.log(`   Allowance terpenuhi! (${allowance} >= ${totalGn} G_n di blok ${block})`);
      scanFrom = block;
      break;
    }
    const now = Date.now();
    if (now - lastLogAt >= 15_000) {
      const needBlocks = cap > 0n ? (totalGn - allowance + cap - 1n) / cap : 0n;
      console.log(`   [allowance] ${allowance} / ${totalGn} G_n (cap=${cap}, kurang ~${needBlocks} blok)...`);
      lastLogAt = now;
    }
    await sleep(6000);
  }

  // Refresh session auth challenge dulu sebelum /session/close (penting setelah 15+ turn!)
  try {
    await rt.info(channelId, key);
  } catch (reInfoErr) {
    console.log(`   Info refresh sebelum close gagal (${String(reInfoErr.message).slice(0, 80)}), lanjut close...`);
  }

  console.log('Menutup & settle channel (cooperative close)...');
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
        if (!res) throw new Error('miner tidak punya cooperative submitter');
        return res;
      } catch (closeErr) {
        if (closeErr?.cause) {
          console.log(`   Detail close error: ${String(closeErr.cause?.message || closeErr.cause).slice(0, 200)}`);
        }
        throw closeErr;
      } finally {
        if (timer) clearTimeout(timer);
      }
    });
  } catch (coopErr) {
    console.log(`   Cooperative close gagal (${String(coopErr.message).slice(0, 90)}), cek state & fallback force-settle...`);
    const snap = await rt.snapshot(channelId).catch(() => null);
    if (snap?.channel && snap.channel.state !== 'Open') {
      console.log(`   Channel ternyata sudah berstatus ${snap.channel.state} di chain!`);
      settlement = { txHash: '(settled-by-miner)' };
    } else {
      // Cek dulu apakah miner sudah submit TOPLOC evidence (gratis, nol gas) — kalau belum, force-settle pasti revert RequiredToplocEvidenceMissing
      let hasEvidence = false;
      try {
        const ev = await api.query.computeChannel.channelToplocEvidence?.(channelId);
        hasEvidence = Boolean(ev && !ev.isEmpty);
      } catch {}
      if (!hasEvidence) {
        throw new Error('Miner tidak mengirim TOPLOC evidence dalam 600s — lewati force-settle (hemat gas), akan di-refund otomatis oleh recover.mjs');
      }
      settlement = await session.close();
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
    console.error(`Keystore tidak ditemukan: ${opts.keystore}`);
    process.exit(1);
  }

  let pass = process.env.FLOP_KPASS || '';
  if (!pass) {
    pass = await promptHidden(`Password keystore (${opts.keystore}): `);
  }

  await cryptoWaitReady();
  await cryptoReady();
  const kr = new Keyring({ type: 'ed25519' });
  const pair = kr.addFromJson(JSON.parse(fs.readFileSync(opts.keystore, 'utf8')));
  try {
    pair.decodePkcs8(pass);
  } catch (e) {
    console.error(`Gagal membuka keystore (${e.message}) — cek password kamu.`);
    process.exit(1);
  }

  const address = pair.address;
  console.log(`Alamat SS58    : ${address}`);
  console.log(`Target         : 1 channel · escrow ${opts.escrow} FLOP · maks ${opts.turns} turn nyambung · max_tokens ${opts.maxTokens}`);

  // Cek pending channel
  try {
    const chRes = await fetchJson(`${READER}/api/compute-channels?agent=${address}`);
    const pend = Array.isArray(chRes?.data) ? chRes.data.filter((c) => c.status === 'open').length : 0;
    if (pend >= 3) {
      console.error(`STOP: Ada ${pend} channel menggantung belum settled (>= 3). Bereskan dulu dengan recover.mjs.`);
      process.exit(1);
    }
    if (pend > 0) {
      console.log(`Catatan: ada ${pend} channel lama menunggu expiry (akan di-refund otomatis setelah maxDuration). Lanjut channel baru...`);
    }
  } catch { /* lanjut jika reader sibuk */ }

  const api = await connectWithRetry();
  try {
    const mult = await api.query.transactionPayment.nextFeeMultiplier();
    const multNum = Number(BigInt(String(mult))) / 1e18;
    const balStart = await getFreeBalance(api, address);
    console.log(`Fee multiplier : ${multNum.toFixed(2)}x (batas ${opts.maxFee}x)`);
    console.log(`Saldo awal     : ${balStart.toFixed(4)} FLOP`);

    if (balStart < opts.escrow + 0.15) {
      console.error(`Saldo ${balStart.toFixed(4)} FLOP kurang untuk escrow ${opts.escrow} FLOP + cadangan fee.`);
      process.exit(1);
    }
    if (multNum > opts.maxFee) {
      console.error(`Fee multiplier ${multNum.toFixed(2)}x melebihi batas ${opts.maxFee}x. Tunggu turun atau naikkan --max-fee.`);
      process.exit(1);
    }

    const miners = await discoverMiners(opts.escrow);
    if (!miners.length) throw new Error('Tidak ada miner ready dengan slot kosong >= 2');

    let result = null;
    for (const target of miners.slice(0, 5)) {
      if (opts.miner && target.miner !== opts.miner) continue;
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
      console.log(`\nMencoba miner  : ${target.miner.slice(0, 14)}… | load=${target.in_progress} | free=${target.capacity_free_slots} | minEscrow=${target.minEscrowFlop} | ${target.model}`);
      try {
        result = await runMultiTurnChannel(api, pair, target, opts);
        break;
      } catch (e) {
        const msg = String(e?.message || e);
        console.log(`   Gagal di miner ini: ${msg.slice(0, 200)}`);
        if (e?.channelOpened || /Channel dibuka|not ready|tidak kunjung/i.test(msg)) {
          console.error('STOP: Channel sudah sempat dibuka — berhenti agar tidak membuka channel kedua.');
          process.exit(1);
        }
      }
    }

    if (!result) throw new Error('Semua kandidat miner gagal sebelum membuka channel');

    await sleep(6000);
    const balEnd = await getFreeBalance(api, address);
    let vou = null;
    try { vou = await fetchJson(`${READER}/api/accounts/${address}/vouchers`); } catch {}

    console.log('\n================ RINGKASAN MULTI-TURN ================');
    console.log(`Alamat SS58    : ${address}`);
    console.log(`Channel ID     : ${result.channelId}`);
    console.log(`Total turn OK  : ${result.turnsOk} turn (konteks nyambung)`);
    console.log(`Total G_n      : ${result.totalGn}`);
    console.log(`Settle TX      : ${result.settleTx}`);
    console.log(`Saldo          : ${balStart.toFixed(4)} -> ${balEnd.toFixed(4)} FLOP`);
    if (vou) {
      const units = (vou.streams || []).reduce((a, s) => a + Number(BigInt(s.totalUnits || 0)) / 1e18, 0);
      const mints = (vou.streams || []).reduce((a, s) => a + Number(s.mints || 0), 0);
      console.log(`Total Voucher  : ${units.toFixed(6)} unit (${mints} mint)`);
    }
    console.log('======================================================');
  } finally {
    await api.disconnect().catch(() => {});
  }
}

main().catch((e) => { console.error('ERROR:', e?.message || e); process.exit(1); });