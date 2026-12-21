#!/usr/bin/env node
// spend_multiturn.mjs — Turbo G_n multi-turn compute channel (1 channel, up to 25 chained long-context turns, 0.55 FLOP escrow)
// Built for FLOP Testnet G_n-metered voucher rules: high-cap miners + dense initial context maximize verified compute per FLOP.

//
// Usage:
//   node spend_multiturn.mjs                     # 1 channel, 0.55 FLOP escrow, up to 25 chained turns
//   node spend_multiturn.mjs --escrow 0.55 --turns 25 --max-tokens 16
//   node spend_multiturn.mjs --max-fee 45        # max fee multiplier ceiling (default 45x)
//   node spend_multiturn.mjs --dry-run           # validate only; no channel/tx

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady, randomAsU8a } from '@polkadot/util-crypto';
import { hexToU8a, u8aToHex } from '@polkadot/util';
import { connectFlopApi } from '@flop-labs/sdk';
import {
  atomicWriteJson, debugLog, expandHome, filterAndRankMiners, formatFlop, getConfig,
  getPassphrase, numArg, offerSupportsTurns, parseFlopToRaw, readJsonSafe, resolveSessionTimeoutMs, splitList, toRawBigInt,
} from './lib/common.mjs';
import { channelAffordable, DEFAULT_MAX_DURATION_SECONDS, extractTxHash, preflightDecision, spendBalanceGate, stageRetryDecision } from './lib/guard.mjs';
import { gatherJournalEvidence, gatherPreflight, reconcileOpen } from './lib/reconcile.mjs';
import { EXIT_UNKNOWN, journalDecision } from './lib/journal.mjs';
import { loadSdkInternal } from './lib/sdk.mjs';
import { PROMPTS } from './lib/dossier.mjs';

// Internal compute-channel modules are not public SDK exports; they are
// loaded through the pinned-version adapter in lib/sdk.mjs.
const cc = await loadSdkInternal();
const { sameSessionAccount } = cc.directSession;
const { SessionKey, ready: cryptoReady } = cc.crypto;
const { signOfferAcceptance } = cc.offers;
const { ChannelSession } = cc.session;
const { STRUCTURED_CHAT_TURN_VERSION, encodeChatTurnEnvelope, u8aEq } = cc.protocol;
const { decodeTextTurnOutput } = cc.transportHttp;
const { forceSettlePayable } = cc.transcript;
const { createDirectSessionRuntime } = cc.directSessionChain;
const { renderDirectChat } = cc.directChat;
const { assertFeeMultiplierWithin } = cc.feeGuard;
const { offerOpenCall } = cc.chain;
const { FlopChainSubmitter } = cc.flopSubmitter;

// Endpoint config: env defaults, CLI flags override in parseArgs/main.
const config = getConfig();
let RPCS = config.rpcs;
let FLOPMESH_MINERS = config.flopmeshMiners;
let INDEXER_URL = config.indexer;
let READER = config.reader;
let READERS = config.readers;
let FAUCET = config.faucet;
const PENDING_OPEN_PATH = path.join(os.homedir(), '.flop', 'pending-open.json');
const JOURNAL_PATH = path.join(os.homedir(), '.flop', 'open-journal.json');
let BLACKLIST = config.blacklist;
const BAN_CACHE_PATH = path.join(os.homedir(), '.flop', 'miner-bans.json');

function loadBannedMiners() {
  try {
    if (!fs.existsSync(BAN_CACHE_PATH)) return new Set();
    const j = JSON.parse(fs.readFileSync(BAN_CACHE_PATH, 'utf8'));
    const now = Date.now();
    return new Set(Object.entries(j || {}).filter(([, exp]) => Number(exp) > now).map(([k]) => k.toLowerCase()));
  } catch (e) { debugLog('miner-bans', e); return new Set(); }
}

