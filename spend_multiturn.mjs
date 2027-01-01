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
import { cryptoWaitReady, decodeAddress, randomAsU8a } from '@polkadot/util-crypto';
import { hexToU8a, u8aToHex } from '@polkadot/util';
import {
  atomicWriteJson, candidateOrder, debugLog, effectiveChannelDuration, endpointHostBlocked, expandHome, fetchChannelRecord, fetchVoucherTotals, canonicalJobPlan, filterAndRankMiners, formatFlop, getConfig, hasSessionChallenge, isMinerSessionFailure, liveOfferDecision, minerFinishTier, minerServingGate, SERVING_GATE, channelSettleOutcome, settlementVerification,
  adaptiveTurnPlan, mergeSignedOffersBySource, forceOpenPlan, getPassphrase, isSafeEndpoint, numArg, offerSupportsTurns, missingSpendOptions, parseSpendArgs, resolveSpendOpenMode, parseFlopToRaw, readJsonSafe, readJsonStrict, resolveChannelEscrowRaw, resolveSessionTimeoutMs, signedOfferMatches, splitList, toRawBigInt, validateSessionInfoProof,
} from './lib/common.mjs';
import { allowanceBudgetBlocks, allowanceDecision, allowanceWaitTimeoutMs, BRAKE_BLOCK_SECONDS_EST, channelAffordable, closeDeliveryBudget, closeEscalationDecision, closeFailureDecision, closeScanFromBlock, DEFAULT_MAX_DURATION_SECONDS, effectiveAllowanceCap, effectiveTurnTarget, estimateCurrentBlock, extractTxHash, formatChannelWindow, pendingChannelDecision, preflightDecision, recentOpenChannelCount, preTurnCapDecision, spendBalanceGate, stageRetryDecision } from './lib/guard.mjs';
import { gatherJournalEvidence, gatherPreflight, reconcileOpen } from './lib/reconcile.mjs';
import { connectVerifiedRpc, rpcUrlsForScheme } from './lib/rpc.mjs';
import { EXIT_UNKNOWN, isTerminalJournal, journalDecision, resumeCheckpointDecision, retiredCap0Decision, retiredSessionDecision, terminalJournalRestoreState } from './lib/journal.mjs';
import { loadSdkInternal } from './lib/sdk.mjs';
import { PROMPTS, buildRepeatPrompt, buildNaturalPrompt, estimateNaturalPromptTokens } from './lib/dossier.mjs';
import { enrichMinerCaps } from './lib/miner_caps.mjs';
import {
  batchedStorageApi, corroborateEnclaveKey, directOpenConstants, directOpenPlan, directProofExpectation, directRowGate, outbidTip, recentDirectTips,
} from './lib/direct-open.mjs';
import { createRoomWatch } from './lib/direct-watch.mjs';
import { withFileLockSync } from './lib/file-lock.mjs';
import { prepareMortalOpen, readSigningContext, broadcastSignedOpen, makeOpenEvidence } from './lib/open-transport.mjs';
import { resolveAdaptiveTip } from './lib/auto-tip.mjs';
import { wrapAckTransport } from './lib/ack-retry.mjs';
import { attemptForceSettle, earlyForceSettleTrigger, forceSettleFallbackEnabled, forceSettleYieldDecision, hungLegExhaustedDecision } from './lib/force-settle.mjs';
import { acquireNonceLock } from './lib/nonce-lock.mjs';
import { closePollDecision, closeReadinessDecision, closeRetryBackoffMs, closeWatchdogMs, createCloseDelivery, guardedCloseSubmit, requireSettledClose } from './lib/close-delivery.mjs';
import { verifySignedOffers } from './lib/offer-verify.mjs';
import { maxUnackedFence, normalizeTurnRecords, reackSeededPrefix, resumeTurnDecision, seedSessionFromCheckpoint, serializeTurnRecord } from './lib/resume-turns.mjs';

// Internal compute-channel modules are not public SDK exports; they are
// loaded through the pinned-version adapter in lib/sdk.mjs.
const cc = await loadSdkInternal();
const { sameSessionAccount } = cc.directSession;
const { SessionKey, ready: cryptoReady, verify: verifySignature } = cc.crypto;
const { signOfferAcceptance, sessionOfferMessage } = cc.offers;
const { ChannelSession } = cc.session;
const { STRUCTURED_CHAT_TURN_VERSION, encodeChatTurnEnvelope, evaluateReceiptTiming, u8aEq } = cc.protocol;
const { decodeTextTurnOutput } = cc.transportHttp;
const { forceSettlePayable, receiptMessage, turnAckMessage, MerkleAccumulator, reconstructLeafVersioned } = cc.transcript;
const { createDirectSessionRuntime } = cc.directSessionChain;
const { renderDirectChat } = cc.directChat;
const { assertFeeMultiplierWithin, readNextFeeMultiplier } = cc.feeGuard;
const { offerOpenCall, forceOpenCall, bareOpenCall } = cc.chain;
const { assertFinalizedHeadFresh, SPEND_ERA_PERIOD } = cc.flopSubmitter;
const { readMinerCapacity, readMinerCapacityState, minerCapacity } = cc.capacityReservation;
const { offerFromRow } = cc.offerRow;
const { requestSessionInfoProof, verifyProvenSessionInfo } = cc.peerInfo;

// Endpoint config: env defaults, CLI flags override in parseArgs/main.
const config = getConfig();
let RPCS = config.rpcs;
let FLOPMESH_MINERS = config.flopmeshMiners;
let INDEXER_URL = config.indexer;
let OFFER_INDEXER_URLS = config.offerIndexerUrls;
let READER = config.reader;
let READERS = config.readers;
let FAUCET = config.faucet;
let PENDING_OPEN_PATH = path.join(os.homedir(), '.flop', 'pending-open.json');
let JOURNAL_PATH = path.join(os.homedir(), '.flop', 'open-journal.json');
let BLACKLIST = config.blacklist;
const BAN_CACHE_PATH = path.join(os.homedir(), '.flop', 'miner-bans.json');
const DIRECT_KEYS_PATH = path.join(os.homedir(), '.flop', 'direct-enclave-keys.json');

function loadBannedMiners() {
  try {
    if (!fs.existsSync(BAN_CACHE_PATH)) return new Set();
    const j = JSON.parse(fs.readFileSync(BAN_CACHE_PATH, 'utf8'));
    const now = Date.now();
    return new Set(Object.entries(j || {}).filter(([, exp]) => Number(exp) > now).map(([k]) => k.toLowerCase()));
  } catch (e) { debugLog('miner-bans', e); return new Set(); }
}

function banMiner(addr, minutes = 60) {
  try { withFileLockSync(BAN_CACHE_PATH, () => {
    const dirPath = path.dirname(BAN_CACHE_PATH);
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    let j = {};
    try { if (fs.existsSync(BAN_CACHE_PATH)) j = JSON.parse(fs.readFileSync(BAN_CACHE_PATH, 'utf8')) || {}; } catch (e) { debugLog('miner-bans', e); }
    const now = Date.now();
    for (const [k, exp] of Object.entries(j)) { if (Number(exp) <= now) delete j[k]; }
    j[String(addr).toLowerCase()] = now + minutes * 60 * 1000;
    atomicWriteJson(BAN_CACHE_PATH, j);
  }); } catch (e) { debugLog('miner-bans', e); }
}


// Cooperative-settlement outcomes ledger: who actually FINISHES AND
// SIGNS with us (user, 2026-12-23). Cooperative settlement is what
// counts: agent + miner both sign, miner credited with verified Gn,
// agent voucher mints from the same work. Timeout/forced/own-channel
// earns the miner nothing and earns us nothing, so a miner who only
// accepts is a liability. Recorded per miner and per operator;
// minerFinishTier (lib/common.mjs) ranks proven signers first and
// recent close/session failures last. Machine restarts and RPC
// failures are NOT recorded as miner failures.
const OUTCOMES_PATH = path.join(os.homedir(), '.flop', 'miner-outcomes.json');
function loadMinerOutcomes() {
  try {
    const j = JSON.parse(fs.readFileSync(OUTCOMES_PATH, 'utf8'));
    return { miners: j?.miners || {}, operators: j?.operators || {} };
  } catch { return { miners: {}, operators: {} }; }
}
function recordMinerOutcome(target, kind, totalGn = 0, details = {}) {
  try { withFileLockSync(OUTCOMES_PATH, () => {
    const outcomes = loadMinerOutcomes();
    const now = Date.now();
    const channelId = details?.channelId ? String(details.channelId) : null;
    let changed = false;
    const bump = (bucket, key) => {
      if (!key) return;
      const e = bucket[key] || (bucket[key] = {});
      // Adaptive ledger (2026-12-25): timestamped events are the
      // evidence adaptiveOutcomeProbability decays. Legacy counters
      // are seeded once as aggregate events at their last known
      // timestamp (or 24h ago when unknown) so old history is not
      // lost when the first new event lands. Counters below stay
      // maintained for finish-tier/back-compat readers.
      if (!Array.isArray(e.events) || e.events.length === 0) {
        const seeded = [];
        const seed = (seedKind, count, at) => {
          if (Number(count) > 0) seeded.push({
            kind: seedKind, count: Number(count),
            at: Number(at) || now - 24 * 3600_000, legacy: true,
          });
        };
        seed('coop-settle', e.coopSettles, e.lastCoopAt);
        seed('session-fail', e.sessionFails, e.lastFailAt);
        seed('close-fail', e.closeFails, e.lastFailAt);
        seed('close-expiry', e.closeExpiries, e.lastCloseExpiryAt);
        seed('ack-truncate', e.ackTruncates, e.lastAckTruncateAt);
        e.events = seeded;
      }
      // One outcome per channel+kind: resume/restart replays must
      // not double-count a settle or a failure.
      if (channelId && e.events.some(
          (x) => x?.kind === kind && x?.channelId === channelId)) return;
      if (kind === 'coop-settle') {
        e.coopSettles = (e.coopSettles || 0) + 1;
        e.coopGn = (e.coopGn || 0) + Number(totalGn || 0);
        e.lastCoopGn = Number(totalGn || 0);
        e.lastCoopAt = now;
      } else if (kind === 'ack-truncate') {
        e.ackTruncates = (e.ackTruncates || 0) + 1;
        e.lastAckTruncateAt = now;
      } else if (kind === 'close-fail') {
        e.closeFails = (e.closeFails || 0) + 1; e.lastFailAt = now;
      } else if (kind === 'session-fail') {
        e.sessionFails = (e.sessionFails || 0) + 1; e.lastFailAt = now;
      } else if (kind === 'close-expiry') {
        // Ambiguous expiry before cooperative close: ranking risk
        // only, never closeFails/lastFailAt/ban. Deduped by
        // channelId so resume/restart cannot double-count it.
        const ids = Array.isArray(e.closeExpiryChannelIds)
          ? e.closeExpiryChannelIds : [];
        if (channelId && ids.includes(channelId)) return;
        e.closeExpiries = (e.closeExpiries || 0) + 1;
        e.lastCloseExpiryAt = now;
        if (channelId) e.closeExpiryChannelIds = [...ids, channelId].slice(-8);
      } else if (kind === 'ack-latency') {
        const blocks = Math.max(0, Math.floor(Number(details?.ackLatencyBlocks) || 0));
        const rows = Array.isArray(e.ackLatencies) ? e.ackLatencies : [];
        if (channelId && rows.some((r) => r?.channelId === channelId)) return;
        e.ackLatencies = [...rows, { channelId, blocks, at: now }].slice(-8);
        e.lastAckLatencyBlocks = blocks;
        e.lastAckLatencyAt = now;
      } else if (kind === 'session-success' || kind === 'ack-success') {
        e.sessionSuccesses = (e.sessionSuccesses || 0) + 1;
        e.lastSessionSuccessAt = now;
      } else {
        return;
      }
      const event = { kind, at: now, channelId };
      const numeric = (field, value) => {
        const n = Number(value);
        if (Number.isFinite(n) && n !== 0) event[field] = n;
      };
      numeric('count', details?.count);
      numeric('turns', details?.turns);
      numeric('totalGn', totalGn);
      numeric('voucher', details?.voucher);
      numeric('capital', details?.capital);
      numeric('allowanceRatio', details?.allowanceRatio);
      numeric('ackLatencyBlocks', details?.ackLatencyBlocks);
      e.events = [...e.events, event].slice(-40);
      e.endpoint = target?.endpoint || e.endpoint;
      e.updatedAt = now;
      changed = true;
    };
    bump(outcomes.miners, target?.miner);
    bump(outcomes.operators, target?.operator);
    if (!changed) return;
    atomicWriteJson(OUTCOMES_PATH, outcomes);
    const extra = kind === 'ack-latency'
      ? ` ackLatencyBlocks=${Math.max(0, Math.floor(Number(details?.ackLatencyBlocks) || 0))}`
      : channelId ? ` channel=${channelId}` : '';
    console.log(`[outcome] ${kind} miner=${target?.miner} operator=${target?.operator || '?'} totalGn=${totalGn}${extra}`);
  }); } catch (e) { debugLog('miner-outcomes', e); }
}

// Learned allowance ratio (P0 audit 2026-12-24): snapshotCap is
// currentCap divided by a miner/operator-specific ratio (live
// 16/32/40/48/60), not a universal /32. Record the proven ratio once
// per channelId at Open/resume so ranking/gating stop undervaluing
// /16 miners and overvaluing /60 miners. Read-modify-write mirrors
// recordMinerOutcome; dedupe by channelId makes resume idempotent.
function recordAllowanceRatio(target, channelId, snapshotCap, currentCap) {
  try { withFileLockSync(OUTCOMES_PATH, () => {
    const snap = Number(snapshotCap);
    const cur = Number(currentCap);
    if (!(snap > 0) || !(cur > 0) || !channelId) return;
    const ratio = cur / snap;
    if (!Number.isFinite(ratio) || ratio < 4 || ratio > 128) return;
    const outcomes = loadMinerOutcomes();
    const now = Date.now();
    let changed = false;
    const bump = (bucket, key) => {
      if (!key) return;
      const e = bucket[key] || (bucket[key] = {});
      const rows = Array.isArray(e.allowanceRatios) ? e.allowanceRatios : [];
      if (rows.some((r) => r?.channelId === channelId)) return;
      rows.push({ ratio, snapshotCap: snap, currentCap: cur, channelId, at: now });
      e.allowanceRatios = rows.slice(-8);
      e.endpoint = target?.endpoint || e.endpoint;
      e.updatedAt = now;
      changed = true;
    };
    bump(outcomes.miners, target?.miner);
    bump(outcomes.operators, target?.operator);
    if (changed) {
      atomicWriteJson(OUTCOMES_PATH, outcomes);
      console.log(`[allowance-ratio] miner=${target?.miner} operator=${target?.operator || '?'} snapshotCap=${snap} currentCap=${cur} ratio=${ratio.toFixed(2)} channel=${channelId}`);
    }
  }); } catch (e) { debugLog('allowance-ratio', e); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Stage instrumentation + retry budget. SDK 0.19.0 hardcodes 60s aborts in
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
        await sleep(d.delayMs ?? Math.min(10_000, 3_000 * attempt));
      }
    }
  };
}

function positiveCap(v) { try { const n = BigInt(String(v).split('.')[0]); return n > 0n ? n : 0n; } catch { return 0n; } }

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

// Pre-open session gate (0 FLOP): a miner whose /session/info does not
// advertise X-Flop-Session-Challenge can never start a session, so
// escrow must not be locked there (thefmdev Cloudflare 403, 2026-12-23:
// two escrow-0.69 channels opened, 0 turns, session-info failed).
async function sessionChallengeCheck(endpoint, timeoutMs = 8_000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  const started = Date.now();
  try {
    const r = await fetch(`${String(endpoint).replace(/\/$/, '')}/session/info`, {
      headers: { accept: 'application/json', 'user-agent': 'technocore-multiturn/1.0' },
      signal: ctrl.signal,
    });
    // Serving, not announcement: challenge must exist AND answer
    // fast. Live 2026-12-23: serving pool 561-1477ms, busy m60
    // 2974ms, anguschen (queue 29) 3323ms.
    const ms = Date.now() - started;
    return {
      ok: hasSessionChallenge(r.headers) && ms <= SERVING_GATE.maxChallengeMs,
      challenge: hasSessionChallenge(r.headers),
      status: r.status, ms,
    };
  } catch (e) {
    return { ok: false, challenge: false, status: 0, ms: Date.now() - started, error: String(e?.message || e).slice(0, 80) };
  } finally {
    clearTimeout(t);
  }
}

// Fresh queue re-check immediately before signing: the directory
// snapshot used for ranking can be minutes old by the time offers /
// calibration / challenge checks finish, and a miner that filled up
// meanwhile is exactly the accept-then-fail pattern. Calibration
// proof (lease measured in days) carries over from discovery; queue
// fields must still pass on a fresh row. Any fetch failure or a
// vanished row fails closed: no fresh proof, no signature.
async function freshServingCheck(target, selfMiner) {
  try {
    const j = await fetchJson(FLOPMESH_MINERS);
    const row = (j.data || []).find((m) => m.miner === target.miner);
    if (!row) return { ok: false, reasons: ['miner vanished from fresh directory'] };
    const gate = minerServingGate(
      { ...row, calibrationActive: target.calibrationActive },
      { selfMiner, requireCalibration: true },
    );
    return { ...gate, row };
  } catch (e) {
    return { ok: false, reasons: [`fresh directory fetch failed: ${String(e?.message || e).slice(0, 80)}`] };
  }
}

async function discoverMiners(opts, api = null, selfMiner = null) {
  const j = await fetchJson(FLOPMESH_MINERS);
  // Calibration active on-chain for EVERY serving candidate, not
  // just rows missing a directory cap. Fail closed: if the chain
  // check cannot run, no candidate is proven, so none may be signed
  // (announcement is not capacity). Resume never reaches here.
  if (!api) throw new Error('No chain API: cannot prove miner calibration active; refusing to sign escrow');
  const rows = await enrichMinerCaps(j.data || [], api, {
    maxEscrow: opts.escrow, minDuration: opts.minDuration, selfMiner,
    maxQueue: SERVING_GATE.maxQueue,
  });
  return filterAndRankMiners(rows, {
    maxEscrow: opts.escrow, blacklist: BLACKLIST, banned: loadBannedMiners(),
    endpointBlacklist: config.endpointBlacklist,
    preferredMiner: opts.miner || null,
    selfMiner, requireCalibration: true, outcomes: loadMinerOutcomes(),
    targetGn: opts.targetGn, maxDuration: opts.maxDuration,
    minDuration: opts.minDuration, closeMarginBlocks: opts.closeMarginBlocks,
    maxTurns: opts.turns, promptTokens: opts.promptTokens,
    minVoucherEstimate: opts.minVoucherEstimate,
      fallbackMinVoucherEstimate: opts.fallbackMinVoucherEstimate,
    minPlannedEscrow: opts.minPlannedEscrow,
    escrowTarget: opts.escrowTarget || 0,
    escrowTargetDuration: opts.escrowTargetDuration,
    escrowTargetMinFinishTier: opts.escrowTargetMinFinishTier,
    tipEstimate: opts.openTipFlop,
  });
}