function banMiner(addr, minutes = 60) {
  try {
    const dirPath = path.dirname(BAN_CACHE_PATH);
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    let j = {};
    try { if (fs.existsSync(BAN_CACHE_PATH)) j = JSON.parse(fs.readFileSync(BAN_CACHE_PATH, 'utf8')) || {}; } catch (e) { debugLog('miner-bans', e); }
    const now = Date.now();
    for (const [k, exp] of Object.entries(j)) { if (Number(exp) <= now) delete j[k]; }
    j[String(addr).toLowerCase()] = now + minutes * 60 * 1000;
    fs.writeFileSync(BAN_CACHE_PATH, JSON.stringify(j, null, 2) + '\n', { mode: 0o600 });
  } catch (e) { debugLog('miner-bans', e); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Stage instrumentation + retry budget. SDK 0.17.2 hardcodes 60s aborts in
// its direct-session runtime (info/open/turn) with no config option; on
// this machine those fire on slow-but-alive paths. Idempotent stages log
// start/ok/fail with timestamps and retry transient timeout/network
// errors inside the session budget (default 300s, --session-timeout /
// FLOP_SESSION_TIMEOUT_MS), so the next timeout shows exactly where it
// stopped instead of a bare "operation was aborted due to timeout".
function makeStage(budgetMs) {
  return async function stage(name, fn, { retry = true } = {}) {
    const start = Date.now();
    for (let attempt = 1; ; attempt++) {
      console.log(`[stage ${new Date().toISOString()}] ${name} attempt ${attempt} start (budget ${budgetMs}ms)`);
      try {
        const out = await fn();
        console.log(`[stage ${new Date().toISOString()}] ${name} ok in ${Date.now() - start}ms (attempt ${attempt})`);
        return out;
      } catch (e) {
        const elapsed = Date.now() - start;
        const d = retry ? stageRetryDecision({ error: e, elapsedMs: elapsed, budgetMs }) : { retry: false };
        console.log(`[stage ${new Date().toISOString()}] ${name} FAILED after ${elapsed}ms (attempt ${attempt}): ${String(e?.message || e).slice(0, 160)}${d.retry ? ' — retrying within session budget' : ''}`);
        if (!d.retry) throw e;
        await sleep(Math.min(10_000, 3_000 * attempt));
      }
    }
  };
}

function parseArgs(argv) {
  const opts = {
    keystore: path.join(os.homedir(), '.flop', 'keystore.json'),
    escrow: 0.55,
    turns: 25,
    maxTokens: 16,
    maxDuration: DEFAULT_MAX_DURATION_SECONDS,
    maxFee: 45,
    miner: null,
    dryRun: false,
    skipPreflight: false,
    clearPending: false,
    sessionTimeout: null,
    rpc: null, reader: null, flopmeshMiners: null, indexer: null, blacklist: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--keystore' && argv[i + 1]) opts.keystore = expandHome(argv[++i]);
    else if (a === '--escrow' && argv[i + 1]) opts.escrow = Math.max(0.51, numArg(argv[++i], opts.escrow));
    else if (a === '--turns' && argv[i + 1]) opts.turns = Math.max(1, Math.min(40, Math.floor(numArg(argv[++i], opts.turns))));
    else if (a === '--max-tokens' && argv[i + 1]) opts.maxTokens = Math.max(8, Math.min(1024, Math.floor(numArg(argv[++i], opts.maxTokens))));
    else if (a === '--max-duration' && argv[i + 1]) opts.maxDuration = Math.max(180, Math.floor(numArg(argv[++i], opts.maxDuration)));
    else if (a === '--max-fee' && argv[i + 1]) opts.maxFee = Math.max(1, numArg(argv[++i], opts.maxFee));
    else if (a === '--miner' && argv[i + 1]) opts.miner = argv[++i];
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--skip-preflight') opts.skipPreflight = true;
    else if (a === '--clear-pending') opts.clearPending = true;
    else if (a === '--session-timeout' && argv[i + 1]) opts.sessionTimeout = numArg(argv[++i], null);
    else if (a === '--rpc' && argv[i + 1]) opts.rpc = String(argv[++i]);
    else if (a === '--reader' && argv[i + 1]) opts.reader = String(argv[++i]);
    else if (a === '--flopmesh-miners' && argv[i + 1]) opts.flopmeshMiners = String(argv[++i]);
    else if (a === '--indexer' && argv[i + 1]) opts.indexer = String(argv[++i]);
    else if (a === '--blacklist' && argv[i + 1]) opts.blacklist = String(argv[++i]);
    else if (a === '-h' || a === '--help') {
      console.log('Usage: node spend_multiturn.mjs [--escrow 0.55] [--turns 25] [--max-tokens 16] [--max-fee 45]  [--miner SS58] [--dry-run] [--skip-preflight] [--clear-pending] [--session-timeout MS]');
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
  return filterAndRankMiners(j.data || [], {
    maxEscrow, blacklist: BLACKLIST, banned: loadBannedMiners(),
  });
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

async function getFreeBalanceRaw(api, address) {
  const acct = await api.query.system.account(address);
  return toRawBigInt(acct.data.free.toString());
}

async function runMultiTurnChannel(api, pair, target, opts, resume = null) {
  const stage = makeStage(opts.sessionTimeoutMs);
  const maxFlop = parseFlopToRaw(String(opts.escrow));
  const maxFeeRaw = parseFlopToRaw(String(opts.maxFee));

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

  const identity = await stage('resolve-identity', () => rt.resolveIdentity());
  const structuredOnly = await stage('structured-chat-check', () => rt.structuredChatOnly(identity));
  const wireVersion = structuredOnly ? STRUCTURED_CHAT_TURN_VERSION : 'flop.chat-turn.v1';
  const rendered = wireVersion === STRUCTURED_CHAT_TURN_VERSION;

  const seed = resume?.seed ? hexToU8a(resume.seed) : randomAsU8a(32);
  const key = SessionKey.fromSeed(seed);
  if (resume?.channelId) {
    console.log(`Resuming journaled channel ${resume.channelId} with persisted session seed...`);
    return continueChannel(api, pair, target, opts, rt, identity, key, hexToU8a(resume.channelId), makeRt, liveApi, wireVersion, rendered);
  }
  const offers = (await rt.offers(identity)).filter(({ offer }) =>
    !offer.forward &&
    sameSessionAccount(offer.miner, target.miner) &&
    u8aEq(offer.modelHash, identity.modelHash) &&
    offer.precision === identity.precision &&
    offer.minEscrow <= maxFlop &&
    offer.maxDuration >= rt.maxDuration &&
    offerSupportsTurns(offer, opts.turns)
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
    } catch (e) { debugLog('spend-offers', e); }
    if (!used) { signed = cand; break; }
  }
  if (!signed) {
    throw new Error(`Miner has no matching live signed offer for this escrow/duration/${opts.turns} turns`);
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

  // C3: snapshot existing open channels before submitting, so an error
  // during submit can be reconciled: if a new channel appeared (or the
  // reader cannot prove none did), never try another miner / escrow.
  const openChannelIds = async () => {
    const chRes = await fetchJson(`${READER}/api/compute-channels?agent=${rt.agentAddress}`);
    if (!Array.isArray(chRes?.data)) throw new Error('unexpected reader response');
    return new Set(chRes.data.filter((c) => c.status === 'open').map((c) => String(c.channelId)));
  };
  let preOpenIds = null;
  try { preOpenIds = await openChannelIds(); } catch (e) { debugLog('spend-open-reconcile', e); }

  console.log('Opening 1 compute channel on-chain (journaled mortal-era prepare)...');
  let openedTx;
  try {
    const submitter = new FlopChainSubmitter(api, pair, true);
    const [method, args] = offerOpenCall(openParams);
    const prepared = await submitter.prepare('computeChannel', method, args);
    // Write-ahead journal BEFORE broadcast: seed + tx identity + era.
    atomicWriteJson(JOURNAL_PATH, {
      state: 'prepared', address: rt.agentAddress, miner: target.miner,
      model: target.model, endpoint: target.endpoint,
      escrow: String(opts.escrow), offerNonce: String(signed.offer.nonce),
      seed: u8aToHex(seed), agentKey: u8aToHex(key.publicKey),
      txHash: prepared.txHash, accountNonce: String(prepared.accountNonce),
      eraBirth: String(prepared.eraBirth), eraPeriod: String(prepared.eraPeriod),
      channelId: null, at: new Date().toISOString(),
    });
    const result = await prepared.send();
    const ev = (result.events || []).find((e) => e.section === 'computeChannel' && e.method === 'ChannelOpened');
    if (!ev) throw new Error(`ChannelOpened event missing for tx ${prepared.txHash}`);
    const cid = ev.data.channelId;
    openedTx = { channelId: typeof cid === 'string' ? hexToU8a(cid) : cid, txHash: result.txHash };
    const j = readJsonSafe(JOURNAL_PATH) || {};
    atomicWriteJson(JOURNAL_PATH, { ...j, state: 'confirmed', channelId: u8aToHex(openedTx.channelId) });
  } catch (openErr) {
    // Never abandon an unconfirmed open: poll tx inclusion over HTTPS,
    // reader, and chain storage until the outcome is proven. Only a
    // proven not-opened outcome may try another miner.
    const journal = readJsonSafe(JOURNAL_PATH);
    const txHash = journal?.txHash || extractTxHash(openErr?.message || openErr);
    if (journal?.txHash) {
      const ev = await gatherJournalEvidence(journal, rt.agentAddress, READERS);
      const jd = journalDecision({ journal, ...ev });
      console.log(`   [journal] outcome=${jd.outcome}${jd.reason ? ` (${jd.reason})` : ''}`);
      if (jd.outcome === 'dead') {
        atomicWriteJson(JOURNAL_PATH, { ...journal, state: 'dead' });
        throw openErr;
      }
      if (jd.outcome === 'resume') {
        atomicWriteJson(JOURNAL_PATH, { ...journal, state: 'confirmed', channelId: jd.channelId });
        return continueChannel(api, pair, target, opts, rt, identity, key, hexToU8a(jd.channelId), makeRt, liveApi, wireVersion, rendered);
      }
      const err = new Error(`open outcome UNKNOWN (tx ${txHash}); journal preserved at ${JOURNAL_PATH} — stopping total, no second value-moving tx`);
      err.channelOpened = true; err.unreconciledOpen = true;
      throw err;
    }
    console.log(`   Open outcome unconfirmed${txHash ? ` (tx ${txHash})` : ''} — reconciling before any further escrow...`);
    const rec = await reconcileOpen({
      txHash, beforeIds: preOpenIds ? [...preOpenIds] : null,
      address: rt.agentAddress, readers: READERS,
      log: (m) => console.log(m),
    });
    if (rec.outcome === 'not_opened') throw openErr;
    const pending = {
      address: rt.agentAddress, txHash, miner: target.miner,
      channelId: rec.channelId || null, outcome: rec.outcome,
      at: new Date().toISOString(),
    };
    atomicWriteJson(PENDING_OPEN_PATH, pending);
    const err = new Error(
      `openChannelWithOffer unconfirmed (${String(openErr?.message || openErr).slice(0, 120)}); ` +
      (rec.outcome === 'opened'
        ? `channel ${rec.channelId} IS open on-chain (via ${rec.via}) — escrow locked, recover after maxDuration`
        : `outcome could not be proven after polling — pending state saved to ${PENDING_OPEN_PATH}`) +
      ' — stopping; no second escrow');
    err.channelOpened = true;
    err.unreconciledOpen = true;
    err.pendingOpen = pending;
    throw err;
  }
  const channelId = openedTx.channelId;
  console.log(`Channel opened : ${u8aToHex(channelId)}`);
  return continueChannel(api, pair, target, opts, rt, identity, key, channelId, makeRt, liveApi, wireVersion, rendered);
}

async function continueChannel(api, pair, target, opts, rt, identity, key, channelId, makeRt, liveApi = api, wireVersion = 'flop.chat-turn.v1', rendered = false) {
  const stage = makeStage(opts.sessionTimeoutMs);
  const maxFlop = parseFlopToRaw(String(opts.escrow));
  try {

  let opened;
  let remainingBlocks;
  for (let w = 0; w < 40; w++) {
    const { block, channel } = await stage('channel-snapshot', () => rt.snapshot(channelId));
    if (channel && channel.state === 'Open') {
      opened = channel;
      remainingBlocks = opened.openedAt + opened.maxDuration - block;
      break;
    }
    await rt.pause();
  }
  if (!opened) throw new Error('Channel did not reach Open state at finalized head');

  const info = await stage('session-info', () => rt.info(channelId, key));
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

  await stage('session-open', () => rt.open(channelId, key));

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
    const turnStart = Date.now();
    for (let retry = 1; retry <= 8; retry++) {
      console.log(`[stage ${new Date().toISOString()}] turn-${t + 1} attempt ${retry} start`);
      try {
        receipt = await session.chatTurn(req, (turn) => {
          const nextPayable = forceSettlePayable(rt.basePerTurn, turnsOk + 1, totalGn + turn.gN, opened.pricePerGn);
          if (nextPayable > maxFlop) {
            throw new Error(`TARIFF_LIMIT: payable ${formatFlop(nextPayable)} > escrow ${opts.escrow}`);
          }
          if (rendered) renderDirectChat(turn, req);
        });
        break;
      } catch (turnErr) {
        // C5: the turn may have verified on the session even though the
        // ack/transport failed. Sync local state from the session first;
        // never re-send a verified turn.
        const verifiedNow = session.turnsVerified();
        if (verifiedNow > turnsOk) {
          turnsOk = verifiedNow;
          totalGn = session.aggregateGn();
          messages.pop();
          console.log(`  -> Turn verified (${turnsOk}) but ack failed (${String(turnErr?.message || turnErr).slice(0, 100)}) — proceeding to settle, not re-sending.`);
          stopAll = true;
          break;
        }
        turnsOk = verifiedNow;
        totalGn = session.aggregateGn();
        console.log(`[stage ${new Date().toISOString()}] turn-${t + 1} attempt ${retry} FAILED after ${Date.now() - turnStart}ms: ${String(turnErr?.message || turnErr).slice(0, 160)}`);
        const m = String(turnErr?.message || turnErr);
        const isUnknownChan = /unknown channel|session\/open/i.test(m);
        const isAuthExpired = /401|unauthorized/i.test(m);
        // "turn 0 timed out after 60000ms" must count as transient: the
        // old /timeout/ regex missed "timed out" and killed the resume.
        const isTransient = isUnknownChan || isAuthExpired || /429|Pre-lock|queue/i.test(m) ||
          stageRetryDecision({ error: turnErr, elapsedMs: Date.now() - turnStart, budgetMs: opts.sessionTimeoutMs }).retry;
        if (isTransient && retry < 8 && Date.now() - turnStart < opts.sessionTimeoutMs) {
          console.log(`  [Turn #${t + 1} retry ${retry}] ${isUnknownChan ? 'Re-open /session/open...' : 'Miner momentarily busy'} — waiting 6s before retry...`);
          await sleep(6000);
          if (isAuthExpired) { try { await rt.info(channelId, key); } catch (e) { debugLog('spend-turn', e); } }
          if (isUnknownChan) { try { await rt.open(channelId, key); } catch (e) { debugLog('spend-turn', e); } }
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
    turnsOk = session.turnsVerified();
    totalGn = session.aggregateGn();
    lastTurnTokens = Math.ceil(Number(receipt.gN || 0) / 30);
    const payable = forceSettlePayable(rt.basePerTurn, turnsOk, totalGn, opened.pricePerGn);
    const pct = Number((payable * 100n) / maxFlop);
    console.log(`  Turn ${String(turnsOk).padStart(2, ' ')}/${opts.turns} OK | turn_Gn=${receipt.gN} | total_Gn=${totalGn} | tariff=${formatFlop(payable)}/${opts.escrow} FLOP (${pct}%)`);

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
  opts.sessionTimeoutMs = resolveSessionTimeoutMs(process.env, opts.sessionTimeout);
  if (opts.rpc) RPCS = splitList(opts.rpc);
  if (opts.reader) { READERS = splitList(opts.reader); READER = READERS[0].replace(/\/$/, ''); }
  if (opts.flopmeshMiners) FLOPMESH_MINERS = opts.flopmeshMiners;
  if (opts.indexer) INDEXER_URL = opts.indexer.replace(/\/$/, '');
  if (opts.blacklist) {
    BLACKLIST = new Set([...BLACKLIST, ...splitList(opts.blacklist).map((x) => x.toLowerCase())]);
  }
  if (!fs.existsSync(opts.keystore)) {
    console.error(`Keystore not found: ${opts.keystore}`);
    process.exit(1);
  }

  const pass = await getPassphrase(`Keystore password (${opts.keystore}): `);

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

  // Journal gate: a non-final journal means a previous value-moving tx
  // outcome is unproven. Reconcile from chain; resume turns if open,
  // clear only if provably dead, otherwise stop total (EXIT_UNKNOWN).
  const journal = readJsonSafe(JOURNAL_PATH);
  let resume = null;
  if (journal?.txHash && journal.address === address && journal.state !== 'dead' && journal.state !== 'settled' && !opts.clearPending) {
    console.log(`Open journal found (state=${journal.state}, tx ${journal.txHash}) — reconciling from chain...`);
    const ev = await gatherJournalEvidence(journal, address, READERS);
    const jd = journalDecision({ journal, ...ev });
    console.log(`[journal] outcome=${jd.outcome}${jd.reason ? ` (${jd.reason})` : ''}`);
    if (jd.outcome === 'dead') {
      atomicWriteJson(JOURNAL_PATH, { ...journal, state: 'dead' });
      console.log('Journaled tx provably dead — cleared, proceeding.');
    } else if (jd.outcome === 'resume') {
      resume = { channelId: jd.channelId, seed: journal.seed, miner: journal.miner, model: journal.model, endpoint: journal.endpoint };
      console.log(`Channel ${jd.channelId} proven open — will resume turns from journal seed.`);
    } else {
      console.error(`STOP [unknown]: previous open outcome unproven. Journal preserved at ${JOURNAL_PATH}; no new channel.`);
      process.exit(EXIT_UNKNOWN);
    }
  } else if (opts.clearPending && journal?.txHash) {
    atomicWriteJson(JOURNAL_PATH, { ...journal, state: 'dead', clearedByOperator: true });
    console.log('Open journal cleared by explicit --clear-pending.');
  }

  // Pending unreconciled open from a previous run: reconcile first.
  const savedPending = readJsonSafe(PENDING_OPEN_PATH);
  if (savedPending?.txHash && savedPending.address === address && !opts.clearPending) {
    console.log(`Pending unreconciled open found (tx ${savedPending.txHash}, miner ${savedPending.miner}) — reconciling...`);
    const rec = await reconcileOpen({
      txHash: savedPending.txHash, beforeIds: null, address, readers: READERS,
      attempts: 4, log: (m) => console.log(m),
    });
    if (rec.outcome === 'not_opened') {
      atomicWriteJson(PENDING_OPEN_PATH, { cleared: true, txHash: savedPending.txHash, at: new Date().toISOString() });
      console.log('Pending open proven not opened — cleared, proceeding.');
    } else {
      console.error(`STOP: previous open still ${rec.outcome}${rec.channelId ? ` (channel ${rec.channelId})` : ''}. Recover/verify escrow first; --clear-pending only after manual verification.`);
      process.exit(EXIT_UNKNOWN);
    }
  } else if (opts.clearPending && savedPending?.txHash) {
    atomicWriteJson(PENDING_OPEN_PATH, { cleared: true, txHash: savedPending.txHash, at: new Date().toISOString() });
    console.log('Pending open cleared by explicit --clear-pending.');
  }

  // Preflight gate: no new channel on broken infrastructure.
  if (!opts.dryRun) {
    const pf = await gatherPreflight({ rpcs: RPCS, readers: READERS, faucet: FAUCET, address });
    const gate = preflightDecision({ ...pf, skip: opts.skipPreflight, resume: Boolean(resume), balanceSufficient: channelAffordable({ balanceRaw: pf.balanceRaw, escrowRaw: parseFlopToRaw(String(opts.escrow)) }) });
    if (!gate.ok) {
      console.error(`STOP [preflight]: ${gate.failures.join('; ')}. Refusing to open a channel on broken infrastructure (retry later, or --skip-preflight to override explicitly).`);
      process.exit(2);
    }
    if (gate.skipped) console.log(`[preflight] SKIPPED via --skip-preflight despite: ${gate.failures.join('; ')}`);
    else console.log(`[preflight] rpc=${gate.rpcVia} reader=${pf.readerOk} chain=${pf.chainOk} faucetReady=${pf.faucetReady}${resume ? ' (resume: no new escrow)' : ''} OK.${gate.warnings?.length ? ` Warnings: ${gate.warnings.join('; ')}` : ''}`);
  }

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
  } catch (e) { debugLog('spend-pending', e); /* continue if reader is busy */ }

  const api = await connectWithRetry();
  try {
    const mult = await api.query.transactionPayment.nextFeeMultiplier();
    const multRaw = toRawBigInt(String(mult));
    const balStart = await getFreeBalanceRaw(api, address);
    console.log(`Fee multiplier : ${formatFlop(multRaw, 2)}x (ceiling ${opts.maxFee}x)`);
    console.log(`Start balance  : ${formatFlop(balStart)} FLOP`);

    if (!spendBalanceGate({ balanceRaw: balStart, escrowRaw: parseFlopToRaw(String(opts.escrow)), resume: Boolean(resume) }).ok) {
      console.error(`Balance ${formatFlop(balStart)} FLOP is insufficient for ${opts.escrow} FLOP escrow + fee buffer.`);
      process.exit(1);
    }
    if (multRaw > parseFlopToRaw(String(opts.maxFee))) {
      console.error(`Fee multiplier ${formatFlop(multRaw, 2)}x exceeds ceiling ${opts.maxFee}x. Wait or raise --max-fee.`);
      process.exit(1);
    }

    let result = null;
    if (resume) {
      const target = { miner: resume.miner, model: resume.model, endpoint: resume.endpoint };
      result = await runMultiTurnChannel(api, pair, target, opts, resume);
    }
    const miners = result ? [] : await discoverMiners(opts.escrow);
    if (!result && !miners.length) throw new Error('No ready miners found with >= 2 free slots');

    const candidates = result ? [] : (opts.miner ? miners.filter((x) => x.miner === opts.miner) : miners.slice(0, 5));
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
      if (opts.dryRun) {
        console.log(`[dry-run] Miner candidate reachable: ${target.miner} | cap=${target.cap_gflops} | model=${target.model}`);
        console.log('[dry-run] OK — no channel opened, no transaction sent.');
        return;
      }
      try {
        result = await runMultiTurnChannel(api, pair, target, opts);
        break;
      } catch (e) {
        const msg = String(e?.message || e);
        console.log(`   Failed on this miner: ${msg.slice(0, 200)}`);
        if (e?.channelOpened || /Channel dibuka|not ready|tidak kunjung/i.test(msg)) {
          console.error('STOP: Channel was already opened — stopping to avoid opening a second channel.');
          process.exit(e?.unreconciledOpen ? EXIT_UNKNOWN : 1);
        }
      }
    }

    if (!result) throw new Error('All candidate miners failed before opening a channel');
    const jDone = readJsonSafe(JOURNAL_PATH);
    if (jDone?.txHash) atomicWriteJson(JOURNAL_PATH, { ...jDone, state: 'settled', channelId: result.channelId });

    await sleep(6000);
    const balEnd = await getFreeBalanceRaw(api, address).catch((e) => { debugLog('spend-balance', e); return balStart; });
    let vou = null;
    try { vou = await fetchJson(`${READER}/api/accounts/${address}/vouchers`); } catch (e) { debugLog('spend-vouchers', e); }

    console.log('\n================ MULTI-TURN SUMMARY ================');
    console.log(`SS58 Address   : ${address}`);
    console.log(`Channel ID     : ${result.channelId}`);
    console.log(`Turns completed: ${result.turnsOk} chained turns`);
    console.log(`Total G_n      : ${result.totalGn}`);
    console.log(`Settle TX      : ${result.settleTx}`);
    console.log(`Balance        : ${formatFlop(balStart)} -> ${formatFlop(balEnd)} FLOP`);
    if (vou) {
      const unitsRaw = (vou.streams || []).reduce((a, s) => a + toRawBigInt(s.totalUnits || 0), 0n);
      const mints = (vou.streams || []).reduce((a, s) => a + Number(s.mints || 0), 0);
      console.log(`Total Vouchers : ${formatFlop(unitsRaw, 6)} units (${mints} mints)`);
    }
    console.log('======================================================');
  } finally {
    await Promise.race([api.disconnect().catch((e) => debugLog('spend-rpc', e)), sleep(3000)]);
  }
}

main().then(() => process.exit(0)).catch((e) => { console.error('ERROR:', e?.message || e); process.exit(1); });