async function connectWithRetry() {
  const connected = await connectVerifiedRpc(RPCS, {
    log: (line) => console.log(`   ${line}`),
  });
  console.log(
    `Connected to   : ${connected.url} chain=${connected.chain} ` +
    `best=${connected.best} finalized=${connected.finalized} ` +
    `lag=${connected.lag}`);
  return connected.api;
}

async function getFreeBalanceRaw(api, address) {
  const acct = await api.query.system.account(address);
  return toRawBigInt(acct.data.free.toString());
}

async function runMultiTurnChannel(api, pair, target, opts, resume = null) {
  const stage = makeStage(opts.sessionTimeoutMs);
  // On resume the locked escrow is the journal's, not the CLI
  // ceiling: a checkpoint payable above the locked escrow is
  // rejected at close. Fresh opens keep the planned/CLI value.
  const maxFlop = resume?.channelId
    ? resolveChannelEscrowRaw({ journalEscrow: resume.escrow, cliEscrow: opts.escrow })
    : parseFlopToRaw(String(opts.escrow));
  if (!(maxFlop > 0n)) {
    throw new Error(`no usable channel escrow (journal=${resume?.escrow ?? 'n/a'}, cli=${opts.escrow}); refusing to sign`);
  }
  const maxFeeRaw = parseFlopToRaw(String(opts.maxFee));

  let liveApi = api;
  // Adaptive duration: request this miner's own window capped by the
  // recipe ceiling, so an 1800 miner gets an 1800 channel its signed
  // offer can support (gate already proved allowance fits at 1800).
  // A direct open has no offer to fit: its plan already set the window.
  const direct = opts.directPlan || null;
  const effDuration = direct ? direct.blocks
    : effectiveChannelDuration(target, opts.maxDuration);
  const makeRt = (curApi) => createDirectSessionRuntime({
    api: curApi,
    signer: pair,
    miner: target.miner,
    model: target.model,
    endpoint: target.endpoint,
    maxFlop,
    maxTokens: opts.maxTokens,
    maxDurationSeconds: effDuration,
    via: 'auto', // signed offer if published; force-open fallback below
    indexerUrl: INDEXER_URL,
    maxFeeMultiplierRaw: maxFeeRaw,
  });
  // Direct mode did the slow checks before the miner had room.
  const prep = opts.directPrep || null;
  // Setting up a runtime costs two round trips. Until the open is sent, a
  // direct open only needs the prepared one with its own window; the
  // channel then goes on with a fresh runtime.
  let rt = prep?.rt ? { ...prep.rt, maxDuration: BigInt(direct.blocks) } : await makeRt(liveApi);

  const identity = prep ? prep.identity : await stage('resolve-identity', () => rt.resolveIdentity());
  const structuredOnly = prep ? prep.structuredOnly
    : await stage('structured-chat-check', () => rt.structuredChatOnly(identity));
  const wireVersion = structuredOnly ? STRUCTURED_CHAT_TURN_VERSION : 'flop.chat-turn.v1';
  const rendered = wireVersion === STRUCTURED_CHAT_TURN_VERSION;

  const seed = resume?.seed ? hexToU8a(resume.seed) : randomAsU8a(32);
  const key = SessionKey.fromSeed(seed);
  if (resume?.channelId) {
    console.log(`Resuming journaled channel ${resume.channelId} with persisted session seed...`);
    return continueChannel(api, pair, target, opts, rt, identity, key, hexToU8a(resume.channelId), makeRt, liveApi, wireVersion, rendered, resume.checkpoint || null);
  }
  // Fresh-open session-info proof: never run on resume (the
  // resume branch returned above), never after a journal write or
  // open signature. A missing/unready/mismatched proof skips this
  // candidate with zero escrow moved; transient endpoint failures
  // use the same clear skip policy instead of crashing the loop.
  if (!isSafeEndpoint(target.endpoint)) {
    const err = new Error('session-info proof skipped: unsafe miner endpoint; no escrow opened');
    err.code = 'SESSION_INFO_PROOF_REJECTED'; err.channelOpened = false; throw err;
  }
  if (direct && rt.maxDuration !== BigInt(direct.blocks)) {
    throw new Error(`direct window ${direct.blocks} blocks became ${rt.maxDuration}`);
  }
  if (!direct) try {
    const proof = await requestSessionInfoProof(
      target.endpoint, fetch, AbortSignal.timeout(8000));
    const verdict = validateSessionInfoProof(proof, identity.modelHash);
    if (!verdict.ok) throw new Error(verdict.reason);
    console.log(`[session-info-proof] ready miner=${target.miner} modelHash matched`);
  } catch (e) {
    console.log(`[session-info-proof] skip miner=${target.miner}: ${String(e?.message || e).slice(0, 200)}; no escrow opened`);
    const err = new Error(`session-info proof rejected: ${String(e?.message || e).slice(0, 200)}`);
    err.code = 'SESSION_INFO_PROOF_REJECTED'; err.channelOpened = false; throw err;
  }
  // Multi-indexer discovery plus a direct miner quote. Every
  // source is fail-soft and every returned row still passes the
  // same signed-term filter and used-nonce check below.
  const modelHashHex = u8aToHex(identity.modelHash);
  const fetchIndexerOffers = async (host) => {
    try {
      const url = `${host}/api/session-offers?model=${encodeURIComponent(modelHashHex)}&limit=100&lease=1`;
      const response = await fetch(url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(8000), redirect: 'error', credentials: 'omit',
      });
      if (!response.ok) return [];
      const payload = await response.json();
      const rows = Array.isArray(payload) ? payload : payload?.data;
      if (!Array.isArray(rows)) return [];
      return rows.slice(0, 100).flatMap((row) => {
        try { return [offerFromRow(row)]; } catch { return []; }
      });
    } catch { return []; }
  };
  const fetchDirectOffer = async () => {
    if (!isSafeEndpoint(target.endpoint)) return [];
    try {
      const response = await fetch(`${String(target.endpoint).replace(/\/$/, '')}/session/offer`, {
        method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: '{}', signal: AbortSignal.timeout(6000),
        redirect: 'error', credentials: 'omit',
      });
      if (!response.ok) return [];
      const payload = await response.json();
      const rows = Array.isArray(payload) ? payload
        : Array.isArray(payload?.data) ? payload.data : [payload];
      return rows.slice(0, 100).flatMap((row) => {
        try { return [offerFromRow(row)]; } catch { return []; }
      });
    } catch { return []; }
  };
  const [mailboxOffers, indexerGroups, directOffers] = direct ? [[], [], []] : await Promise.all([
    // Fail-soft per source: a mailbox 503/timeout must not cancel
    // the indexer and direct-quote results gathered in parallel.
    rt.offers(identity).catch((e) => {
      debugLog('spend-mailbox-offers', e); return [];
    }),
    Promise.all((OFFER_INDEXER_URLS || []).map(fetchIndexerOffers)),
    fetchDirectOffer(),
  ]);
  // Indexer and direct-quote rows are only decoded by offerFromRow;
  // verify miner signatures exactly like SDK verifiedDirectOffers
  // and drop forged rows before selection (bugfix 5). Mailbox rows
  // come from the SDK runtime offer path.
  const offerVerifyOpts = {
    genesisHash: api.genesisHash.toU8a(), sessionOfferMessage,
    verify: verifySignature, decodeAddress,
  };
  const indexerOffers = verifySignedOffers(indexerGroups.flat(), offerVerifyOpts);
  const verifiedDirect = verifySignedOffers(directOffers, offerVerifyOpts);
  const discoveredOffers = mergeSignedOffersBySource({
    direct: verifiedDirect, mailbox: mailboxOffers, indexer: indexerOffers,
  });
  console.log(`[offers] sources mailbox=${mailboxOffers.length} indexers=${indexerOffers.length} direct=${verifiedDirect.length}/${directOffers.length} deduped=${discoveredOffers.length}`);
  let headBlock = null;
  try {
    const header = await api.rpc.chain.getHeader();
    headBlock = BigInt(header.number.toString());
  } catch (e) { debugLog('spend-offer-head', e); }
  const offers = discoveredOffers.filter(({ offer }) => signedOfferMatches(offer, {
    sameMiner: sameSessionAccount(offer.miner, target.miner),
    sameModel: u8aEq(offer.modelHash, identity.modelHash),
    precision: identity.precision,
    maxEscrowRaw: maxFlop,
    minDurationSeconds: rt.maxDuration,
    minTurns: opts.minTurns,
    headBlock,
    expiryBufferBlocks: 64n,
  }));
  // Directory signed_offer is an announcement (boarders12
  // advertised one, no live matching offer, force-opened
  // 2026-12-24). Log why mailbox offers did not match so the
  // next audit sees the exact filter instead of guessing.
  if (!offers.length && !direct) {
    const mine = discoveredOffers.filter(({ offer }) =>
      sameSessionAccount(offer.miner, target.miner));
    const why = { forward: 0, model: 0, precision: 0, minEscrow: 0, duration: 0, turns: 0 };
    for (const { offer } of mine) {
      if (offer.forward) why.forward++;
      else if (!u8aEq(offer.modelHash, identity.modelHash)) why.model++;
      else if (offer.precision !== identity.precision) why.precision++;
      else if (!(offer.minEscrow <= maxFlop)) why.minEscrow++;
      else if (!(offer.maxDuration >= rt.maxDuration)) why.duration++;
      else if (!offerSupportsTurns(offer, opts.minTurns)) why.turns++;
    }
    console.log(`[offers] discovered=${discoveredOffers.length} thisMiner=${mine.length} matching=0 rejected=${JSON.stringify(why)} wantDuration>=${rt.maxDuration} escrow=${opts.escrow} minTurns=${opts.minTurns} directorySignedOffer=${target.signed_offer === true}`);
  }
  // Direct quotes stay ahead of public offers (merge order above);
  // check usedOfferNonces on-chain (free, 0 gas).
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
  // No signed offer: cheap directory miners (offerOnly=false) publish
  // none; they are opened permissionlessly via forceOpen + miner
  // forceAck. offerOnly miners keep requiring a signed offer.
  if (!signed && opts.offerOnly) {
    console.log(`[offers] offer-only: skip miner=${target.miner} endpoint=${target.endpoint}; no matching live signed offer, no force-open, no escrow opened`);
    const err = new Error('offer-only: no matching live signed offer; no escrow opened');
    err.code = 'NO_SIGNED_OFFER';
    err.channelOpened = false;
    throw err;
  }
  let forcePlan = signed || direct ? null : forceOpenPlan(target, opts);
  if (!signed && !forcePlan && !direct) {
    throw new Error(`Miner has no matching live signed offer for this escrow/duration/${opts.minTurns} min turns`);
  }
  // Live-offer probe: directory signed_offer is only an announcement.
  // If this candidate's mailbox has no matching live offer and later
  // gated candidates remain unprobed, defer force-open (no escrow, no
  // journal) and let the caller probe the next candidate for a signed
  // open first. Deferred candidates stay as force-open fallback.
  const offerDecision = direct ? 'open-direct' : liveOfferDecision({
    hasSignedOffer: Boolean(signed),
    strict: !opts.deferForceOpen,
    probesUsed: opts.offerProbesUsed || 0,
    candidatesRemaining: opts.offerCandidatesRemaining || 0,
    maxProbes: 5,
    offerOnly: Boolean(opts.offerOnly), openMode: opts.openMode,
  });
  if (offerDecision === 'defer-force') {
    console.log(`[offers] defer force-open miner=${target.miner} endpoint=${target.endpoint}; probing next gated candidate for a live signed offer first (no escrow opened)`);
    const err = new Error('force-open deferred for live signed-offer probe');
    err.code = 'FORCE_OPEN_DEFERRED';
    err.channelOpened = false;
    throw err;
  }
  if (signed) {
    console.log(`[offers] live signed offer miner=${target.miner} source=${signed.source || '?'} maxTurns=${signed.offer.maxTurns} maxDuration=${signed.offer.maxDuration} minEscrow=${signed.offer.minEscrow}`);
  }
  let forceNonce = forcePlan || direct ? BigInt(u8aToHex(randomAsU8a(8))) : null;
  if (forcePlan) {
    console.log(`No signed offer; force-open fallback (maxTurns=${forcePlan.maxTurns}, duration=${effDuration}, escrow=${opts.escrow})`);
  }

  let openCall = direct ? bareOpenCall({
    miner: target.miner, modelHash: identity.modelHash,
    measuredRoot: identity.measuredRoot,
    decodePolicyHash: identity.decodePolicyHash,
    precision: identity.precision, enclaveKey: prep.enclaveKey,
    agentKey: key.publicKey, escrow: maxFlop, maxTurns: direct.maxTurns,
    maxDuration: rt.maxDuration, reattestEvery: 1, nonce: forceNonce,
  }) : signed ? (() => {
    const accepted = {
      agent: rt.agentAddress,
      offer: signed.offer,
      measuredRoot: identity.measuredRoot,
      decodePolicyHash: identity.decodePolicyHash,
      agentKey: key.publicKey,
      escrow: maxFlop,
    };
    return offerOpenCall({
      ...accepted,
      minerSignature: signed.minerSignature,
      agentSignature: signOfferAcceptance(rt.genesisHash, accepted, key),
    });
  })() : forceOpenCall({
    miner: target.miner, modelHash: identity.modelHash,
    measuredRoot: identity.measuredRoot,
    decodePolicyHash: identity.decodePolicyHash,
    precision: identity.precision, agentKey: key.publicKey,
    escrow: maxFlop, maxTurns: forcePlan.maxTurns,
    maxDuration: rt.maxDuration, reattestEvery: 1, nonce: forceNonce,
  });

  // Check miner calibration on-chain first (free, 0 gas) — skip cap=0 / calibrationBlocked miners
  if (!direct && !await rt.minerCalibrated()) {
    throw new Error('Miner calibration inactive / cap=0 (skipped before channel open)');
  }
  assertFeeMultiplierWithin(prep?.signing ? prep.signing.feeMultiplier : await rt.nextFeeMultiplier?.(), maxFeeRaw, 'multi-turn open');

  if (direct && opts.dryRun) {
    // Every check above ran for real; price the exact call unsigned.
    const [method, args] = openCall;
    const info = await api.tx.computeChannel[method](...args).paymentInfo(rt.agentAddress);
    console.log(`[dry-run] ${method} would cost fee ${formatFlop(toRawBigInt(String(info.partialFee)))} FLOP + tip`);
    console.log('[dry-run] OK — no channel opened, no transaction sent.');
    return { dryRun: true };
  }

  // C3: snapshot existing open channels before submitting, so an error
  // during submit can be reconciled: if a new channel appeared (or the
  // reader cannot prove none did), never try another miner / escrow.
  const openChannelIds = async () => {
    const chRes = await fetchJson(`${READER}/api/compute-channels?agent=${rt.agentAddress}`);
    if (!Array.isArray(chRes?.data)) throw new Error('unexpected reader response');
    return new Set(chRes.data.filter((c) => c.status === 'open').map((c) => String(c.channelId)));
  };
  let preOpenIds = null;
  // Only a fallback for an open without a journal; the slow reader call
  // would cost a direct open its room.
  if (!direct) try { preOpenIds = await openChannelIds(); } catch (e) { debugLog('spend-open-reconcile', e); }

  console.log(`Opening 1 compute channel on-chain (journaled mortal-era prepare era=${opts.openEraPeriod || 64} tip=${opts.openTipFlop || 0} FLOP, HTTPS+main rebroadcast)...`);
  let openedTx;
  let openHttpsApi = null;
  // Account-nonce lock shared with force-settle/recover submits:
  // held from signing (nonce assignment) until open outcome is
  // proven, so no other process can reuse this nonce meanwhile.
  const releaseNonceLock = await acquireNonceLock();
  try {
    // Open transport (2026-12-24): five consecutive one-shot WSS
    // broadcasts timed out and died unincluded. Prepare mirrors SDK
    // signMortal but keeps the signed bytes; the identical tx is
    // rebroadcast over HTTPS author_submitExtrinsic + WSS until
    // finalized evidence proves opened/dead/unknown. Same hash, same
    // nonce, same era -- rebroadcast can never open a second channel.
    if (prep) openHttpsApi = prep.httpsApi;
    else try {
      openHttpsApi = (await connectVerifiedRpc(
        rpcUrlsForScheme(RPCS, 'https'),
        { log: (line) => console.log(`   ${line}`) })).api;
    } catch (e) {
      console.log(`   [open-transport] HTTPS connect failed (${String(e.message).slice(0, 80)}); WSS leg only`);
    }
    const openApi = openHttpsApi || api;
    // A direct open signs on the node that showed the room first.
    const signApi = prep ? prep.api : openApi;
    const openTipDecision = prep ? prep.tip : await resolveAdaptiveTip({
      api: openApi,
      fallbackApis: openHttpsApi && api && api !== openHttpsApi ? [api] : [],
      baseTipFlop: opts.openTipFlop || 0,
      maxTipFlop: opts.openTipMaxFlop || 0,
      targetCall: { section: 'computeChannel', method: openCall[0] },
      log: (line) => console.log(`   ${line}`),
    });
    const effectiveOpenTipFlop = openTipDecision.tipFlop;
    const prepareOpen = () => {
      const [method, args] = openCall;
      return prepareMortalOpen({
        api: signApi, pair, method, args,
        assertFresh: assertFinalizedHeadFresh,
        context: prep?.signing || null,
        eraPeriod: BigInt(opts.openEraPeriod || Number(SPEND_ERA_PERIOD)),
        tipRaw: parseFlopToRaw(String(effectiveOpenTipFlop)),
        // Signed-offer opens must die in the pool before the offer
        // itself expires: era 256 let tx 0xba391fdb... land 40
        // blocks past offer.expiry on 2026-12-29, reverting
        // OfferExpired and burning fee+tip. prepareMortalOpen caps
        // the era to offer.expiry and refuses an offer too close
        // to expiry (OFFER_EXPIRY_TOO_CLOSE) before signing.
        maxValidBlock: signed ? BigInt(signed.offer.expiry) : null,
      });
    };
    let prepared;
    try {
      prepared = await prepareOpen();
    } catch (prepareErr) {
      // Offer too close to expiry to sign safely. In force mode,
      // fall back to forceOpen for the same miner (no offer expiry,
      // full configured era) instead of signing a transaction that
      // can only revert OfferExpired or die in the pool. An
      // offerOnly miner is never force-opened (forceOpenPlan null):
      // the refusal stands as a plain pre-open failure and the
      // candidate loop moves on with no escrow opened. In offer
      // mode there is no fallback by definition.
      const fallbackPlan = prepareErr?.code === 'OFFER_EXPIRY_TOO_CLOSE' &&
        signed && opts.openMode === 'force'
        ? forceOpenPlan(target, opts) : null;
      if (!fallbackPlan) throw prepareErr;
      console.log(`[offers] signed offer expiry ${signed.offer.expiry} too close to sign; force-open fallback for miner=${target.miner} (maxTurns=${fallbackPlan.maxTurns}, duration=${effDuration}, escrow=${opts.escrow})`);
      signed = null;
      forcePlan = fallbackPlan;
      forceNonce = BigInt(u8aToHex(randomAsU8a(8)));
      openCall = forceOpenCall({
        miner: target.miner, modelHash: identity.modelHash,
        measuredRoot: identity.measuredRoot,
        decodePolicyHash: identity.decodePolicyHash,
        precision: identity.precision, agentKey: key.publicKey,
        escrow: maxFlop, maxTurns: forcePlan.maxTurns,
        maxDuration: rt.maxDuration, reattestEvery: 1, nonce: forceNonce,
      });
      prepared = await prepareOpen();
    }
    if (prep) {
      const ms = Date.now() - prep.seenAt;
      console.log(`   [direct-open] signed ${ms}ms after the block that showed room`);
      // Room is taken in the very next block. Once that one exists, an open
      // can only burn its fee.
      if (!prep.inTime()) {
        const err = new Error(`signed too late to win the room (${ms}ms); not sent, no fee`);
        err.code = 'DIRECT_TOO_SLOW'; err.channelOpened = false; throw err;
      }
    }
    // Write-ahead journal BEFORE broadcast: seed + tx identity + era.
    atomicWriteJson(JOURNAL_PATH, {
      state: 'prepared', address: rt.agentAddress, miner: target.miner,
      operator: target.operator || null,
      model: target.model, endpoint: target.endpoint,
      escrow: String(opts.escrow),
      offerNonce: String(signed ? signed.offer.nonce : forceNonce),
      offerMaxTurns: direct ? direct.maxTurns
        : signed ? signed.offer.maxTurns : forcePlan.maxTurns,
      openVia: direct ? 'direct' : signed ? 'offer' : 'force',
      openTransport: openHttpsApi ? 'https+main-rebroadcast' : 'main-rebroadcast',
      openTipFlop: String(effectiveOpenTipFlop),
      minTurns: opts.minTurns, maxTurns: opts.turns,
      seed: u8aToHex(seed), agentKey: u8aToHex(key.publicKey),
      txHash: prepared.txHash, accountNonce: String(prepared.accountNonce),
      eraBirth: String(prepared.eraBirth), eraPeriod: String(prepared.eraPeriod),
      channelId: null, at: new Date().toISOString(),
    });
    const submitters = [
      ...(openHttpsApi ? [{ name: 'https', submit: (bytes) => openHttpsApi.rpc.author.submitExtrinsic(bytes) }] : []),
      { name: 'main-rpc', submit: (bytes) => api.rpc.author.submitExtrinsic(bytes) },
      ...(prep ? prep.feeds.filter((feed) => feed.api !== api).map((feed) => ({
        name: feed.name, submit: (bytes) => feed.api.rpc.author.submitExtrinsic(bytes) })) : []),
    ];
    const result = await broadcastSignedOpen({
      prepared, submitters,
      evidence: makeOpenEvidence({ api: openApi, address: rt.agentAddress, prepared, readers: READERS }),
      // Era 256 needs ~8min to prove dead; deadline scales with era.
      maxMs: Math.max(360_000, Number(prepared.eraPeriod) * 2_500 + 180_000),
      log: (m) => console.log(m),
    });
    if (result.outcome === 'dead') {
      const j = readJsonSafe(JOURNAL_PATH) || {};
      atomicWriteJson(JOURNAL_PATH, { ...j, state: 'dead' });
      if (result.reason === 'tx dispatch failed on chain') {
        // Fee burned on-chain (e.g. OfferNonceUsed on a raced public
        // offer). Ban the exact miner that failed dispatch now, even
        // if the candidate loop continues to another miner: the
        // supervisor only sees the final journal, which by then may
        // name a different miner. A direct open only lost a race for
        // room: the miner is fine, and openDirect already drops it for
        // the rest of this run.
        if (!direct) banMiner(target.miner, 30);
      }
      throw new Error(`open tx provably dead (${result.reason}, tx ${prepared.txHash}, broadcasts=${result.broadcasts}); no escrow opened`);
    }
    if (result.outcome !== 'opened') {
      const err = new Error(`open outcome UNKNOWN (${result.reason}, tx ${prepared.txHash}); journal preserved at ${JOURNAL_PATH} — stopping total, no second value-moving tx`);
      err.channelOpened = true; err.unreconciledOpen = true;
      throw err;
    }
    openedTx = { channelId: hexToU8a(result.channelId), txHash: result.txHash };
    const j = readJsonSafe(JOURNAL_PATH) || {};
    atomicWriteJson(JOURNAL_PATH, { ...j, state: 'confirmed', channelId: result.channelId,
      ...(result.ackDeadline ? { ackDeadline: String(result.ackDeadline) } : {}) });
  } catch (openErr) {
    console.log(`   Open error: ${String(openErr?.message || openErr).slice(0, 300)}`);
    // Never abandon an unconfirmed open: poll tx inclusion over HTTPS,
    // reader, and chain storage until the outcome is proven. Only a
    // proven not-opened outcome may try another miner.
    const journal = readJsonSafe(JOURNAL_PATH);
    const txHash = journal?.txHash || extractTxHash(openErr?.message || openErr);
    if (!journal || isTerminalJournal(journal)) {
      // Prepare died before writing this attempt's journal (absent file,
      // or a previous terminal channel still on disk). Broadcast only
      // happens after the journal write, so this attempt provably
      // opened nothing: plain pre-open failure, retry miner. The old
      // path reconciled for ~2min under the open lock (2026-12-23 w4
      // force-open prepare failure, no journal file at all).
      throw openErr;
    }
    if (journal?.txHash) {
      const ev = await gatherJournalEvidence(journal, rt.agentAddress, READERS, RPCS);
      const jd = journalDecision({ journal, ...ev });
      console.log(`   [journal] outcome=${jd.outcome}${jd.reason ? ` (${jd.reason})` : ''}`);
      if (jd.outcome === 'dead') {
        atomicWriteJson(JOURNAL_PATH, { ...journal, state: 'dead' });
        throw openErr;
      }
      if (jd.outcome === 'resume') {
        atomicWriteJson(JOURNAL_PATH, { ...journal, state: 'confirmed', channelId: jd.channelId,
          ...(ev.ackDeadline ? { ackDeadline: String(ev.ackDeadline) } : {}) });
        return continueChannel(api, pair, target, opts, rt, identity, key, hexToU8a(jd.channelId), makeRt, liveApi, wireVersion, rendered);
      }
      const err = new Error(`open outcome UNKNOWN (tx ${txHash}); journal preserved at ${JOURNAL_PATH} — stopping total, no second value-moving tx`);
      err.channelOpened = true; err.unreconciledOpen = true;
      throw err;
    }
    console.log(`   Open outcome unconfirmed${txHash ? ` (tx ${txHash})` : ''} — reconciling before any further escrow...`);
    const rec = await reconcileOpen({
      txHash, beforeIds: preOpenIds ? [...preOpenIds] : null,
      address: rt.agentAddress, readers: READERS, rpcs: RPCS,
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
  } finally {
    // Success, dead, unknown, and reconcile-return paths all
    // release the HTTPS open API; channel work continues on the
    // main api/runtime, never on openHttpsApi.
    if (openHttpsApi && !prep) await Promise.race([openHttpsApi.disconnect().catch(() => {}), sleep(2000)]);
    await releaseNonceLock();
  }
  const channelId = openedTx.channelId;
  console.log(`Channel opened : ${u8aToHex(channelId)}`);
  prep?.release();
  // The channel is open: a failed setup must not look like a failed open.
  if (prep?.rt) {
    try { rt = await makeRt(liveApi); } catch (e) { debugLog('direct-runtime', e); }
  }
  return continueChannel(api, pair, target, opts, rt, identity, key, channelId, makeRt, liveApi, wireVersion, rendered);
}

async function continueChannel(api, pair, target, opts, rt, identity, key, channelId, makeRt, liveApi = api, wireVersion = 'flop.chat-turn.v1', rendered = false, resumeCheckpoint = null) {
  const stage = makeStage(opts.sessionTimeoutMs);
  // Journal escrow first, CLI ceiling last; the on-chain snapshot
  // below overrides both before any checkpoint/session signing.
  let maxFlop = resolveChannelEscrowRaw({
    journalEscrow: readJsonSafe(JOURNAL_PATH)?.escrow, cliEscrow: opts.escrow,
  });
  try {

  let opened;
  let openedBlock;
  let openedSnapshotAtMs = null;
  let remainingBlocks;
  // Force-opened channels sit in PendingAck until the miner forceAcks
  // (ackWindow 600 blocks); offer-opened channels are Open at once.
  let ackDeadline = BigInt((readJsonSafe(JOURNAL_PATH) || {}).ackDeadline || 0);
  let sawPendingAck = false;
  for (let w = 0; w < 900; w++) {
    const { block, channel } = await stage('channel-snapshot', () => rt.snapshot(channelId));
    if (channel && channel.state === 'Open') {
      opened = channel;
      openedBlock = block;
      openedSnapshotAtMs = Date.now();
      remainingBlocks = opened.openedAt + opened.maxDuration - block;
      break;
    }
    if (channel && channel.state === 'PendingAck') {
      sawPendingAck = true;
      if (ackDeadline === 0n) {
        // Deadline recovery: snapshot field first, then the proven
        // ack window (openedAt + 600 blocks; three channels
        // 2026-12-24 matched exactly). Polling with unknown past
        // the deadline burns the slot and hides the failure.
        const snapDeadline = channel.ackDeadline
          || channel.state?.pendingAck?.ackDeadline || null;
        if (snapDeadline) ackDeadline = BigInt(snapDeadline);
        else if (Number(channel.openedAt) > 0) {
          ackDeadline = BigInt(channel.openedAt) + 600n;
          console.log(`[force-ack] ackDeadline recovered as openedAt+600 = ${ackDeadline}`);
        }
        if (ackDeadline > 0n) {
          const j = readJsonSafe(JOURNAL_PATH) || {};
          atomicWriteJson(JOURNAL_PATH, { ...j, state: 'confirmed',
            channelId: u8aToHex(channelId), ackDeadline: String(ackDeadline) });
        }
      }
      if (ackDeadline > 0n && block > ackDeadline) {
        // Terminal journal first: a PendingAck channel past its ack
        // deadline can never Open, and leaving state=confirmed made
        // supervisors resume-loop it every minute (boarders9 +
        // local w0, 2026-12-24). Escrow recovery stays manual,
        // exact-channel, fee-checked, user-approved only.
        const j = readJsonSafe(JOURNAL_PATH) || {};
        atomicWriteJson(JOURNAL_PATH, { ...j, state: 'expired-open',
          channelId: u8aToHex(channelId),
          ackTimeout: { ackDeadline: String(ackDeadline), atBlock: String(block),
            note: 'miner never acked; escrow locked until expireForceOpen, manual fee check + user approval only' } });
        // Miner-attributed: never acked after escrow locked.
        // Record + ban here so BOTH fresh and resume paths count
        // it (resume ack timeouts recorded nothing on 2026-12-24,
        // three miners stayed unranked/unbanned). Flags stop the
        // candidate loop from opening a second escrow.
        recordMinerOutcome(target, 'session-fail', 0, {
          channelId: u8aToHex(channelId),
        });
        banMiner(target.miner, 6 * 60);
        const ackErr = new Error(`miner ack timed out (PendingAck past ackDeadline ${ackDeadline}, block ${block}); escrow locked until expireForceOpen — journal expired-open, no futile resume`);
        ackErr.channelOpened = true; ackErr.ackTimeout = true;
        ackErr.outcomeRecorded = true; ackErr.channelId = u8aToHex(channelId);
        throw ackErr;
      }
      if (w % 30 === 0) console.log(`[force-ack] PendingAck block=${block} ackDeadline=${ackDeadline || 'unknown'}; waiting miner ack...`);
    } else if (channel && channel.state !== 'Open') {
      const j = readJsonSafe(JOURNAL_PATH) || {};
      atomicWriteJson(JOURNAL_PATH, { ...j, state: 'expired-open',
        channelId: u8aToHex(channelId),
        closeEvidence: { reason: `channel state ${channel.state} before Open`, block: String(block), at: new Date().toISOString() } });
      throw new Error(`channel state ${channel.state} before Open — journal expired-open, no futile resume`);
    }
    await rt.pause();
  }
  if (!opened) throw new Error('Channel did not reach Open state at finalized head');
  console.log(formatChannelWindow({ phase: resumeCheckpoint ? 'resume-open' : 'open', block: openedBlock, channel: opened }));
  {
    // Persist the on-chain channel window in the confirmed journal so
    // the supervisor can prove expiry for inactive-slot journals
    // (reserved operator release) instead of blocking forever.
    const j = readJsonSafe(JOURNAL_PATH) || {};
    atomicWriteJson(JOURNAL_PATH, { ...j, state: 'confirmed',
      channelId: u8aToHex(channelId),
      ...(positiveCap(opened.snapshotCap) > 0n && !j.snapshotCap
        ? { snapshotCap: String(opened.snapshotCap) } : {}),
      openedAt: String(opened.openedAt),
      maxDuration: String(opened.maxDuration),
      expiryBlock: String(BigInt(opened.openedAt) + BigInt(opened.maxDuration)) });
  }
  const journalAtOpen = readJsonSafe(JOURNAL_PATH) || {};
  // The on-chain escrow is the absolute truth for what this channel
  // locked; the journaled escrow is next. The CLI --escrow is only
  // a fresh-open ceiling and must never become a resumed checkpoint
  // payable above the locked escrow.
  const channelEscrowRaw = resolveChannelEscrowRaw({
    onChainEscrowRaw: opened.escrow,
    journalEscrow: journalAtOpen.escrow,
    cliEscrow: opts.escrow,
  });
  if (!(channelEscrowRaw > 0n)) {
    const err = new Error('channel escrow unproven from chain, journal, and CLI; refusing to sign a checkpoint payable');
    err.channelOpened = true;
    throw err;
  }
  if (channelEscrowRaw !== maxFlop) {
    console.log(`[escrow] channel escrow ${formatFlop(channelEscrowRaw)} FLOP overrides CLI --escrow ${opts.escrow} for checkpoint/session payable`);
  }
  maxFlop = channelEscrowRaw;
  const escrowLabel = formatFlop(maxFlop, 18).replace(/0+$/, '').replace(/\.$/, '');
  const outcomeTarget = {
    ...target, operator: target.operator || journalAtOpen.operator || null,
  };
  if (sawPendingAck) {
    // Proven PendingAck -> Open latency in blocks. Only recorded
    // when this process observed PendingAck, so a resume that
    // first sees Open after downtime does not fabricate latency.
    recordMinerOutcome(outcomeTarget, 'ack-latency', 0, {
      channelId: u8aToHex(channelId),
      ackLatencyBlocks: Math.max(0,
        Math.floor(Number(openedBlock) || 0) - Math.floor(Number(opened.openedAt) || 0)),
    });
  }
  recordAllowanceRatio(
    { ...target, operator: target.operator || journalAtOpen.operator || null },
    u8aToHex(channelId), opened.snapshotCap, opened.currentCap);
  const turnPlan = adaptiveTurnPlan({
    maxTurns: opts.turns, minTurns: opts.minTurns,
    offerMaxTurns: journalAtOpen.offerMaxTurns,
  });
  const effectiveMaxTurns = turnPlan.effectiveMaxTurns;
  const allowanceCap = effectiveAllowanceCap(opened);
  // Dynamic budget: window minus close margin when age is known
  // (proof channel: 3600-900=2700 blocks, not fixed safe-blocks);
  // safe-blocks remains the fail-closed fallback for unknown age.
  const budgetAtOpen = allowanceBudgetBlocks({
    safeBlocks: BigInt(opts.safeBlocks),
    openedAt: opened.openedAt, maxDuration: opened.maxDuration,
    currentBlock: openedBlock, closeMarginBlocks: BigInt(opts.closeMarginBlocks),
  });
  if (allowanceCap > 0n) {
    console.log(`[allowance-budget] cap=${allowanceCap} Gn/block x ${budgetAtOpen.budgetBlocks} ${budgetAtOpen.budgetSource} blocks = ${allowanceCap * budgetAtOpen.budgetBlocks} Gn target (turns brake here; safe-blocks fallback=${opts.safeBlocks})`);
  }

  let turnsOk = 0;
  let totalGn = 0n;
  let checkpointClaim = null;
  let session = null;
  let resumeTurns = false;
  let resumePrefixTurns = [];
  let resumeTransport = null;
  let resumeReackAttempted = false;
  let turnRecords = [];
  if (resumeCheckpoint) {
    // Verified prefix checkpointed in the journal. Keep its claim as
    // the fallback, then try to continue turns when the persisted
    // turn records rebuild the accumulator root exactly and the
    // window still fits close margin + buffer. Restart truncation
    // (40-turn channel settled at turn 5, 2026-12-24) is the bug
    // this fixes; any resume-turn failure falls back to this claim.
    // Never session-open again here: the miner host is already bound
    // to the channel, and session-open after verified turns hit 409
    // retirement on 2026-12-21.
    turnsOk = resumeCheckpoint.turnsOk;
    totalGn = resumeCheckpoint.totalGn;
    turnRecords = resumeCheckpoint.turnRecords || [];
    checkpointClaim = {
      channelId,
      finalRoot: hexToU8a(resumeCheckpoint.finalRoot),
      aggregateGn: totalGn,
      payable: maxFlop,
      agentReceiptSig: key.sign(receiptMessage(channelId, hexToU8a(resumeCheckpoint.finalRoot), totalGn, maxFlop)),
      claimedMeasuredRoot: hexToU8a(resumeCheckpoint.claimedMeasuredRoot),
      transcriptRef: null,
    };
    const decision = resumeTurnDecision({
      checkpoint: resumeCheckpoint, effectiveMaxTurns,
      remainingBlocks, closeMarginBlocks: opts.closeMarginBlocks,
    });
    resumeTurns = decision.resume;
    console.log(resumeTurns
      ? `[checkpoint] resume-turns from ${turnsOk} verified turns, total_Gn=${totalGn} (${decision.reason}; no session-open)`
      : `[checkpoint] resume allowance/close: ${turnsOk} verified turns, total_Gn=${totalGn} (${decision.reason}; no session-open)`);
  }
  if (!resumeCheckpoint || resumeTurns) {
  try {
  const info = await stage('session-info', () => rt.info(channelId, key, opened.enclaveKey));
  if (!info.isReady || !info.modelIdentity) {
    throw new Error('Miner /session/info not ready after channel open');
  }

  // Ack/checkpoint 502 retry: boarders12+7 truncated at turn 8 on a
  // single transient /session/ack 502. Same deterministic ack,
  // fresh signed headers per attempt (see lib/ack-retry.mjs).
  const transport = wrapAckTransport(rt.transport(channelId, key, remainingBlocks), {
    log: (m) => console.log(m),
  });
  resumeTransport = transport;
  session = ChannelSession.fromOpenChannel({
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

  if (resumeTurns) {
    const seeded = seedSessionFromCheckpoint(session, resumeCheckpoint, channelId, {
      MerkleAccumulator, reconstructLeafVersioned, hexToU8a, u8aToHex,
    });
    resumePrefixTurns = seeded.prefixTurns || [];
    console.log(`[checkpoint] accumulator rebuilt root=${seeded.finalRoot}; continuing at turn ${seeded.turnsOk + 1}/${effectiveMaxTurns} without session-open`);
  }
  try {
    if (!resumeTurns) await stage('session-open', () => rt.open(channelId, key));
  } catch (e) {
    // cap0 + 409 retirement + 0 turns: channel can never earn; mark
    // journal retired-cap0 (evidence kept, escrow tracked to expiry)
    // so the worker slot frees instead of looping resume forever.
    const d = retiredCap0Decision({
      snapshotCap: opened.snapshotCap, journalSnapshotCap: journalAtOpen.snapshotCap, sessionOpenError: String(e?.message || e),
      turnsOk: 0, hasCheckpoint: false, channelId: u8aToHex(channelId),
      escrow: escrowLabel, openedAt: opened.openedAt, maxDuration: opened.maxDuration,
    });
    if (d.retire) {
      const j = readJsonSafe(JOURNAL_PATH) || {};
      atomicWriteJson(JOURNAL_PATH, { ...j, state: 'retired-cap0',
        retired: { channelId: d.channelId, escrow: d.escrow, openedAt: Number(opened.openedAt),
          maxDuration: Number(opened.maxDuration), expiryBlock: d.expiryBlock,
          snapshotCap: 0, reason: d.reason, at: new Date().toISOString() } });
      console.log(`[retired-cap0] channel ${d.channelId} escrow ${d.escrow} expiryBlock=${d.expiryBlock} — slot freed, escrow tracked for refund after expiry`);
      const err = new Error(`channel retired-cap0 ${d.channelId} (snapshotCap=0, session-open 409 retirement, 0 turns)`);
      err.retiredCap0 = true;
      throw err;
    }
    // Positive-cap channel retired by miner after a killed session:
    // count separate 409 resume attempts in the journal; retire on
    // the 3rd so the slot frees instead of looping until expiry.
    const sd = retiredSessionDecision({
      sessionOpenError: String(e?.message || e), turnsOk: 0, hasCheckpoint: false,
      priorAttempts: journalAtOpen.retirement409Attempts || 0,
      channelId: u8aToHex(channelId), escrow: escrowLabel,
      openedAt: opened.openedAt, maxDuration: opened.maxDuration,
    });
    if (sd.attempts > (journalAtOpen.retirement409Attempts || 0)) {
      const j = readJsonSafe(JOURNAL_PATH) || {};
      if (sd.retire) {
        atomicWriteJson(JOURNAL_PATH, { ...j, state: 'retired-session',
          retirement409Attempts: sd.attempts,
          retired: { channelId: sd.channelId, escrow: sd.escrow, openedAt: Number(opened.openedAt),
            maxDuration: Number(opened.maxDuration), expiryBlock: sd.expiryBlock,
            snapshotCap: String(opened.snapshotCap), reason: sd.reason, at: new Date().toISOString() } });
        console.log(`[retired-session] channel ${sd.channelId} escrow ${sd.escrow} expiryBlock=${sd.expiryBlock} — slot freed, escrow tracked for refund/recover after expiry`);
        const err = new Error(`channel retired-session ${sd.channelId} (${sd.reason})`);
        err.retiredSession = true;
        throw err;
      }
      atomicWriteJson(JOURNAL_PATH, { ...j, retirement409Attempts: sd.attempts });
      console.log(`[retirement-409] attempt ${sd.attempts}/3 for channel ${sd.channelId}; resume will retry`);
    }
    throw e;
  }
  // Serve proof for the adaptive ledger, half-weight because a
  // later coop-settle on this same channel is the full proof.
  // Deduped by channelId in recordMinerOutcome.
  recordMinerOutcome(outcomeTarget, 'session-success', totalGn, {
    channelId: u8aToHex(channelId), turns: turnsOk, count: 0.5,
  });
  } catch (setupErr) {
    if (!resumeTurns) throw setupErr;
    // Prefix claim stays untouched in checkpointClaim/journal.
    console.log(`[checkpoint] resume-turns setup failed (${String(setupErr?.message || setupErr).slice(0, 160)}); falling back to allowance/close of ${turnsOk}-turn prefix`);
    resumeTurns = false;
    session = null;
  }
  }
  if (!resumeCheckpoint || resumeTurns) {
  const messages = [];
  let lastTurnTokens = 0;
  const naturalPromptMode = opts.promptMode === 'natural';
  const repeatPromptText = opts.repeatPrompt && !naturalPromptMode ? buildRepeatPrompt(opts.promptTokens || 30000) : null;
  if (naturalPromptMode) console.log(`[natural-prompt] seeded varied table task, ~${opts.promptTokens || 30000} tokens, fresh context every turn, max_tokens=${opts.maxTokens}`);
  else if (repeatPromptText) console.log(`[repeat-prompt] ${repeatPromptText.length} chars (~${Math.round(repeatPromptText.length / 3.3)} tokens) fresh context every turn, max_tokens=${opts.maxTokens}`);

  // Actual best head for the brake, one bounded read per turn
  // (turns take tens of seconds, so this is not hot-path RPC).
  // Best head is the safe side for expiry: it is ahead of finalized.
  // On RPC failure, estimate from the proven Open-snapshot anchor at
  // a calibrated conservative block time; never resurrect the old
  // 1 block/sec-from-turn-start age that truncated W2 at 21/32.
  let lastKnownBlock = BigInt(openedBlock || 0);
  const currentBlockForBrake = async () => {
    try {
      const header = await Promise.race([
        api.rpc.chain.getHeader(),
        sleep(3000).then(() => { throw new Error('best-head read timeout'); }),
      ]);
      const block = BigInt(header.number.toString());
      if (block > lastKnownBlock) lastKnownBlock = block;
      return { block: lastKnownBlock, source: 'best-head' };
    } catch (e) {
      debugLog('brake-current-block', e);
      const estimated = estimateCurrentBlock({
        anchorBlock: openedBlock, anchorAtMs: openedSnapshotAtMs,
      });
      const block = estimated > lastKnownBlock ? estimated : lastKnownBlock;
      return { block, source: 'estimate' };
    }
  };
  let observedTurnMs = 0;
  let observedTurnCount = 0;
  const expectedTurnBlocks = () => {
    const avgMs = observedTurnCount > 0
      ? observedTurnMs / observedTurnCount : 60_000;
    return BigInt(Math.ceil(avgMs / 1000 / BRAKE_BLOCK_SECONDS_EST));
  };
  const brakeDecision = async () => {
    const current = await currentBlockForBrake();
    return preTurnCapDecision({
      turnsOk, totalGn, snapshotCap: opened.snapshotCap, currentCap: opened.currentCap,
      safeBlocks: BigInt(opts.safeBlocks),
      openedAt: opened.openedAt, authoredOpenedAt: opened.authoredOpenedAt,
      maxDuration: opened.maxDuration, currentBlock: current.block,
      currentBlockSource: current.source,
      expectedTurnBlocks: expectedTurnBlocks(),
      closeMarginBlocks: BigInt(opts.closeMarginBlocks),
    });
  };
  const logBrake = (brake, phase) => {
    console.log(`[brake] phase=${phase} turns=${turnsOk} stop=${brake.stop} reason=${brake.stopReason || 'none'} currentBlock=${brake.currentBlock} source=${brake.currentBlockSource || 'unknown'} remainingBlocks=${brake.remainingBlocks ?? 'unknown'} closeMargin=${brake.closeMarginBlocks} waitBlocks=${brake.waitBlocks ?? 'unknown'} occupancyBlocks=${brake.occupancyBlocks} requiredBlocks=${brake.requiredBlocks ?? 'unknown'} totalGn=${totalGn} nextGn~${brake.avgGnPerTurn} projectedGn=${brake.projectedGn} cap=${brake.capGnPerBlock}/blk targetGn=${brake.targetGn}`);
  };
  for (let t = turnsOk; t < effectiveMaxTurns; t++) {
    const userPrompt = naturalPromptMode
      ? buildNaturalPrompt(opts.promptTokens || 30000, `${u8aToHex(channelId)}:${t + 1}`)
      : (repeatPromptText || PROMPTS[t % PROMPTS.length]);
    if (repeatPromptText || naturalPromptMode) messages.length = 0; // fresh ~30k context per turn, no accumulation
    messages.push({ role: 'user', content: userPrompt });

    // Pre-turn allowance/window brake: projected Gn must fit the
    // allowance budget, and the later of allowance wait / next-turn
    // occupancy plus close margin must fit the real remaining window.
    const brake = await brakeDecision();
    if (turnsOk >= 1) logBrake(brake, 'pre-turn');
    if (brake.stop) {
      messages.pop();
      console.log(`  -> Adaptive brake (${brake.stopReason}) at ${turnsOk} turns — proceeding to settle!`);
      break;
    }

    // Exact context-window safety brake: track metered tokens (receipt.gN / 30) safely below 32,768
    const promptText = messages.map((m) => String(m.content || '')).join('\n');
    const estPromptTokens = naturalPromptMode
      ? estimateNaturalPromptTokens(promptText)
      : Math.ceil(promptText.length / 4.0);
    const nextProjTokens = ((repeatPromptText || naturalPromptMode) ? estPromptTokens : Math.max(estPromptTokens, lastTurnTokens)) + opts.maxTokens + 300;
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
            throw new Error(`TARIFF_LIMIT: payable ${formatFlop(nextPayable)} > escrow ${escrowLabel}`);
          }
          if (rendered) renderDirectChat(turn, req);
        }, (receipt, checkpoint) => {
          // Durable verified-prefix checkpoint before ack: a crash or
          // WSS death after this turn resumes at allowance/close.
          const claim = checkpoint();
          const j = readJsonSafe(JOURNAL_PATH) || {};
          const prior = normalizeTurnRecords(
            j.checkpoint?.turnRecords, j.checkpoint?.turnsOk, j.checkpoint?.totalGn) || turnRecords;
          const rec = serializeTurnRecord(receipt);
          const records = rec && rec.turnIndex === prior.length
            ? [...prior, rec]
            : (rec && prior[rec.turnIndex] ? prior : null);
          if (records) turnRecords = records;
          atomicWriteJson(JOURNAL_PATH, {
            ...j, state: 'confirmed', channelId: u8aToHex(channelId),
            checkpoint: {
              stage: 'allowance_close', channelId: u8aToHex(channelId),
              turnsOk: session.turnsVerified(), totalGn: String(claim.aggregateGn),
              finalRoot: u8aToHex(claim.finalRoot),
              claimedMeasuredRoot: u8aToHex(claim.claimedMeasuredRoot),
              ...(records && records.length === session.turnsVerified()
                ? { turnRecords: records } : {}),
              at: new Date().toISOString(),
            },
          });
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
          console.log(`  -> Turn verified (${turnsOk}) but ack failed (${String(turnErr?.message || turnErr).slice(0, 100)}) — proceeding to settle, not re-sending. Miner banned 60m for new channels.`);
          recordMinerOutcome(target, 'ack-truncate', totalGn, {
            channelId: u8aToHex(channelId), turns: turnsOk,
          });
          banMiner(target.miner, 60);
          stopAll = true;
          break;
        }
        turnsOk = verifiedNow;
        totalGn = session.aggregateGn();
        console.log(`[stage ${new Date().toISOString()}] turn-${t + 1} attempt ${retry} FAILED after ${Date.now() - turnStart}ms: ${String(turnErr?.message || turnErr).slice(0, 160)}`);
        const m = String(turnErr?.message || turnErr);
        const fence = resumeTurns && !resumeReackAttempted
          ? maxUnackedFence(turnErr) : null;
        if (fence && retry < 8) {
          // Restart landed between checkpoint persist and ack delivery.
          // Re-ack the seeded suffix accounting for the miner's unacked
          // Gn, post the cumulative checkpoint, then retry this same
          // turn. Blind re-ack on every resume would conflict with an
          // ack that already landed, so this is fence-triggered only.
          resumeReackAttempted = true;
          try {
            const reacked = await reackSeededPrefix({
              session, transport: resumeTransport, channelId,
              prefixTurns: resumePrefixTurns,
              unackedGn: fence.unackedGn, totalGn,
              payable: forceSettlePayable(
                rt.basePerTurn, turnsOk, totalGn, opened.pricePerGn),
              deps: { turnAckMessage, evaluateReceiptTiming },
              log: (msg) => console.log(msg),
            });
            console.log(`  [checkpoint] MaxUnackedGn fence re-acked turns=${reacked.acked.join(',') || 'none'} alreadyAcked=${reacked.alreadyAcked.join(',') || 'none'} checkpoint=${reacked.checkpointPosted}; retrying turn ${t + 1}`);
            continue;
          } catch (reackErr) {
            console.log(`  [checkpoint] MaxUnackedGn re-ack failed (${String(reackErr?.message || reackErr).slice(0, 140)}); keeping ${turnsOk} verified turns — proceeding to settle`);
          }
        }
        const isUnknownChan = /unknown channel|session\/open/i.test(m);
        const isAuthExpired = /401|unauthorized/i.test(m);
        // "turn 0 timed out after 60000ms" must count as transient: the
        // old /timeout/ regex missed "timed out" and killed the resume.
        const isTransient = isUnknownChan || isAuthExpired || /429|Pre-lock|queue/i.test(m) ||
          stageRetryDecision({ error: turnErr, elapsedMs: Date.now() - turnStart, budgetMs: opts.sessionTimeoutMs }).retry;
        if (isTransient && retry < 8 && Date.now() - turnStart < opts.sessionTimeoutMs) {
          console.log(`  [Turn #${t + 1} retry ${retry}] ${isUnknownChan ? 'Re-open /session/open...' : 'Miner momentarily busy'} — waiting 6s before retry...`);
          await sleep(6000);
          if (isAuthExpired) { try { await rt.info(channelId, key, opened.enclaveKey); } catch (e) { debugLog('spend-turn', e); } }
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
    observedTurnMs += Date.now() - turnStart;
    observedTurnCount += 1;
    turnsOk = session.turnsVerified();
    totalGn = session.aggregateGn();
    lastTurnTokens = Math.ceil(Number(receipt.gN || 0) / 30);
    const payable = forceSettlePayable(rt.basePerTurn, turnsOk, totalGn, opened.pricePerGn);
    const pct = Number((payable * 100n) / maxFlop);
    console.log(`  Turn ${String(turnsOk).padStart(2, ' ')}/${effectiveMaxTurns} OK | turn_Gn=${receipt.gN} | total_Gn=${totalGn} | tariff=${formatFlop(payable)}/${escrowLabel} FLOP (${pct}%)`);

    if (pct >= 75) {
      console.log('  -> Cumulative tariff reached ~75%+ of escrow — proceeding to settle!');
      break;
    }
    // Post-turn brake must carry the same actual window data as the
    // pre-turn brake: without it the budget fell back to fixed
    // safe-blocks and stopped the proof channel at 5 turns.
    const postBrake = await brakeDecision();
    logBrake(postBrake, 'post-turn');
    if (postBrake.capGnPerBlock > 0n && totalGn >= postBrake.targetGn) {
      console.log(`  -> total_Gn (${totalGn}) reached allowance budget target (${postBrake.capGnPerBlock}/block x ${postBrake.budgetBlocks} ${postBrake.budgetSource} blocks) — proceeding to settle!`);
      break;
    }
    if (turnsOk === 1 && allowanceCap > 0n) {
      console.log(`[allowance-budget] effective turn target ~${effectiveTurnTarget({ requestedTurns: effectiveMaxTurns, capGnPerBlock: allowanceCap, avgGnPerTurn: totalGn, budgetBlocks: postBrake.budgetBlocks })} of ${effectiveMaxTurns} requested (min ${opts.minTurns}) at cap=${allowanceCap} budget=${postBrake.budgetBlocks} ${postBrake.budgetSource} blocks`);
    }
    await sleep(1500);
  }

  } // end session/turns (skipped only on prefix-only checkpoint resume)

  if (turnsOk === 0) {
    throw new Error('No turns succeeded before settlement');
  }
  if (checkpointClaim && session && turnsOk > (resumeCheckpoint?.turnsOk || 0)) {
    // Resume-turns added verified turns past the prefix: close with
    // the full session claim, not the prefix fallback.
    checkpointClaim = null;
    console.log(`[checkpoint] resume-turns advanced ${resumeCheckpoint.turnsOk} -> ${turnsOk} turns, total_Gn=${totalGn}`);
  }
  if (!checkpointClaim && session) {
    const claim = session.forceSettlement();
    const j = readJsonSafe(JOURNAL_PATH) || {};
    atomicWriteJson(JOURNAL_PATH, {
      ...j, state: 'confirmed', channelId: u8aToHex(channelId),
      checkpoint: {
        stage: 'allowance_close', channelId: u8aToHex(channelId),
        turnsOk, totalGn: String(totalGn),
        finalRoot: u8aToHex(claim.finalRoot),
        claimedMeasuredRoot: u8aToHex(claim.claimedMeasuredRoot),
        ...(normalizeTurnRecords(turnRecords, turnsOk, totalGn)
          ? { turnRecords } : {}),
        turnsDone: true,
        at: new Date().toISOString(),
      },
    });
    console.log(`[checkpoint] ${turnsOk} verified turns checkpointed for allowance/close resume`);
  }
  console.log(formatChannelWindow({ phase: 'turns-done', block: openedBlock, channel: opened }));

  // Wait until the on-chain calibration allowance (cap * dur) is
  // TRULY >= totalGn!
  // IMPORTANT: Never call closeCooperative before totalGn <= cap * dur;
  // closing too early makes the chain reject the miner settle!
  console.log(`\nWaiting for finalized settlement allowance for ${turnsOk} turns (total_Gn=${totalGn})...`);
  // Allowance polling over HTTPS RPC only: WSS from this machine
  // disconnects 1006 and killed the allowance wait mid-flight
  // (2026-12-21). HTTPS snapshot failures retry with backoff and
  // reconnect; they never kill the process or re-run turns.
  let httpsApi = null;
  let httpsRt = null;
  const connectHttpsRt = async () => {
    if (httpsApi) await Promise.race([httpsApi.disconnect().catch(() => {}), sleep(2000)]);
    httpsApi = (await connectVerifiedRpc(
      rpcUrlsForScheme(RPCS, 'https'),
      { log: (line) => console.log(`   ${line}`) })).api;
    httpsRt = await makeRt(httpsApi);
    return httpsRt;
  };
  let scanFrom;
  let lastKnownBlock = opened.openedAt;
  let lastLogAt = 0;
  let httpsFails = 0;
  const allowanceWaitMaxMs = allowanceWaitTimeoutMs({ maxDuration: opened.maxDuration });
  const allowanceWaitMaxMin = Math.round(allowanceWaitMaxMs / 60_000);
  const allowanceStart = Date.now();
  for (;;) {
    if (Date.now() - allowanceStart > allowanceWaitMaxMs) {
      // Never close before allowance is proven satisfied: the chain
      // rejects an early settle and the miner close then hangs into
      // retirement. Checkpoint is already journaled; resume retries
      // allowance/close without new escrow or turns.
      throw new Error(`allowance wait exceeded ${allowanceWaitMaxMin}m without satisfaction — checkpoint preserved, resume will retry allowance/close (no early close)`);
    }
    let snap;
    try {
      if (!httpsRt) await connectHttpsRt();
      snap = await httpsRt.snapshot(channelId);
      httpsFails = 0;
    } catch (httpsErr) {
      httpsFails++;
      console.log(`   [allowance] HTTPS snapshot retry (${httpsFails}: ${String(httpsErr?.message || httpsErr).slice(0, 60)}) — waiting 6s...`);
      httpsRt = null;
      await sleep(6000);
      continue;
    }
    const { block, channel } = snap;
    if (block !== undefined && block !== null) lastKnownBlock = block;
    const journalCap = (readJsonSafe(JOURNAL_PATH) || {}).snapshotCap;
    const decision = allowanceDecision({ block, channel, totalGn, fallbackSnapshotCap: positiveCap(opened.snapshotCap) > 0n ? opened.snapshotCap : journalCap });
    if (decision.status === 'closed') {
      // Channel left Open after a previous close attempt whose
      // response was lost (e.g. WSS 1006). Non-Open alone is NOT
      // cooperative-settle proof (Expired/ForceSettled also leave
      // Open without minting): main() records coop-settle only
      // after mintDelta > 0 verification (attribution hygiene
      // audit, 2026-12-24).
      console.log('   Channel already non-Open on-chain — mint verification in main decides settle attribution.');
      return { channelId: u8aToHex(channelId), turnsOk, totalGn, settleTx: '(settled-by-miner)', target: { miner: target.miner, operator: target.operator || null, endpoint: target.endpoint, model: target.model } };
    }
    if (decision.status === 'impossible') {
      throw new Error(`Miner calibration allowance (cap=${decision.capGnPerBlock} * maxDur=${channel.maxDuration}) cannot cover total_Gn=${totalGn}`);
    }
    if (decision.status === 'expired') {
      recordMinerOutcome(outcomeTarget, 'close-expiry', totalGn, {
        channelId: u8aToHex(channelId), turns: turnsOk,
      });
      const j = readJsonSafe(JOURNAL_PATH) || {};
      atomicWriteJson(JOURNAL_PATH, { ...j, state: 'expired-open',
        channelId: u8aToHex(channelId), expiryBlock: String(decision.expiryBlock),
        closeEvidence: { reason: 'channel expired before cooperative close', block: String(block), totalGn: String(totalGn), at: new Date().toISOString() } });
      const err = new Error(`channel expired before cooperative close (block ${block} > expiry ${decision.expiryBlock}); escrow locked, manual fee-checked recover only — journal expired-open, no futile resume`);
      err.code = 'CHANNEL_EXPIRED_OPEN';
      throw err;
    }
    if (decision.status === 'satisfied') {
      console.log(`   Allowance satisfied! (${decision.allowanceGn} >= ${totalGn} G_n at block ${block})`);
      console.log(formatChannelWindow({ phase: 'allowance-satisfied', block, channel }));
      scanFrom = block;
      break;
    }
    const now = Date.now();
    if (now - lastLogAt >= 15_000) {
      console.log(`   [allowance] ${decision.allowanceGn} / ${totalGn} G_n (cap=${decision.capGnPerBlock}, ~${decision.remainingBlocks} blocks remaining)...`);
      console.log(formatChannelWindow({ phase: 'allowance', block, channel }));
      lastLogAt = now;
    }
    await sleep(6000);
  }
  // Refresh session auth challenge before /session/close (important after long multi-turn runs)
  // Close over the HTTPS runtime when available: the WSS leg from this
  // machine disconnects 1006 mid-close (observed 2026-12-22 w1), while
  // allowance polling already proved the HTTPS leg.
  let closeRt = httpsRt || rt;
  const expiryBlock = BigInt(opened.openedAt) + BigInt(opened.maxDuration);
  const markCloseUnknown = (reason, snap) => {
    const j = readJsonSafe(JOURNAL_PATH) || {};
    atomicWriteJson(JOURNAL_PATH, { ...j, state: 'close-unknown',
      channelId: u8aToHex(channelId), expiryBlock: String(expiryBlock),
      closeEvidence: { reason, block: snap?.block !== undefined ? String(snap.block) : null,
        state: snap?.channel?.state || null, totalGn: String(totalGn), at: new Date().toISOString() } });
  };
  const freshCloseSnapshot = async () => {
    try {
      if (!httpsRt) { await connectHttpsRt(); closeRt = httpsRt; }
      return await httpsRt.snapshot(channelId);
    } catch (snapErr) {
      console.log(`   [close] HTTPS snapshot failed (${String(snapErr?.message || snapErr).slice(0, 90)}); reconnecting HTTPS runtime...`);
      httpsRt = null;
      try {
        await connectHttpsRt();
        closeRt = httpsRt;
        return await httpsRt.snapshot(channelId);
      } catch (retryErr) {
        console.log(`   [close] HTTPS snapshot retry failed (${String(retryErr?.message || retryErr).slice(0, 90)})`);
        return null;
      }
    }
  };
  // Poll finalized chain state without resubmitting close delivery.
  // Returns closed / expired (past expiry + 90-block grace) / timeout.
  const pollCloseState = async ({ maxPollMs, label, stopAtRemainingBlocks = null }) => {
    const started = Date.now();
    let lastSnap = null;
    for (;;) {
      const snap = await freshCloseSnapshot();
      if (snap) {
        lastSnap = snap;
        // Block-based stop (audit H5): polling to the critical
        // window ends at the target remaining lifetime even when
        // blocks arrive faster than the wall-clock budget assumed.
        const decision = closePollDecision({
          block: snap.block,
          expiryBlock,
          channelState: snap.channel?.state,
          stopAtRemainingBlocks,
        });
        if (decision.action === 'closed') return { closed: true, snap };
        if (decision.action === 'expired') return { expired: true, snap };
        if (decision.action === 'critical') {
          return { critical: true, snap, remainingBlocks: decision.remainingBlocks };
        }
      }
      if (Date.now() - started >= maxPollMs) return { timeout: true, snap: lastSnap };
      console.log(`   [close] ${label}: channel still Open${lastSnap?.block !== undefined ? ` at block ${lastSnap.block}` : ''}, expiry ${expiryBlock}; polling finalized state, no close resubmit...`);
      await sleep(6000);
    }
  };

  // Opt-in force-settle fallback (FLOP_FORCE_SETTLE_FALLBACK=1, default
  // off). Called only on terminal cooperative-close paths where the
  // channel is still Open. Returns true when force_settle was posted
  // (journal already close-unknown with the evidence); false = skipped
  // or failed and the caller continues with the existing behaviour.
  let submitCloseRef = null;
  // Mixed hung-leg + 409/CLOSE_EXPIRED: escalation exhausted when
  // watchdog cap is used up, or on terminal paths once at least one
  // watchdog leg hung and later bounded retries failed fast.
  const hungExhausted = (terminal = false) => hungLegExhaustedDecision({
    legsPending: submitCloseRef?.legsPending ?? 0,
    escalationsUsed: submitCloseRef?.watchdogEscalations ?? 0,
    maxEscalations: submitCloseRef?.maxWatchdogEscalations ?? 0,
    terminal,
  });
  const forceSettleFallback = async (why, snap, { hungLegExhausted = false } = {}) => {
    if (!forceSettleFallbackEnabled(process.env)) return false;
    try {
      if (!httpsRt || !httpsApi) await connectHttpsRt();
      const res = await attemptForceSettle({
        api: httpsApi, chain: httpsRt.chain, channelId, pair,
        claim: session ? session.forceSettlement() : checkpointClaim,
        address: pair.address,
        // Decision: after the watchdog escalation cap is exhausted on a
        // hung SDK leg, force-settle may proceed despite the leg still
        // being pending (it cannot be cancelled; waiting only loses the
        // channel to expiry). attemptForceSettle still re-reads chain
        // state and requires state === 'open' before submitting.
        closeInFlight: hungLegExhausted ? false : !!submitCloseRef?.isInFlight?.(),
        log: (m) => console.log(`   ${m}`),
      });
      if (!res.posted) return false;
      markCloseUnknown(`force-settle posted (${why}); finalize after challengeEnd ${res.challengeEnd} via recover.mjs; tx ${res.txHash}`, snap);
      const j = readJsonSafe(JOURNAL_PATH) || {};
      atomicWriteJson(JOURNAL_PATH, { ...j, forceSettle: {
        txHash: res.txHash, challengeEnd: String(res.challengeEnd), at: new Date().toISOString() } });
      return true;
    } catch (e) {
      console.log(`   [force-settle] fallback error (${String(e?.message || e).slice(0, 100)}); continuing without it`);
      return false;
    }
  };

  const preCloseSnap = await freshCloseSnapshot();
  if (preCloseSnap?.channel && preCloseSnap.channel.state !== 'Open') {
    console.log(`   Channel already ${preCloseSnap.channel.state} on-chain before close — mint verification in main decides settle attribution.`);
    return { channelId: u8aToHex(channelId), turnsOk, totalGn, settleTx: '(settled-by-miner)', target: { miner: target.miner, operator: target.operator || null, endpoint: target.endpoint, model: target.model } };
  }
  // SDK close() rescans finalized events from fromBlock. A fresh Open
  // snapshot proves no settle event exists at/before that block, so
  // scan from there instead of the old allowance block (batch slot2
  // rescanned hundreds of blocks into RPC header errors).
  scanFrom = closeScanFromBlock({ allowanceBlock: scanFrom, freshBlock: preCloseSnap?.block });
  console.log(`   [close] scanFrom=${scanFrom} expiry=${expiryBlock}${preCloseSnap?.block !== undefined ? ` remainingBlocks=${expiryBlock - BigInt(preCloseSnap.block)}` : ''}`);
  // Pre-delivery readiness + single-flight close (avocet audit
  // 2026-12-24): never burn a bounded delivery on a miner that is
  // not advertising the session challenge while lifetime is
  // plentiful (backoff 60s, max 5, then submit anyway; near expiry
  // submit immediately). Queue saturation alone does not block
  // close. And never race SDK close() against a timeout that lets
  // the retry loop resubmit while the underlying close still runs:
  // createCloseDelivery starts one delivery, polls chain state
  // while it is in flight, and only a proven rejection frees the
  // next bounded resubmit.
  const waitCloseReadiness = async () => {
    for (let backoffAttempt = 0; ; backoffAttempt++) {
      let infoOk = true;
      try {
        await closeRt.info(channelId, key, opened.enclaveKey);
      } catch (reInfoErr) {
        infoOk = false;
        console.log(`   Pre-close info refresh failed (${String(reInfoErr.message).slice(0, 80)})`);
      }
      const challenge = await sessionChallengeCheck(target.endpoint);
      const snap = await freshCloseSnapshot();
      if (snap?.channel && snap.channel.state !== 'Open') return { closed: true, snap };
      const remainingBlocks = snap?.block !== undefined
        ? expiryBlock - BigInt(snap.block) : null;
      if (snap?.block !== undefined) {
        scanFrom = closeScanFromBlock({ allowanceBlock: scanFrom, freshBlock: snap.block });
      }
      const decision = closeReadinessDecision({
        challengeOk: infoOk && challenge.challenge,
        remainingBlocks, backoffAttempt,
      });
      console.log(`   [close] readiness infoOk=${infoOk} challenge=${challenge.challenge} status=${challenge.status} remainingBlocks=${remainingBlocks} -> ${decision.action} (${decision.reason})`);
      if (decision.action === 'submit') return { closed: false, snap };
      await sleep(decision.delayMs);
    }
  };

  console.log('Closing & settling channel (cooperative close)...');
  let settlement;
  const submitClose = createCloseDelivery({
    // Empty miner close reply must error, never fall through to
    // SDK implicit forceSettle (bugfix 6).
    closeFn: () => checkpointClaim
      ? guardedCloseSubmit((claim) => closeRt.close(claim, key, scanFrom))(checkpointClaim)
      : session.closeCooperative(guardedCloseSubmit((claim) => closeRt.close(claim, key, scanFrom))),
    pollClosed: async () => {
      const snap = await freshCloseSnapshot();
      return !!(snap?.channel && snap.channel.state !== 'Open');
    },
    // Terminal bound for a hung delivery (audit H6): past expiry
    // plus the 90-block grace the delivery stops as CLOSE_EXPIRED
    // instead of polling an expired Open channel forever.
    isExpired: async () => {
      const snap = await freshCloseSnapshot();
      return !!(snap?.block !== undefined &&
        BigInt(snap.block) > expiryBlock + 90n &&
        snap.channel?.state === 'Open');
    },
    pollMs: 30_000,
    // Long-haul sessions (>= 40 turns) upload a larger TOPLOC
    // transcript on close; give the delivery 300s before the
    // watchdog calls it hung (closeWatchdogMs).
    watchdogMs: closeWatchdogMs(turnsOk),
    maxWatchdogEscalations: 2,
    // Bounded upper wait so an RPC outage after watchdog exhaustion
    // cannot spin createCloseDelivery forever without writing close-unknown.
    maxWaitMs: preCloseSnap?.block !== undefined
      ? Math.min(2 * 60 * 60 * 1000, Math.max(15 * 60 * 1000, Number(expiryBlock - BigInt(preCloseSnap.block)) * 2500 + 5 * 60 * 1000))
      : 45 * 60 * 1000,
    log: (msg) => console.log(`   ${msg}`),
    // Opt-in (FLOP_FORCE_SETTLE_FALLBACK=1): a hung SDK close leg that
    // exhausted the watchdog cap yields early while far from expiry.
    shouldYieldWhenExhausted: forceSettleFallbackEnabled(process.env)
      ? async () => {
          const snap = await freshCloseSnapshot();
          if (!snap?.channel || snap.channel.state !== 'Open' || snap.block === undefined) return false;
          return forceSettleYieldDecision({
            enabled: true, remainingBlocks: expiryBlock - BigInt(snap.block),
          });
        }
      : null,
  });
  submitCloseRef = submitClose;
  // Close delivery/reconciliation policy (batch slot2, 2026-12-24):
  // SDK 0.19 bounds close() by remainingBlocks x 1s expectedBlockTime
  // + 60s, so RECONCILIATION_UNKNOWN can arrive well before real
  // expiry. Ambiguous failures never ban/record close-fail. A miner
  // 409 "close is in progress" means poll chain state only. Other
  // reconciliation failures may resubmit bounded deliveries (8 while
  // >300 blocks remain, else 5; closeDeliveryBudget), each
  // with a fresh scan block, only while >120 blocks of lifetime
  // remain; near/past expiry, poll through expiry + 90-block grace,
  // then journal close-unknown for manual fee-checked recover.
  for (let closeAttempt = 1; ; closeAttempt++) {
    try {
      const readiness = await waitCloseReadiness();
      if (readiness.closed) {
        console.log(`   Channel is already ${readiness.snap.channel.state} on-chain!`);
        settlement = { txHash: '(settled-by-miner)' };
        break;
      }
      settlement = await submitClose();
      break;
    } catch (coopErr) {
      const decision = closeFailureDecision(coopErr);
      console.log(`   Cooperative close attempt ${closeAttempt} failed [${decision.category}] (${String(coopErr.message).slice(0, 110)}), checking on-chain channel state...`);
      const snap = await freshCloseSnapshot();
      if (snap?.channel && snap.channel.state !== 'Open') {
        console.log(`   Channel is already ${snap.channel.state} on-chain!`);
        settlement = { txHash: '(settled-by-miner)' };
        break;
      }
      if (decision.category === 'miner-refusal') {
        recordMinerOutcome(outcomeTarget, 'close-fail', totalGn, {
          channelId: u8aToHex(channelId), turns: turnsOk,
        });
        banMiner(target.miner, 24 * 60);
        if (await forceSettleFallback('miner explicitly refused cooperative close', snap, { hungLegExhausted: hungExhausted(true) })) {
          throw new Error(`Cooperative close explicitly refused by miner (${decision.text.slice(0, 160)}) — close-fail recorded, miner banned 24h, force-settle posted`);
        }
        markCloseUnknown(`miner explicitly refused cooperative close; ${decision.text.slice(0, 240)}`, snap);
        throw new Error(`Cooperative close explicitly refused by miner (${decision.text.slice(0, 160)}) — close-fail recorded, miner banned 24h, journal close-unknown`);
      }
      if (coopErr.code === 'CLOSE_ESCALATION_EXHAUSTED' && forceSettleFallbackEnabled(process.env)) {
        // Hung SDK leg, watchdog cap exhausted, still far from expiry.
        // The leg cannot be cancelled; by explicit decision the
        // fallback proceeds past the in-flight guard on this path only,
        // after re-reading on-chain state === 'open'.
        console.log('   [force-settle] early trigger: hung close delivery exhausted watchdog escalations, channel still Open far from expiry');
        if (await forceSettleFallback('hung close delivery, watchdog escalations exhausted', snap, { hungLegExhausted: true })) {
          throw new Error('Cooperative close stuck; force-settle posted (finalize after challenge window via recover.mjs) — journal close-unknown, miner NOT banned');
        }
        // Not posted: keep the original behaviour (poll expiry+grace).
        const rem = snap?.block !== undefined ? expiryBlock - BigInt(snap.block) : null;
        const budgetMs = rem !== null && rem > 0n
          ? Math.min(2 * 60 * 60 * 1000, Number(rem) * 2500 + 5 * 60 * 1000)
          : 30 * 60 * 1000;
        const polledHung = await pollCloseState({ maxPollMs: budgetMs, label: 'hung close delivery, polling expiry+grace' });
        if (polledHung.closed) {
          console.log(`   Channel is already ${polledHung.snap.channel.state} on-chain!`);
          settlement = { txHash: '(settled-by-miner)' };
          break;
        }
        recordMinerOutcome(outcomeTarget, 'close-expiry', totalGn, {
          channelId: u8aToHex(channelId), turns: turnsOk,
        });
        markCloseUnknown(`hung close delivery; watchdog escalations exhausted; ${decision.text.slice(0, 240)}`, polledHung.snap || snap);
        throw new Error('Cooperative close outcome unknown past expiry+grace — miner NOT banned, journal close-unknown, manual fee-checked recover only (no force-settle)');
      }
      if (coopErr.code === 'CLOSE_EXPIRED') {
        recordMinerOutcome(outcomeTarget, 'close-expiry', totalGn, {
          channelId: u8aToHex(channelId), turns: turnsOk,
        });
        if (await forceSettleFallback('close delivery expired', snap, { hungLegExhausted: hungExhausted(true) })) {
          throw new Error('Cooperative close stuck; force-settle posted (finalize after challenge window via recover.mjs) — journal close-unknown, miner NOT banned');
        }
        markCloseUnknown(`close delivery expired; ${decision.text.slice(0, 240)}`, snap);
        throw new Error('Cooperative close delivery past expiry+grace — miner NOT banned, journal close-unknown, manual fee-checked recover only (no force-settle)');
      }
      const remainingBlocks = snap?.block !== undefined ? expiryBlock - BigInt(snap.block) : null;
      const deliveryBudget = closeDeliveryBudget(remainingBlocks);
      const escalation = closeEscalationDecision({
        category: decision.category,
        remainingBlocks,
        escalations: submitClose.watchdogEscalations,
        maxEscalations: submitClose.maxWatchdogEscalations,
        closeAttempt,
        deliveryBudget,
      });
      if (earlyForceSettleTrigger({
        enabled: forceSettleFallbackEnabled(process.env),
        escalationAction: escalation.action,
        remainingBlocks,
      })) {
        console.log(`   [force-settle] early trigger: ${escalation.reason}; remaining ${remainingBlocks} blocks, channel still Open`);
        if (await forceSettleFallback(`early: ${escalation.reason}`, snap, { hungLegExhausted: hungExhausted(true) })) {
          throw new Error('Cooperative close stuck; force-settle posted (finalize after challenge window via recover.mjs) — journal close-unknown, miner NOT banned');
        }
      }
      if (escalation.action === 'poll-expiry') {
        const label = decision.category === 'in-progress'
          ? 'miner close in progress'
          : 'close outcome unknown near expiry / delivery budget exhausted';
        // Poll through actual expiry + grace even on a 3600-block
        // channel: budget from remaining blocks at a conservative
        // 2.5s/block + 5m, never the SDK's 1s/block assumption.
        const pollBudgetMs = remainingBlocks !== null && remainingBlocks > 0n
          ? Math.min(2 * 60 * 60 * 1000, Number(remainingBlocks) * 2500 + 5 * 60 * 1000)
          : 30 * 60 * 1000;
        console.log(`   [close] ${escalation.reason}; polling expiry+grace (escalations=${submitClose.watchdogEscalations}/${submitClose.maxWatchdogEscalations})...`);
        const polled = await pollCloseState({ maxPollMs: pollBudgetMs, label });
        if (polled.closed) {
          console.log(`   Channel is already ${polled.snap.channel.state} on-chain!`);
          settlement = { txHash: '(settled-by-miner)' };
          break;
        }
        const finalSnap = polled.snap || snap;
        if (polled.expired ||
            (finalSnap?.block !== undefined && BigInt(finalSnap.block) > expiryBlock)) {
          recordMinerOutcome(outcomeTarget, 'close-expiry', totalGn, {
            channelId: u8aToHex(channelId), turns: turnsOk,
          });
        }
        if (await forceSettleFallback(label, finalSnap, { hungLegExhausted: hungExhausted(true) })) {
          throw new Error('Cooperative close stuck; force-settle posted (finalize after challenge window via recover.mjs) — journal close-unknown, miner NOT banned');
        }
        markCloseUnknown(`${label}; category=${decision.category}; ${escalation.reason}; ${decision.text.slice(0, 240)}`, finalSnap);
        throw new Error(`Cooperative close outcome unknown [${decision.category}] past expiry+grace or poll budget — miner NOT banned, journal close-unknown, manual fee-checked recover only (no force-settle)`);
      }
      const escalationPollMs = escalation.action === 'poll-to-critical' &&
          remainingBlocks !== null && remainingBlocks > 600n
        ? Math.min(2 * 60 * 60 * 1000,
            Number(remainingBlocks - 600n) * 2500 + 30_000)
        : closeRetryBackoffMs({
            closeAttempt,
            remainingBlocks,
            escalationAction: escalation.action,
          });
      if (escalation.action !== 'poll-to-critical' &&
          escalationPollMs > 30_000) {
        console.log(`   [close] retry backoff ${Math.round(escalationPollMs / 1000)}s before delivery ${closeAttempt + 1} (remaining ${remainingBlocks} blocks)...`);
      }
      const polled = await pollCloseState({
        maxPollMs: escalationPollMs,
        // Stop by block count at the no-resubmit boundary so a
        // graduated backoff can never sleep past it, whatever the
        // real block rate is.
        stopAtRemainingBlocks: escalation.action === 'poll-to-critical'
          ? (escalation.targetRemainingBlocks ?? 600n) : 120n,
        label: escalation.action === 'poll-to-critical'
          ? 'miner close in progress, polling to critical window before bounded resubmit'
          : 'close escalation, brief poll before resubmit',
      });
      if (polled.closed) {
        console.log(`   Channel is already ${polled.snap.channel.state} on-chain!`);
        settlement = { txHash: '(settled-by-miner)' };
        break;
      }
      if (polled.expired) {
        recordMinerOutcome(outcomeTarget, 'close-expiry', totalGn, {
          channelId: u8aToHex(channelId),
        });
        if (await forceSettleFallback('close escalation past expiry+grace', polled.snap, { hungLegExhausted: hungExhausted() })) {
          throw new Error('Cooperative close stuck; force-settle posted (finalize after challenge window via recover.mjs) — journal close-unknown, miner NOT banned');
        }
        markCloseUnknown(`close escalation past expiry+grace; ${decision.text.slice(0, 240)}`, polled.snap);
        throw new Error('Cooperative close outcome unknown past expiry+grace — miner NOT banned, journal close-unknown, manual fee-checked recover only (no force-settle)');
      }
      // Recheck lifetime after polling (audit H5): the snapshot
      // may have crossed from the critical window into the
      // no-resubmit zone while polling. Resubmitting there only
      // spams a miner whose settle cannot land before expiry.
      const remainingAfterPoll = polled.snap?.block !== undefined
        ? expiryBlock - BigInt(polled.snap.block) : null;
      if (remainingAfterPoll !== null && remainingAfterPoll <= 120n) {
        const label = 'close outcome unknown near expiry / delivery budget exhausted';
        const pollBudgetMs = remainingAfterPoll > 0n
          ? Math.min(2 * 60 * 60 * 1000, Number(remainingAfterPoll) * 2500 + 5 * 60 * 1000)
          : 30 * 60 * 1000;
        console.log(`   [close] remaining ${remainingAfterPoll} blocks after poll; polling expiry+grace, no resubmit...`);
        const expiryPolled = await pollCloseState({ maxPollMs: pollBudgetMs, label });
        if (expiryPolled.closed) {
          console.log(`   Channel is already ${expiryPolled.snap.channel.state} on-chain!`);
          settlement = { txHash: '(settled-by-miner)' };
          break;
        }
        recordMinerOutcome(outcomeTarget, 'close-expiry', totalGn, {
          channelId: u8aToHex(channelId), turns: turnsOk,
        });
        if (await forceSettleFallback(label, expiryPolled.snap || polled.snap, { hungLegExhausted: hungExhausted() })) {
          throw new Error('Cooperative close stuck; force-settle posted (finalize after challenge window via recover.mjs) — journal close-unknown, miner NOT banned');
        }
        markCloseUnknown(`${label}; category=${decision.category}; remainingAfterPoll=${remainingAfterPoll}; ${decision.text.slice(0, 240)}`, expiryPolled.snap || polled.snap);
        throw new Error('Cooperative close outcome unknown past expiry+grace — miner NOT banned, journal close-unknown, manual fee-checked recover only (no force-settle)');
      }
      if (escalation.countEscalation) submitClose.noteEscalation();
      scanFrom = closeScanFromBlock({ allowanceBlock: scanFrom, freshBlock: polled.snap?.block });
      console.log(`   [close] resubmitting delivery ${closeAttempt + 1}/${deliveryBudget} with fresh scanFrom=${scanFrom} (remainingBlocks=${remainingBlocks}, escalations=${submitClose.watchdogEscalations}/${submitClose.maxWatchdogEscalations}; ${escalation.reason})...`);
    }
  }

  if (httpsApi) await Promise.race([httpsApi.disconnect().catch(() => {}), sleep(2000)]);
  // Close delivery returned, but cooperative-settle attribution is
  // recorded in main() only after on-chain mintDelta > 0 proof:
  // a channel can leave Open via Expired/ForceSettled without
  // minting, and that must never raise a miner to finishTier 4.
  return { channelId: u8aToHex(channelId), turnsOk, totalGn, settleTx: settlement.txHash, target: { miner: target.miner, operator: target.operator || null, endpoint: target.endpoint, model: target.model } };
  } catch (afterOpenErr) {
    afterOpenErr.channelOpened = true;
    throw afterOpenErr;
  }
}

async function main() {
  const opts = parseSpendArgs(process.argv.slice(2));
  opts.openMode = resolveSpendOpenMode(opts, process.env);
  opts.offerOnly = opts.openMode === 'offer';
  if (opts.help) {
    console.log('Usage: node spend_multiturn.mjs --escrow <FLOP> --turns <N> --min-turns <N> --max-tokens <N> --max-fee <N> --max-duration <SECONDS> --min-duration <SECONDS> --safe-blocks <N> --close-margin-blocks <N> --open-era-period <N> --open-tip-flop <FLOP> --min-voucher-est <N> --fallback-min-voucher-est <N> --min-planned-escrow <FLOP> --max-parallel <N> --prompt-tokens <N> --prompt-mode <repeat|natural> [--miner SS58] [--open-mode <offer|force|direct>] [--dry-run]');
    process.exit(0);
  }
  const missingOptions = missingSpendOptions(opts);
  if (missingOptions.length) {
    console.error(`Missing required strategy options: ${missingOptions.join(', ')}. ` +
      'Choose values for your own setup; placeholders are not defaults.');
    process.exit(1);
  }
  opts.sessionTimeoutMs = resolveSessionTimeoutMs(process.env, opts.sessionTimeout);
  if (opts.journal) {
    JOURNAL_PATH = opts.journal;
    PENDING_OPEN_PATH = opts.journal.replace(/\.json$/, '.pending.json');
  }
  if (opts.rpc) RPCS = splitList(opts.rpc);
  if (opts.reader) { READERS = splitList(opts.reader); READER = READERS[0].replace(/\/$/, ''); }
  if (opts.flopmeshMiners) FLOPMESH_MINERS = opts.flopmeshMiners;
  if (opts.indexer) INDEXER_URL = opts.indexer.replace(/\/$/, '');
  if (opts.offerIndexerUrls) OFFER_INDEXER_URLS = opts.offerIndexerUrls;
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
  console.log(`Target         : 1 channel · escrow ${opts.escrow} FLOP · adaptive ${opts.minTurns}-${opts.turns} chained turns · max_tokens ${opts.maxTokens}`);

  // Journal gate: a non-final journal means a previous value-moving tx
  // outcome is unproven. Reconcile from chain; resume turns if open,
  // clear only if provably dead, otherwise stop total (EXIT_UNKNOWN).
  // A corrupt/truncated journal file on disk MUST fail closed rather
  // than reading as absent and opening a second escrow blindly.
  const journalLoad = readJsonStrict(JOURNAL_PATH);
  if (journalLoad.corrupt) {
    if (opts.clearPending) {
      atomicWriteJson(JOURNAL_PATH, {
        state: 'dead', clearedByOperator: true, wasCorrupt: true,
        at: new Date().toISOString(),
      });
      console.log('Corrupt journal cleared by explicit --clear-pending.');
    } else {
      console.error(`STOP [corrupt-journal]: ${JOURNAL_PATH} exists on disk but could not be parsed (${journalLoad.error}); refusing to open a second escrow.`);
      process.exit(EXIT_UNKNOWN);
    }
  }
  const journal = journalLoad.data;
  let resume = null;
  const restoredTerminalState = journal?.address === address
    ? terminalJournalRestoreState(journal) : null;
  if (journal?.txHash && restoredTerminalState && journal.state !== restoredTerminalState && !(opts.dryRun && !opts.clearPending)) {
    // Self-heal a clobbered/mislabelled retired state (evidence preserved).
    atomicWriteJson(JOURNAL_PATH, { ...journal, state: restoredTerminalState });
    journal.state = restoredTerminalState;
    console.log(`Journal ${restoredTerminalState} evidence restored (state was clobbered) — slot free.`);
  }
  if (opts.dryRun && !opts.clearPending && journal?.txHash && !isTerminalJournal(journal)) {
    // Dry-run validates candidates only: never resume a channel,
    // never send a signed close, never write the journal (bugfix 3).
    // --clear-pending --dry-run keeps its explicit clear flow below.
    console.log('[dry-run] Open journal present; resume skipped, journal untouched.');
  } else if (journal?.txHash && journal.address === address && !isTerminalJournal(journal) && !opts.clearPending) {
    console.log(`Open journal found (state=${journal.state}, tx ${journal.txHash}) — reconciling from chain...`);
    const ev = await gatherJournalEvidence(journal, address, READERS, RPCS);
    const jd = journalDecision({ journal, ...ev });
    console.log(`[journal] outcome=${jd.outcome}${jd.reason ? ` (${jd.reason})` : ''}`);
    if (jd.outcome === 'dead') {
      atomicWriteJson(JOURNAL_PATH, { ...journal, state: 'dead' });
      journal.state = 'dead';
      console.log('Journaled tx provably dead — cleared, proceeding.');
    } else if (jd.outcome === 'closed-unverified') {
      // Channel proven Closed on chain but Agent mint delta was never
      // verified (reader lag / missing baseline). Terminal for the
      // slot: resuming would loop unknown forever. Evidence stays in
      // the journal for manual mint reconcile; never claim refill or
      // recover from this state blind.
      atomicWriteJson(JOURNAL_PATH, { ...journal, state: 'closed-unverified' });
      console.error('STOP [closed-unverified]: channel is Closed on-chain but voucher mint delta is unverified. Journal preserved for manual reconcile; slot freed, no refill claim.');
      process.exit(EXIT_UNKNOWN);
    } else if (jd.outcome === 'resume') {
      const cp = resumeCheckpointDecision(journal, jd.channelId);
      // Persist proven channel identity + ack deadline BEFORE
      // continueChannel: it reads ackDeadline from the journal,
      // and a restart during PendingAck otherwise loses it again
      // (ackDeadline=unknown polling past deadline, 2026-12-24).
      atomicWriteJson(JOURNAL_PATH, { ...journal, state: 'confirmed',
        channelId: jd.channelId,
        ...(jd.ackDeadline || ev.ackDeadline
          ? { ackDeadline: String(jd.ackDeadline || ev.ackDeadline) } : {}) });
      resume = { channelId: jd.channelId, seed: journal.seed, miner: journal.miner, operator: journal.operator || null, model: journal.model, endpoint: journal.endpoint, escrow: journal.escrow ?? null, checkpoint: cp.mode === 'allowance_close' ? cp : null };
      console.log(`Channel ${jd.channelId} proven open — will resume ${resume.checkpoint ? (resume.checkpoint.turnRecords ? 'turns from checkpoint records, prefix claim fallback (no session-open)' : 'allowance/close from checkpoint (no session-open)') : 'turns from journal seed'}.`);
    } else {
      console.error(`STOP [unknown]: previous open outcome unproven. Journal preserved at ${JOURNAL_PATH}; no new channel.`);
      process.exit(EXIT_UNKNOWN);
    }
  } else if (opts.clearPending && journal?.txHash) {
    atomicWriteJson(JOURNAL_PATH, { ...journal, state: 'dead', clearedByOperator: true });
    console.log('Open journal cleared by explicit --clear-pending.');
  }

  // Pending unreconciled open from a previous run: reconcile first.
  const pendingLoad = readJsonStrict(PENDING_OPEN_PATH);
  if (pendingLoad.corrupt) {
    if (opts.clearPending) {
      atomicWriteJson(PENDING_OPEN_PATH, { cleared: true, wasCorrupt: true, at: new Date().toISOString() });
      console.log('Corrupt pending-open cleared by explicit --clear-pending.');
    } else {
      console.error(`STOP [corrupt-pending-open]: ${PENDING_OPEN_PATH} exists on disk but could not be parsed (${pendingLoad.error}); refusing to open a second escrow.`);
      process.exit(EXIT_UNKNOWN);
    }
  }
  const savedPending = pendingLoad.data;
  if (savedPending?.txHash && savedPending.address === address && !opts.clearPending && !opts.dryRun) {
    console.log(`Pending unreconciled open found (tx ${savedPending.txHash}, miner ${savedPending.miner}) — reconciling...`);
    const rec = await reconcileOpen({
      txHash: savedPending.txHash, beforeIds: null, address, readers: READERS, rpcs: RPCS,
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

  // --resume-only is passed by supervisor.py's resume branch so a
  // dead/cleared journal never falls through into an unpinned fresh
  // open that bypasses OPEN_PAUSED, FLOP_RESERVE, open_lock, and
  // operator deduplication.
  if (opts.resumeOnly && !resume) {
    console.log(`[resume-only] No open channel to resume (journal state=${journal?.state || 'none'}); exiting without opening a new channel.`);
    process.exit(0);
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
    // Exact terminal channels from this wallet's slot journals are
    // known locked/settled evidence, not live workers. Exclude only
    // those IDs; every unknown recent open row still counts.
    const terminalChannelIds = new Set();
    const journalDir = path.dirname(JOURNAL_PATH);
    const journalBase = path.basename(JOURNAL_PATH);
    let siblingPaths = [JOURNAL_PATH];
    if (/^journal-w\d+\.json$/.test(journalBase)) {
      try {
        siblingPaths = fs.readdirSync(journalDir)
          .filter((name) => /^journal-w\d+\.json$/.test(name))
          .map((name) => path.join(journalDir, name));
      } catch { /* own journal only; unknown opens still count */ }
    }
    for (const siblingPath of siblingPaths) {
      const sibling = readJsonSafe(siblingPath);
      if (sibling?.address === address && isTerminalJournal(sibling)) {
        const id = sibling.retired?.channelId || sibling.channelId;
        if (id) terminalChannelIds.add(String(id));
      }
    }
    const recentPend = recentOpenChannelCount(openRows, { terminalChannelIds });
    const pend = openRows.length;
    const pendDecision = pendingChannelDecision({ recentOpen: recentPend, maxParallel: opts.maxParallel, resume: Boolean(resume) });
    if (!pendDecision.ok) {
      console.error(`STOP: ${pendDecision.reason}. Recover them first with recover.mjs.`);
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

    // On-chain settlement proof baseline: Agent voucher total BEFORE
    // the job. Client/session success means nothing if mint delta
    // is zero afterwards (user, 2026-12-23).
    let voucherBefore = null;
    if (!opts.dryRun) {
      voucherBefore = await fetchVoucherTotals({
        readers: READERS, address, fetchJson, sleep,
      }).catch((e) => { debugLog('spend-voucher-before', e); return null; });
      if (voucherBefore) {
        console.log(`Voucher before : ${formatFlop(voucherBefore.unitsRaw, 6)} units (${voucherBefore.mints} mints)`);
      }
    }
    let result = null;
    if (resume && opts.dryRun) { console.log('[dry-run] Resume suppressed; no channel action taken.'); resume = null; }
    if (resume) {
      const target = { miner: resume.miner, operator: resume.operator || null, model: resume.model, endpoint: resume.endpoint };
      // Resume escrow is the journal's locked escrow, never the
      // CLI ceiling (the supervisor may pass a fresh-open tier):
      // a >=1.10 channel keeps its 1800 close buffer even though
      // fresh opens now start at 1200 and upgrade only when the
      // planned escrow reaches 1.10.
      const resumeEscrow = Number(resume.escrow) > 0
        ? Number(resume.escrow) : opts.escrow;
      const resumeOpts = resumeEscrow >= 1.10 && !opts.escrowTarget
        ? { ...opts, escrow: resumeEscrow,
            closeMarginBlocks: Math.max(opts.closeMarginBlocks, 1800) }
        : { ...opts, escrow: resumeEscrow };
      result = await runMultiTurnChannel(api, pair, target, resumeOpts, resume);
    }
    if (!result && opts.openMode === 'direct') {
      result = await openDirect(api, pair, opts, address);
      if (result?.dryRun) return;
    }
    const miners = result ? [] : await discoverMiners(opts, api, address);
    if (!result && !miners.length) throw new Error(`No ready miners pass escrow/cap gate (targetGn=${opts.targetGn}, maxDuration=${opts.maxDuration}, closeMarginBlocks=${opts.closeMarginBlocks})`);

    // discoverMiners/filterAndRankMiners already ranked by finishTier
    // (proven cooperative settler first) then job efficiency. Do NOT
    // re-sort by duration here: a 3600s close-fail miner must never
    // jump ahead of a proven 2400s settler (audit 2026-12-24).
    const candidates = result ? [] : candidateOrder(miners,
      opts.miner || null, 12, opts.slot || 0, !!opts.strictMiner,
      opts.minerCandidates || []);
    // Live-offer probe phase: probe at most 5 gated candidates for a
    // mailbox signed offer before accepting any force-open. Deferred
    // force-open candidates keep original order as fallback; strict
    // single-miner never defers (remaining=0).
    const deferredForce = [];
    let offerProbesUsed = 0;
    const tryCandidate = async (target, { allowForce, candidatesRemaining }) => {
      // Pre-flight HTTP ping to the miner endpoint (0 FLOP): skip immediately on 502/503/504/timeout
      try {
        const pingCtrl = new AbortController();
        const pt = setTimeout(() => pingCtrl.abort(), 6000);
        const pr = await fetch(target.endpoint, { method: 'GET', signal: pingCtrl.signal }).finally(() => clearTimeout(pt));
        if (pr.status >= 502 && pr.status <= 504) {
          console.log(`   Skip miner ${target.miner.slice(0, 14)}… (endpoint HTTP ${pr.status})`);
          return null;
        }
      } catch (pe) {
        console.log(`   Skip miner ${target.miner.slice(0, 14)}… (endpoint unreachable: ${String(pe.message).slice(0, 50)})`);
        return null;
      }
      // Session challenge gate BEFORE escrow: no challenge header =
      // session can never start. Ban 60m so parallel slots and the
      // next retry do not burn escrow on the same broken operator.
      const challenge = await sessionChallengeCheck(target.endpoint);
      if (!challenge.ok) {
        console.log(`   Skip miner ${target.miner.slice(0, 14)}… ${target.endpoint} (${challenge.challenge ? `session challenge slow ${challenge.ms}ms > ${SERVING_GATE.maxChallengeMs}ms` : `no session challenge, /session/info HTTP ${challenge.status}`}${challenge.error ? ` ${challenge.error}` : ''}); banned 60m, no escrow opened`);
        banMiner(target.miner, 60);
        return null;
      }
      // Last check before any signature: fresh queue + third-party +
      // calibration proof, on a directory row fetched seconds ago.
      const fresh = await freshServingCheck(target, address);
      if (!fresh.ok) {
        console.log(`   Skip miner ${target.miner.slice(0, 14)}… ${target.endpoint} (pre-sign serving gate: ${fresh.reasons.join('; ')}); no escrow opened`);
        return null;
      }
      const fr = fresh.row;
      target.operator = fr.operator || target.operator;
      console.log(`[pre-sign] miner=${target.miner} operator=${fr.operator || target.operator || '?'} finishTier=${minerFinishTier({ ...fr, miner: target.miner }, loadMinerOutcomes())} third-party=yes calibration=ACTIVE on-chain cap=${target.cap_gflops} leaseLeft=${target.calibrationLeaseLeftBlocks} blocks queue waiting=${fr.waiting} in_progress=${fr.in_progress} free=${fr.capacity_free_slots} challenge=${challenge.ms}ms endpoint=${target.endpoint}`);
      // Fresh job plan on the row fetched seconds ago decides the
      // escrow actually locked: --escrow is only the tier ceiling.
      // A candidate whose fresh plan no longer clears the voucher
      // floor (or the high-escrow short-window rule at its PLANNED
      // escrow) is skipped pre-sign, never signed at the ceiling.
      const outcomes = loadMinerOutcomes();
      const canonical = canonicalJobPlan({ ...fr, miner: target.miner, cap_gflops: target.cap_gflops || fr.cap_gflops, calibrationCapGnPerBlock: target.calibrationCapGnPerBlock || fr.calibrationCapGnPerBlock }, { promptTokens: opts.promptTokens, escrowTarget: opts.escrow, plannedEscrowTarget: opts.escrowTarget || 0, escrowCap: opts.escrow, tipEstimate: opts.openTipFlop, outcomes, maxTurns: opts.turns, durationSeconds: effectiveChannelDuration(fr, opts.maxDuration), closeMarginBlocks: opts.closeMarginBlocks });
      const plan = canonical?.expected;
      const gatePlan = canonical?.gate;
      if (plan) console.log(`[job-plan] model=${plan.model} plannedEscrow=${plan.plannedEscrow} ceiling=${opts.escrow} turns=${plan.turns}/${plan.turnsFit} gnPerTurn~${plan.gnPerTurn} voucherEst~${plan.voucherEstimate.toFixed(4)} gateVoucherEst~${gatePlan.voucherEstimate.toFixed(4)} gateTurns=${gatePlan.turns} pServe=${plan.pServe.toFixed(3)} pClose=${plan.pClose.toFixed(3)} pSuccess=${plan.pSuccess.toFixed(3)} expectedVoucher~${plan.expectedVoucher.toFixed(4)} evPerCapital=${plan.expectedVoucherPerCapital.toFixed(4)} evPerHour=${plan.expectedVoucherPerHour.toFixed(4)} cycleNet~${plan.cycleNetEstimate.toFixed(4)} sustain=${plan.sustainabilityFactor.toFixed(3)} evGateOk=${gatePlan.evGateOk} capitalEst=${plan.capitalEstimate.toFixed(4)} (fee~${plan.feeEstimate.toFixed(4)}+tip${plan.tipEstimate}) allowanceBlocks~${plan.allowanceBlocks} rawEff=${plan.rawEfficiencyScore.toFixed(4)} rankingScore=${plan.rankingScore.toFixed(4)} allowanceCapEst=${plan.allowanceCapEstimate} ratio=${plan.allowanceRatio.toFixed(1)} gateRatio=${gatePlan.allowanceRatio.toFixed(1)} refillUnlock=${plan.refillUnlock.toFixed(2)} escrowTarget=${plan.escrowTarget || 0} sizedEscrow=${plan.sizedEscrow.toFixed(2)} targetForced=${plan.targetForced}`);
      const effDur = effectiveChannelDuration(fr, opts.maxDuration);
      // Pick floor = pre-sign floor. Supervisor passes the exact
      // floor it picked at; standalone spend carries the floor
      // filterAndRankMiners actually used on the candidate row.
      // The conservative gate view decides that floor, while the
      // expected view above sizes escrow and prices ranking.
      const effectiveFloor = Number.isFinite(Number(target.gateVoucherFloor))
        ? Number(target.gateVoucherFloor) : opts.minVoucherEstimate;
      if (!canonical || gatePlan.turns < 4 ||
          (effectiveFloor > 0 && gatePlan.disproportionateMinEscrow && !gatePlan.evGateOk) ||
          (effectiveFloor > 0 &&
            gatePlan.voucherEstimate < effectiveFloor) ||
          plan.plannedEscrow < Math.max(0, Number(opts.minPlannedEscrow) || 0) ||
          (opts.escrowTarget > 0 &&
            (Math.abs(plan.plannedEscrow - opts.escrowTarget) > 1e-9 ||
             effDur < opts.escrowTargetDuration ||
             minerFinishTier({ ...fr, miner: target.miner }, outcomes) < opts.escrowTargetMinFinishTier)) ||
          (!opts.escrowTarget && plan.plannedEscrow >= 1.10 &&
            effDur < 3600 &&
            !(gatePlan.turns >= 16 && gatePlan.voucherEstimate >= 0.30))) {
        console.log(`   Skip miner ${target.miner.slice(0, 14)}… (fresh canonical job plan below floor: gateTurns=${gatePlan?.turns ?? 0} gateVoucherEst=${gatePlan?.voucherEstimate?.toFixed(4) ?? 'n/a'} expectedVoucherEst=${plan?.voucherEstimate?.toFixed(4) ?? 'n/a'} plannedEscrow=${plan?.plannedEscrow ?? 'n/a'} floor=${effectiveFloor} minPlannedEscrow=${opts.minPlannedEscrow || 0} escrowTarget=${opts.escrowTarget || 0} duration=${effDur}); no escrow opened`);
        return null;
      }
      // Capacity reservation is chain state, not directory queue
      // decoration: a miner can advertise free slots while its
      // calibration cap is fully reserved, and the open then
      // fails after paying the fee. Read it immediately before
      // signing; undefined means the runtime predates reservations.
      let capacity;
      try {
        capacity = await readMinerCapacity(api, target.miner);
      } catch (e) {
        console.log(`   Skip miner ${target.miner.slice(0, 14)}… (capacity reservation read failed: ${String(e?.message || e).slice(0, 120)}); no escrow opened`);
        return null;
      }
      if (capacity && !capacity.fits) {
        console.log(`   Skip miner ${target.miner.slice(0, 14)}… (capacity reservation ${capacity.reason || 'does not fit'}: cap=${capacity.cap} reserved=${capacity.reserved} rate=${capacity.rate} free=${capacity.free} block=${capacity.block}); no escrow opened`);
        return null;
      }
      if (capacity) {
        console.log(`[capacity] miner=${target.miner} fits=yes cap=${capacity.cap} reserved=${capacity.reserved} rate=${capacity.rate} free=${capacity.free} block=${capacity.block}`);
      }
      const signingOpts = {
        ...opts,
        escrow: plan.plannedEscrow,
        closeMarginBlocks: plan.plannedEscrow >= 1.10 &&
          !opts.escrowTarget
          ? Math.max(opts.closeMarginBlocks, 1800)
          : opts.closeMarginBlocks,
      };
      console.log(`\nTrying miner   : ${target.miner.slice(0, 14)}… | load=${fr.in_progress} | free=${fr.capacity_free_slots} | minEscrow=${target.minEscrowFlop} | ${target.model}`);
      if (opts.dryRun) {
        console.log(`[dry-run] Miner candidate reachable: ${target.miner} | cap=${target.cap_gflops} | allowanceCapEst=${plan?.allowanceCapEstimate ?? target.allowanceCapGnPerBlock ?? '?'} Gn/block ratio=${plan?.allowanceRatio?.toFixed(1) ?? '?'} | model=${target.model}`);
        console.log('[dry-run] OK — no channel opened, no transaction sent.');
        return { dryRun: true };
      }
      try {
        if (!allowForce) offerProbesUsed++;
        const opened = await runMultiTurnChannel(api, pair, target, {
          ...signingOpts,
          deferForceOpen: !allowForce && !opts.strictMiner,
          offerProbesUsed: Math.max(0, offerProbesUsed - (allowForce ? 0 : 1)),
          offerCandidatesRemaining: candidatesRemaining,
        });
        return { result: opened };
      } catch (e) {
        if (e?.code === 'FORCE_OPEN_DEFERRED') return { deferred: true };
        if (e?.code === 'NO_SIGNED_OFFER') return { noOffer: true };
        if (e?.code === 'SESSION_INFO_PROOF_REJECTED') {
          // Pre-open proof skip: zero escrow moved, so this must
          // never reach the channel-opened STOP below (its reason
          // can contain "not ready"). Refund the offer probe so a
          // proof-rejected candidate does not burn the budget
          // meant for live-offer discovery.
          if (!allowForce) {
            offerProbesUsed = Math.max(0, offerProbesUsed - 1);
          }
          return null;
        }
        const msg = String(e?.message || e);
        console.log(`   Failed on this miner: ${msg.slice(0, 200)}`);
        if (e?.channelOpened && isMinerSessionFailure(msg) && !e?.outcomeRecorded) {
          // Escrow opened, miner then failed to serve/sign: record
          // it so ranking stops picking accept-only miners. Our own
          // RPC/machine failures are excluded above. One channel,
          // one record: ack timeout already recorded at the throw
          // site with its channelId (bugfix 2).
          recordMinerOutcome(target, 'session-fail', 0, { channelId: e?.channelId || null });
          banMiner(target.miner, 6 * 60);
        }
        if (e?.channelOpened || (e?.channelOpened !== false && /not ready/i.test(msg))) {
          console.error('STOP: Channel was already opened — stopping to avoid opening a second channel.');
          process.exit(e?.unreconciledOpen ? EXIT_UNKNOWN : 1);
        }
        return null;
      }
    };
    const candidateQueue = [...candidates];
    let signedPhaseAttempts = 0;
    const offerProbeBudget = opts.openMode === 'offer' ? 8 : 5;
    while (!result && candidateQueue.length && offerProbesUsed < offerProbeBudget &&
           signedPhaseAttempts < 8) {
      const target = candidateQueue.shift();
      signedPhaseAttempts++;
      const outcome = await tryCandidate(target, {
        allowForce: false,
        candidatesRemaining: candidateQueue.length + (deferredForce.length ? 1 : 0),
      });
      if (outcome?.dryRun) return;
      if (outcome?.deferred) { deferredForce.push(target); continue; }
      if (outcome?.noOffer) continue;
      if (outcome?.result) result = outcome.result;
    }
    // No live signed offer in the probe budget: force-open deferred
    // candidates in original gated order, then any unprobed remainder.
    for (const target of (opts.openMode === 'offer' ? [] : [...deferredForce, ...candidateQueue])) {
      if (result) break;
      const outcome = await tryCandidate(target, {
        allowForce: true, candidatesRemaining: 0,
      });
      if (outcome?.dryRun) return;
      if (outcome?.result) result = outcome.result;
    }

    if (!result && (opts.minerCandidates || []).length && !candidates.length) {
      throw new Error(`Candidate set ${(opts.minerCandidates || []).join(',')} did not pass the pre-sign serving gate; no escrow opened, no fallthrough`);
    }
    if (!result && opts.strictMiner && opts.miner && !candidates.length) {
      throw new Error(`Strict miner ${opts.miner} did not pass the pre-sign serving gate (third-party + calibration active on-chain + waiting=0 + queue<=${SERVING_GATE.maxQueue} + free>=${SERVING_GATE.minFreeSlots} + utilisation<=${SERVING_GATE.maxUtilisation}); no escrow opened, no fallthrough`);
    }
    if (!result) throw new Error('All candidate miners failed before opening a channel');
    await sleep(6000);
    const balEnd = await getFreeBalanceRaw(api, address).catch((e) => { debugLog('spend-balance', e); return balStart; });
    let vou = null; let vouError = null;
    // Poll through reader lag until this channel's own record is final.
    // The wallet voucher delta is only the fallback: other slots mint
    // into the same total.
    let channelRecord = null;
    for (let attempt = 1; attempt <= 12; attempt++) {
      channelRecord = await fetchChannelRecord({
        readers: READERS, channelId: result.channelId, fetchJson, sleep }) || channelRecord;
      try {
        vou = await fetchVoucherTotals({ readers: READERS, address, fetchJson, sleep });
        vouError = null;
      } catch (e) { vouError = e; debugLog('spend-vouchers', e); }
      if (channelSettleOutcome(channelRecord) !== 'pending') break;
      if (attempt < 12) await sleep(10_000);
    }
    const jDone = readJsonSafe(JOURNAL_PATH);
    const verification = settlementVerification({
      voucherBeforeRaw: voucherBefore?.unitsRaw ?? null,
      voucherAfterRaw: vou?.unitsRaw ?? null,
      escrowRaw: parseFlopToRaw(String(jDone?.escrow || opts.escrow)),
      clientGn: result.totalGn, channelRecord,
    });
    console.log(`[onchain-verify] verdict=${verification.verdict} mintDelta=${verification.mintDelta ?? 'unknown'} aggregateGnFromMint=${verification.aggregateGnFromMint ?? 'unknown'} clientGn=${result.totalGn} cappedByEscrow=${verification.cappedByEscrow ?? false} source=${verification.source || 'none'} channelStatus=${channelRecord?.status || 'unavailable'}`);
    // Attribution hygiene: coop-settle (finishTier 4 evidence) is
    // recorded ONLY here, after mintDelta > 0 proof, never on
    // channel.state !== 'Open' or close-delivery return alone.
    // Recorded before the terminal journal write; a crash between
    // the two resumes with a post-mint voucher baseline, reads
    // mintDelta 0, and cannot double-count. outcomeRecorded in the
    // journal additionally guards a same-journal rerun.
    const outcomeRecorded = verification.verdict === 'settled-verified' &&
      Number(result.totalGn) > 0 && !jDone?.outcomeRecorded;
    if (outcomeRecorded) recordMinerOutcome(result.target, 'coop-settle', result.totalGn, {
      channelId: result.channelId, turns: result.turnsOk,
      voucher: verification.mintDelta,
      // Capital approx: journal escrow + force-open fee/tip
      // estimate (signed-offer path costs ~0.315 more); ledger
      // metadata for later EV calibration, not a proof figure.
      capital: Number(jDone?.escrow || opts.escrow) + 0.91613744657,
    });
    if (jDone?.txHash) {
      // Journal is terminal 'settled' ONLY on mint-delta proof.
      // Zero/unknown delta leaves it reconcilable: next run checks
      // channel state on-chain before any recover, and recovery
      // fee can exceed escrow (anti-loss guard in recover.mjs).
      atomicWriteJson(JOURNAL_PATH, {
        ...jDone,
        state: verification.verdict === 'settled-verified' ? 'settled' : 'close-unverified',
        channelId: result.channelId,
        mintDelta: verification.mintDelta ?? null,
        aggregateGnFromMint: verification.aggregateGnFromMint ?? null,
        ...(outcomeRecorded || jDone.outcomeRecorded ? { outcomeRecorded: true } : {}),
      });
    }
    if (verification.verdict !== 'settled-verified') {
      console.error('STOP: session finished but this channel\'s voucher is ' +
        `${verification.mintDelta ?? 'unknown'} — NOT settled on-chain. ` +
        'Journal left close-unverified for state check/reconcile; do not claim refill, do not recover blind.');
      process.exitCode = EXIT_UNKNOWN;
    }

    console.log('\n================ MULTI-TURN SUMMARY ================');
    console.log(`SS58 Address   : ${address}`);
    console.log(`Channel ID     : ${result.channelId}`);
    console.log(`Turns completed: ${result.turnsOk} chained turns`);
    console.log(`Total G_n      : ${result.totalGn}`);
    console.log(`Settle TX      : ${result.settleTx}`);
    console.log(`Balance        : ${formatFlop(balStart)} -> ${formatFlop(balEnd)} FLOP`);
    if (vou) {
      console.log(`Total Vouchers : ${formatFlop(vou.unitsRaw, 6)} units (${vou.mints} mints)`);
    } else {
      console.log(`Total Vouchers : unavailable (${String(vouError?.message || vouError)})`);
    }
    console.log('======================================================');
  } finally {
    await Promise.race([api.disconnect().catch((e) => debugLog('spend-rpc', e)), sleep(3000)]);
  }
}

// Everything about a direct miner that does not depend on room: signed
// session-info proof, model identity, calibration, and the enclave key.
// Costs nothing and signs nothing. Throws when the miner is unusable.
async function prepareDirectMiner(api, pair, row, opts, address) {
  const challenge = await sessionChallengeCheck(row.endpoint);
  if (!challenge.ok) throw new Error(`no fast session challenge (${challenge.ms}ms)`);
  const rt = await createDirectSessionRuntime({
    api, signer: pair, miner: row.miner, model: row.model, endpoint: row.endpoint,
    maxFlop: parseFlopToRaw(String(opts.escrow)), maxTokens: opts.maxTokens,
    maxDurationSeconds: opts.maxDuration, via: 'auto', indexerUrl: INDEXER_URL,
    maxFeeMultiplierRaw: parseFlopToRaw(String(opts.maxFee)),
  });
  const identity = await rt.resolveIdentity();
  const structuredOnly = await rt.structuredChatOnly(identity);
  if (!await rt.minerCalibrated()) throw new Error('calibration inactive / cap=0');
  const proof = await requestSessionInfoProof(row.endpoint, fetch, AbortSignal.timeout(8000));
  const verdict = validateSessionInfoProof(proof, identity.modelHash);
  if (!verdict.ok) throw new Error(verdict.reason);
  // Signature over our fresh challenge, for this miner and model.
  const expected = directProofExpectation({
    proof: proof.proof, identity, genesisHash: rt.genesisHash,
    account: decodeAddress(row.miner), minerAddress: row.miner, hexToU8a, u8aEq,
  });
  verifyProvenSessionInfo(proof, expected);
  const keyHex = u8aToHex(expected.enclaveKey);
  // The reader call is slow and rate limited, and the key is stable, so
  // a corroborated key is remembered. A changed key is checked anew.
  const known = readJsonSafe(DIRECT_KEYS_PATH) || {};
  if (known[row.miner] !== keyHex) {
    const rows = await fetchVouchedJson(
      `${READER}/api/compute-channels?miner=${row.miner}&status=open&limit=100`);
    await corroborateEnclaveKey({
      api, miner: row.miner, enclaveKeyHex: keyHex, channels: rows?.data, selfAddress: address,
    });
    withFileLockSync(DIRECT_KEYS_PATH, () => atomicWriteJson(DIRECT_KEYS_PATH, {
      ...(readJsonSafe(DIRECT_KEYS_PATH) || {}), [row.miner]: keyHex }));
  }
  return { rt, identity, structuredOnly, enclaveKey: expected.enclaveKey, at: Date.now() };
}

// The reader answers 503 "capacity exhausted" for moments at a time.
async function fetchVouchedJson(url) {
  for (let attempt = 1; ; attempt++) {
    try { return await fetchJson(url); } catch (e) {
      if (attempt >= 6) throw e;
      await sleep(700);
    }
  }
}

// Direct mode: room on a good miner lasts a few seconds (measured
// 2027-01-01: usually 3-6 s), so every check runs first, then the named
// miners are watched together and the first one with room is opened at
// once. A lost race costs its fee, so attempts per run are few. Throws when none opens; never falls
// through to an offer, a force-open, or a miner that was not named.
const DIRECT_MAX_ATTEMPTS = 3;
async function openDirect(api, pair, opts, address) {
  const wanted = [...new Set([opts.miner, ...(opts.minerCandidates || [])].filter(Boolean))];
  const directory = new Map(((await fetchJson(FLOPMESH_MINERS)).data || [])
    .map((row) => [row.miner, row]));
  const banned = loadBannedMiners();
  const constants = directOpenConstants(api);
  const escrowRaw = parseFlopToRaw(String(opts.escrow));
  // SDK freshness is a quarter of the era: 64 blocks refused to sign at
  // an ordinary 17 s finality lag (2027-01-01).
  opts = { ...opts, openEraPeriod: Math.max(128, opts.openEraPeriod || 0) };
  const skips = {};
  const skip = (miner, reason) => { skips[miner] = String(reason).slice(0, 120); };
  const ready = new Map();
  const queue = [];
  for (const miner of wanted) {
    const row = directory.get(miner);
    const id = miner.toLowerCase();
    const reason = directRowGate(row, { selfMiner: address, escrow: Number(opts.escrow) }) ||
      (BLACKLIST.has(id) || banned.has(id) ? 'banned' : null) ||
      (!isSafeEndpoint(row.endpoint) || endpointHostBlocked(row.endpoint, config.endpointBlacklist)
        ? 'endpoint blocked' : null);
    if (reason) skip(miner, reason); else queue.push({ ...row, miner });
  }
  const planFor = (miner, capacity) => directOpenPlan({
    capacity, constants, escrowRaw, maxDuration: opts.maxDuration,
    minDuration: opts.minDuration, turns: opts.turns,
    closeMarginBlocks: opts.closeMarginBlocks,
    minVoucherEstimate: opts.minVoucherEstimate,
    model: directory.get(miner).model, promptTokens: opts.promptTokens,
  });
  let httpsApi = null;
  let tip = null;
  const refreshTip = async () => {
    tip = await resolveAdaptiveTip({
      api, fallbackApis: httpsApi ? [httpsApi] : [],
      baseTipFlop: opts.openTipFlop || 0, maxTipFlop: opts.openTipMaxFlop || 0,
      targetCall: { section: 'computeChannel', method: 'openChannel' },
      log: () => {},
    });
    try {
      const rivals = await recentDirectTips(api.isConnected || !httpsApi ? api : httpsApi);
      const outbid = outbidTip({ rivals, baseTip: tip.tipFlop, maxTip: opts.openTipMaxFlop || 0 });
      if (outbid > tip.tipFlop) tip = { ...tip, tipFlop: outbid };
    } catch (e) { debugLog('direct-rival-tips', e); }
  };
  try {
    httpsApi = (await connectVerifiedRpc(rpcUrlsForScheme(RPCS, 'https'), { log: () => {} })).api;
  } catch (e) { console.log(`   [open-transport] HTTPS connect failed (${String(e.message).slice(0, 80)}); WSS leg only`); }
  const total = queue.length;
  const watched = queue.map((row) => row.miner);
  const workers = Array.from({ length: 6 }, async () => {
    while (queue.length) {
      const row = queue.shift();
      try { ready.set(row.miner, { row, prep: await prepareDirectMiner(api, pair, row, opts, address) }); }
      catch (e) { skip(row.miner, e?.message || e); }
    }
  });
  const prepared = Promise.all(workers);
  // Every WSS node, because the first one configured can be seconds
  // behind the others (6.3 s median, measured 2027-01-01).
  const feeds = [{ name: 'main', api }];
  const wssUrls = rpcUrlsForScheme(RPCS, 'wss');
  const connecting = new Set();
  let released = false;
  const connectFeed = async (url) => {
    if (connecting.has(url)) return null;
    connecting.add(url);
    try {
      const feed = await Promise.race([
        connectVerifiedRpc([url], { log: () => {} }),
        sleep(15_000).then(() => { throw new Error('connect timeout'); }),
      ]);
      if (released) { feed.api.disconnect().catch(() => {}); return null; }
      const added = { name: new URL(url).host, url, api: feed.api };
      feeds.push(added);
      return added;
    } catch (e) { debugLog('direct-feed', e); return null; } finally { connecting.delete(url); }
  };
  await Promise.all(wssUrls.map(connectFeed));
  let channelApi = api; // the connection the opened channel goes on with
  const states = new Map();
  const watch = createRoomWatch({ miners: watched, states, minerCapacity });
  const refreshStates = async () => {
    const source = feeds.find((feed) => feed.api.isConnected)?.api;
    if (!source) return;
    const pinned = batchedStorageApi(source, await source.rpc.chain.getBlockHash());
    await Promise.all(watched.map(async (miner) => {
      try {
        const state = await readMinerCapacityState(pinned, miner);
        if (state) states.set(miner, state);
      } catch (e) { debugLog('direct-state', e); }
    }));
  };
  const addFeed = (feed) => watch.add(feed).catch((e) => debugLog('direct-feed', e));
  // Read ahead what a signature needs, from the first node that answers.
  let signing = null;
  const refreshSigning = async () => {
    for (const feed of feeds.filter((x) => x.api.isConnected)) {
      try {
        const next = await Promise.race([(async () => {
          const at = Date.now();
          const [context, feeMultiplier] = await Promise.all([
            readSigningContext(feed.api, address), readNextFeeMultiplier(feed.api)]);
          await assertFinalizedHeadFresh(feed.api, context.head, Date.now(), BigInt(opts.openEraPeriod));
          return { ...context, feeMultiplier, at };
        })(), sleep(5000).then(() => { throw new Error('signing context timeout'); })]);
        signing = next;
        return;
      } catch (e) { debugLog('direct-signing', e); }
    }
  };
  const releaseFeeds = () => {
    released = true;
    for (const feed of feeds) watch.remove(feed);
    for (const feed of feeds.splice(1)) if (feed.api !== channelApi) feed.api.disconnect().catch(() => {});
  };
  try {
    await Promise.all([refreshTip(), refreshSigning(), refreshStates(),
      Promise.race([Promise.all(feeds.map(addFeed)), sleep(20_000)]),
      Promise.race([prepared, sleep(20_000)])]);
    // The supervisor queues other slots behind this wait. A short list is
    // what another slot's watch left over: give the turn back quickly.
    const waitSeconds = Math.min(opts.directWait || 0, total < 6 ? 30 : Infinity);
    console.log(`[direct-open] watching ${ready.size}/${total} prepared miners on ${feeds.length} nodes for up to ${waitSeconds}s, tip=${tip.tipFlop} FLOP`);
    const deadline = Date.now() + waitSeconds * 1000;
    let tipAt = Date.now();
    let signingAt = Date.now();
    let statesAt = Date.now();
    let feedsAt = Date.now();
    let seen = 0; // newest block whose room was tried
    const firstBlock = watch.head();
    let attempts = 0;
    for (;;) {
      // A lone node may be seconds behind with nothing to show it.
      const enoughNodes = feeds.filter((x) => x.url && x.api.isConnected).length >= Math.min(2, wssUrls.length);
      if (enoughNodes && watch.head() > seen && ready.size) {
        const found = watch.rooms(planFor, [...ready.keys()]);
        if (found) {
          const { feed, number, room } = found;
          const seenAt = Date.now();
          seen = number;
          const { miner, plan } = room[0];
          const { row, prep } = ready.get(miner);
          attempts++;
          console.log(`[direct-open] miner=${miner} operator=${row.operator || '?'} model=${row.model} escrow=${opts.escrow} (floor ${formatFlop(plan.floorRaw)}) blocks=${plan.blocks} turns<=${plan.maxTurns} rate=${plan.rate} voucherEst=${plan.voucherEstimate.toFixed(2)} atBlock=${number} via=${feed.name} attempt=${attempts}/${DIRECT_MAX_ATTEMPTS}`);
          // The first connection can drop during the watch, and every open
          // on it then failed unsigned (2027-01-01: two rooms lost).
          channelApi = api.isConnected ? api : feed.api;
          try {
            return await runMultiTurnChannel(channelApi, pair, row, {
              ...opts, directPlan: plan, directPrep: {
                ...prep, rt: channelApi === api ? prep.rt : null,
                // Too old: runMultiTurnChannel reads its own.
                signing: signing && Date.now() - signing.at < 20_000 ? signing : null,
                tip, httpsApi, seenAt, api: feed.api, release: releaseFeeds,
                feeds: feeds.filter((x) => x.api.isConnected),
                inTime: () => watch.head() <= number,
              },
            });
          } catch (e) {
            // No channel goes on with it: releaseFeeds may close it again.
            channelApi = api;
            const msg = String(e?.message || e);
            console.log(`   Failed on this miner: ${msg.slice(0, 200)}`);
            if (e?.channelOpened && isMinerSessionFailure(msg) && !e?.outcomeRecorded) {
              recordMinerOutcome(row, 'session-fail', 0, { channelId: e?.channelId || null });
              banMiner(miner, 6 * 60);
            }
            if (e?.channelOpened) {
              console.error('STOP: Channel was already opened — stopping to avoid opening a second channel.');
              process.exit(e?.unreconciledOpen ? EXIT_UNKNOWN : 1);
            }
            if (e?.code === 'DIRECT_TOO_SLOW') {
              attempts--; // nothing was sent; the miner may still have room
            } else {
              // Our nonce moved on with the lost open.
              signing = null;
              await refreshSigning();
              // Another wallet was faster. The fee is spent; each miner gets
              // one attempt per run.
              ready.delete(miner);
            }
            if (attempts >= DIRECT_MAX_ATTEMPTS) break;
          }
        }
      }
      if (Date.now() >= deadline) break;
      if (Date.now() - tipAt > 30_000) { tipAt = Date.now(); refreshTip().catch((e) => debugLog('direct-tip', e)); }
      if (Date.now() - signingAt > 6_000) { signingAt = Date.now(); refreshSigning().catch((e) => debugLog('direct-signing', e)); }
      if (Date.now() - statesAt > 60_000) { statesAt = Date.now(); refreshStates().catch((e) => debugLog('direct-state', e)); }
      if (Date.now() - feedsAt > 15_000) {
        feedsAt = Date.now();
        for (const url of wssUrls) {
          const old = feeds.find((feed) => feed.url === url);
          if (old?.api.isConnected) continue;
          if (old) { watch.remove(old); feeds.splice(feeds.indexOf(old), 1); }
          connectFeed(url).then((feed) => feed && addFeed(feed));
        }
      }
      await sleep(5);
    }
    const why = {};
    for (const reason of Object.values(skips)) why[reason] = (why[reason] || 0) + 1;
    console.log(`[direct-open] nothing opened: attempts=${attempts} watched=${ready.size} blocks=${watch.head() - firstBlock} unusable=${JSON.stringify(why).slice(0, 400)}`);
    // supervisor.py reads this wording as a pre-open failure.
    throw new Error('All candidate miners failed before opening a channel (direct mode)');
  } finally {
    queue.length = 0;
    releaseFeeds();
    if (httpsApi) await Promise.race([httpsApi.disconnect().catch(() => {}), sleep(2000)]);
  }
}

main().then(() => process.exit(process.exitCode || 0)).catch((e) => { console.error('ERROR:', e?.message || e); process.exit(1); });