// Shared helpers for the FLOP farmer scripts. No network or chain side effects
// live here, which keeps the pure logic unit-testable with node:test.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_RPC_URLS } from './rpc.mjs';

export const FLOP_DECIMALS = 18;
export const RAW_PER_FLOP = 10n ** 18n;

export function debugLog(scope, message) {
  if (process.env.FLOP_DEBUG !== '1') return;
  const text = message instanceof Error ? message.message : String(message ?? '');
  console.error(`[debug:${scope}] ${text}`);
}

export function numArg(v, fallback) {
  const s = String(v ?? '').trim();
  if (!s) return fallback;
  const n = Number(s);
  return Number.isFinite(n) ? n : fallback;
}

export function expandHome(p) {
  return String(p).replace(/^~(?=$|\/)/, os.homedir());
}

export function getFlagValue(argv, name) {
  const i = argv.indexOf(name);
  if (i < 0) return null;
  const v = argv[i + 1];
  return v === undefined || String(v).startsWith('--') ? null : v;
}

export function splitList(value) {
  return String(value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

// A trailing root dot names the same host ("localhost." is still
// localhost, "thefmdev.com." is still the blocked operator), so every
// hostname comparison strips it before matching.
export function normalizeHostname(host) {
  return String(host || '').trim().toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
}

const DEFAULT_BLACKLIST = ['5eeojaplt8ckftq66ebeuuuwtw7mdt9hflszx1kc6ac9tgtp'];

// Defaults are the historical hardcoded endpoints. Every value can be
// overridden by environment (and, in the scripts, by CLI flags which win).
// Session-stage budget: SDK 0.17.2 hardcodes 60s aborts in its
// direct-session runtime with no option to extend them, so idempotent
// stages retry inside this overall budget instead. Default 300s suits a
// host whose WSS/miner paths are slow-but-alive; flag wins over env.
export function resolveSessionTimeoutMs(env = process.env, flagValue = null) {
  const raw = flagValue !== null && flagValue !== undefined && flagValue !== ''
    ? flagValue
    : env?.FLOP_SESSION_TIMEOUT_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 300_000;
  return Math.min(900_000, Math.max(60_000, Math.floor(n)));
}

export const DEFAULT_OFFER_INDEXER_URLS = Object.freeze([
  'https://mailbox.testnet.flop.network',
  'https://flopmesh.com',
  'https://hayesfloptribe.com',
]);

// Parse optional offer indexers. Only public HTTPS origins are kept;
// invalid entries are dropped so one typo cannot redirect discovery
// to a local or plaintext endpoint. An explicitly empty value
// disables extra indexers (the runtime mailbox still applies).
export function parseOfferIndexerUrls(value) {
  const raw = value === null || value === undefined
    ? DEFAULT_OFFER_INDEXER_URLS.join(',') : String(value);
  const urls = [];
  for (const item of splitList(raw)) {
    try {
      const url = new URL(item);
      if (url.protocol !== 'https:' || !isSafeEndpoint(url.origin)) continue;
      const origin = url.origin.replace(/\/$/, '');
      if (!urls.includes(origin)) urls.push(origin);
    } catch { /* fail-soft per indexer */ }
  }
  return urls;
}

export function mergeSignedOffersBySource({ direct = [], mailbox = [], indexer = [] } = {}) {
  const tagged = [
    ...direct.map((signed) => ({ ...signed, source: 'direct' })),
    ...mailbox.map((signed) => ({ ...signed, source: 'mailbox' })),
    ...indexer.map((signed) => ({ ...signed, source: 'indexer' })),
  ];
  const priority = { direct: 0, mailbox: 1, indexer: 1 };
  return dedupeSignedOffers(tagged).sort((a, b) =>
    priority[a.source] - priority[b.source] ||
    (b.offer.expiry > a.offer.expiry ? 1 : b.offer.expiry < a.offer.expiry ? -1 : 0));
}

export function dedupeSignedOffers(offers) {
  const seen = new Set();
  const out = [];
  for (const signed of offers || []) {
    const offer = signed?.offer;
    if (!offer || offer.miner === undefined || offer.nonce === undefined) continue;
    const key = `${String(offer.miner).toLowerCase()}:${String(offer.nonce)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(signed);
  }
  return out;
}

// Pure security filter for signed offers from every discovery
// source. Callers supply account/model equality because those use
// SDK byte representations; every other signed term is checked here.
export function signedOfferMatches(offer, {
  sameMiner = false, sameModel = false, precision = null,
  maxEscrowRaw = 0n, minDurationSeconds = 0, minTurns = 0,
  headBlock = null, expiryBufferBlocks = 32n,
} = {}) {
  if (!offer || offer.forward || !sameMiner || !sameModel) return false;
  if (offer.precision !== precision) return false;
  try {
    if (!(BigInt(offer.minEscrow) <= BigInt(maxEscrowRaw))) return false;
    if (!(BigInt(offer.maxDuration) >= BigInt(minDurationSeconds))) return false;
    if (headBlock !== null && headBlock !== undefined &&
        !(BigInt(offer.expiry) > BigInt(headBlock) + BigInt(expiryBufferBlocks))) return false;
  } catch { return false; }
  return offerSupportsTurns(offer, minTurns);
}

function normalizedModelHash(value) {
  if (value instanceof Uint8Array) {
    return [...value].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  return String(value || '').trim().toLowerCase().replace(/^0x/, '');
}

// Validate the statement returned by requestSessionInfoProof. The
// SDK wrapper returns { challenge, proof }; accept that wrapper or
// the proof itself. Missing proof or ready !== true rejects. When
// model_identity carries a model hash, it must match exactly.
export function validateSessionInfoProof(input, expectedModelHash) {
  const proof = input?.proof && typeof input.proof === 'object'
    ? input.proof : input;
  if (!proof || typeof proof !== 'object' || proof.ready !== true) {
    return { ok: false, reason: 'session-info proof missing or miner not ready' };
  }
  const identity = proof.model_identity || proof.modelIdentity || {};
  const actual = normalizedModelHash(identity.modelHash ?? identity.model_hash);
  const expected = normalizedModelHash(expectedModelHash);
  if (actual && expected && actual !== expected) {
    return { ok: false, reason: 'session-info proof modelHash mismatch' };
  }
  return { ok: true, reason: 'ready' };
}

export function getConfig(env = process.env) {
  // Default profile: official WSS first, then independent WSS
  // backups, then HTTPS legs for balance/reconciliation. Every
  // provider is genesis/finality verified before use (lib/rpc.mjs).
  const rpcs = splitList(
    env.FLOP_RPC_URLS || env.FLOP_RPC_URL ||
    DEFAULT_RPC_URLS.join(','),
  );
  const readers = splitList(
    env.FLOP_READER_URLS || env.FLOP_READER_URL ||
    'https://testnet-reader.flop.network,https://testnet.flopscan.io',
  );
  return {
    rpcs,
    rpc: rpcs[0],
    readers,
    reader: readers[0],
    faucet: (env.FLOP_FAUCET_URL || 'https://faucet.flop.network').replace(/\/$/, ''),
    // ?all=1: bare endpoint is an 86-miner subset hiding cheap miners.
    flopmeshMiners: env.FLOP_FLOPMESH_MINERS_URL || 'https://flopmesh.com/api/miners?all=1',
    indexer: (env.FLOP_INDEXER_URL || 'https://flopmesh.com').replace(/\/$/, ''),
    offerIndexerUrls: parseOfferIndexerUrls(env.FLOP_OFFER_INDEXER_URLS),
    blacklist: new Set([
      ...DEFAULT_BLACKLIST,
      ...splitList(env.FLOP_MINER_BLACKLIST).map((s) => s.toLowerCase()),
    ]),
    // Operator-level endpoint block (host suffixes), e.g.
    // FLOP_ENDPOINT_BLACKLIST=thefmdev.com blocks every miner behind
    // that operator, not just one miner id.
    endpointBlacklist: new Set(
      splitList(env.FLOP_ENDPOINT_BLACKLIST)
        .map((s) => normalizeHostname(s).replace(/^\./, '')),
    ),
  };
}

export function endpointHostBlocked(endpoint, blocked = new Set()) {
  if (!blocked?.size) return false;
  let host;
  try { host = normalizeHostname(new URL(String(endpoint)).hostname); } catch { return false; }
  for (const domain of blocked) {
    const d = normalizeHostname(domain).replace(/^\./, '');
    if (d && (host === d || host.endsWith(`.${d}`))) return true;
  }
  return false;
}

// A live miner session endpoint answers GET /session/info with 401 +
// X-Flop-Session-Challenge header. A Cloudflare-blocked operator
// (thefmdev 2026-12-23) answers 403 with no challenge: opening escrow
// there locks funds in a channel that can never start a session, so
// this is checked BEFORE any channel open.
export function hasSessionChallenge(headers) {
  let value = null;
  if (headers && typeof headers.get === 'function') {
    value = headers.get('x-flop-session-challenge');
  } else if (headers && typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === 'x-flop-session-challenge') { value = v; break; }
    }
  }
  return typeof value === 'string' && value.trim().length >= 16;
}

// --- BigInt-safe FLOP amounts (18 decimals) ---

// Parse a decimal FLOP amount ("0.55", 0.55, "105") into raw units exactly.
// Numbers are converted through their shortest string form, so 0.55 -> "0.55".
export function parseFlopToRaw(value) {
  const s = String(value).trim();
  const m = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(s);
  if (!m || (m[2] === '' && !m[3])) throw new Error(`Invalid FLOP amount: ${value}`);
  const whole = m[2] === '' ? 0n : BigInt(m[2]);
  const frac = (m[3] || '').padEnd(FLOP_DECIMALS, '0');
  if (frac.length > FLOP_DECIMALS && /[1-9]/.test(frac.slice(FLOP_DECIMALS))) {
    throw new Error(`FLOP amount has more than ${FLOP_DECIMALS} decimals: ${value}`);
  }
  const raw = whole * RAW_PER_FLOP + BigInt(frac.slice(0, FLOP_DECIMALS) || '0');
  return m[1] === '-' ? -raw : raw;
}

// Escrow a channel may sign against. The CLI --escrow is only a
// ceiling for a fresh open (the job plan sizes the amount actually
// locked and journals it), so on resume it must never become the
// checkpoint payable: payable above the locked escrow is rejected at
// close. Precedence is the on-chain escrow (raw units, the absolute
// truth once the channel snapshot is read), then the journaled locked
// escrow (decimal FLOP), then the CLI value.
export function resolveChannelEscrowRaw({
  onChainEscrowRaw = null, journalEscrow = null, cliEscrow = null,
} = {}) {
  const onChainText = String(onChainEscrowRaw ?? '').trim();
  const onChain = typeof onChainEscrowRaw === 'bigint'
    ? onChainEscrowRaw
    : (/^\d+$/.test(onChainText) ? BigInt(onChainText) : 0n);
  if (onChain > 0n) return onChain;
  for (const value of [journalEscrow, cliEscrow]) {
    if (value === null || value === undefined || value === '') continue;
    try {
      const raw = parseFlopToRaw(value);
      if (raw > 0n) return raw;
    } catch { /* unusable escrow value: try the next source */ }
  }
  return 0n;
}

export function toRawBigInt(value) {
  if (typeof value === 'bigint') return value;
  if (value === null || value === undefined || value === '') return 0n;
  return BigInt(String(value).split('.')[0]);
}

// Format raw units with a fixed number of decimals, truncating (never
// rounding up a balance). Negative values keep their sign.
export function formatFlop(raw, decimals = 4) {
  let v = toRawBigInt(raw);
  const sign = v < 0n ? '-' : '';
  if (v < 0n) v = -v;
  const whole = v / RAW_PER_FLOP;
  if (decimals === 0) return `${sign}${whole}`;
  const frac = (v % RAW_PER_FLOP).toString().padStart(FLOP_DECIMALS, '0').slice(0, decimals);
  return `${sign}${whole}.${frac}`;
}

// --- Voucher totals (reader) ---
//
// The settle summary must never silently omit the voucher line: on
// 2026-12-22 a resume settle minted 0.17343328 vouchers on-chain, but the
// single reader fetch failed and the summary printed no voucher line at
// all, which read as "voucher did not increase". Fetch across every
// configured reader with retries, and let the caller print an explicit
// "unavailable" line when all of them fail.
export function parseVoucherTotals(payload) {
  if (!payload || !Array.isArray(payload.streams)) return null;
  // Agent voucher stream ONLY. Summing every stream (miner fee,
  // block reward, ...) could mask a zero agent mint delta, and mint
  // delta is the settlement proof (user, 2026-12-23).
  const agent = payload.streams.filter((s) => s?.source === 'Agent');
  return {
    unitsRaw: agent.reduce((a, s) => a + toRawBigInt(s?.totalUnits || 0), 0n),
    mints: agent.reduce((a, s) => a + Number(s?.mints || 0), 0),
  };
}

// Verify settlement ON-CHAIN, not from the client (user,
// 2026-12-23): voucher mint delta / 2e-8 is aggregateGn. A session
// that looks finished while mint delta is zero did not settle,
// whatever the client/session said. Voucher = min(escrow,
// aggregateGn * 2e-8), so at the escrow cap the mint proves at
// least escrow/2e-8 Gn, not the exact total.
export const VOUCHER_TARIFF = 2e-8;
//
// The wallet total is shared by every slot, so its delta can hold
// another slot's mint: on 2026-12-31 a channel that timed out was
// recorded as a 3.26 settle. The reader's record of this channel
// decides whenever it is final. Without one, a positive delta counts
// only when it equals this channel's own expected voucher.
export function channelSettleOutcome(record) {
  if (!record || record.observationHead !== 'finalized') return 'pending';
  if (record.status === 'settled') {
    return record.cooperative === true && toRawBigInt(record.aggregateGn) > 0n
      ? 'settled' : 'not-settled';
  }
  return ['timedout', 'settling'].includes(record.status) ? 'not-settled' : 'pending';
}

export function settlementVerification({
  voucherBeforeRaw = null, voucherAfterRaw = null,
  escrowRaw = null, clientGn = null, channelRecord = null,
} = {}) {
  const tariffRaw = parseFlopToRaw(VOUCHER_TARIFF.toFixed(8));
  const outcome = channelSettleOutcome(channelRecord);
  if (outcome !== 'pending') {
    const escrow = toRawBigInt(channelRecord.escrow);
    const gn = outcome === 'settled' ? toRawBigInt(channelRecord.aggregateGn) : 0n;
    const earned = gn * tariffRaw;
    const capped = escrow > 0n && earned >= escrow;
    return {
      verdict: outcome === 'settled' ? 'settled-verified' : 'not-settled',
      source: 'channel',
      mintDelta: Number(capped ? escrow : earned) / 1e18,
      aggregateGnFromMint: Number(gn),
      cappedByEscrow: capped,
      clientGn: clientGn === null ? null : Number(clientGn),
      gnDiscrepancy: clientGn === null || gn === 0n ? null : Number(clientGn) - Number(gn),
    };
  }
  if (voucherBeforeRaw === null || voucherAfterRaw === null) {
    return { verdict: 'unknown', reason: 'voucher totals unavailable; settlement unproven' };
  }
  const deltaRaw = toRawBigInt(voucherAfterRaw) - toRawBigInt(voucherBeforeRaw);
  const mintDelta = Number(deltaRaw) / 1e18;
  const aggregateGnFromMint = mintDelta > 0 ? Math.round(mintDelta / VOUCHER_TARIFF) : 0;
  const escrow = escrowRaw === null ? null : Number(toRawBigInt(escrowRaw)) / 1e18;
  if (deltaRaw > 0n && clientGn !== null) {
    let expected = toRawBigInt(clientGn) * tariffRaw;
    if (escrowRaw !== null && expected > toRawBigInt(escrowRaw)) expected = toRawBigInt(escrowRaw);
    const gap = deltaRaw > expected ? deltaRaw - expected : expected - deltaRaw;
    if (gap > 10n ** 12n) {
      return { verdict: 'unknown', reason: 'wallet voucher delta does not match this channel; settlement unproven' };
    }
  }
  return {
    verdict: deltaRaw > 0n ? 'settled-verified' : 'not-settled',
    source: 'wallet-delta',
    mintDelta,
    aggregateGnFromMint,
    cappedByEscrow: escrow !== null && mintDelta >= escrow - 1e-9,
    clientGn: clientGn === null ? null : Number(clientGn),
    gnDiscrepancy: clientGn === null || deltaRaw <= 0n
      ? null : Number(clientGn) - aggregateGnFromMint,
  };
}

// Use the model that is actually serving (user, 2026-12-23):
// around 0.8 escrow is enough single-turn, voucher =
// aggregateGn * 2e-8, long structured prompts meter far more Gn
// than tiny ones, real substantive work not filler. A smaller
// model that settles beats waiting all day for a perfect model
// that never appears in the picker. Job plan sizes turns to the
// serving model's Gn/turn and allowance window instead of forcing
// every model through a 14b-shaped 16-turn/18.3M-Gn gate.
// Observed Gn/turn at 31,000 prompt tokens (31k repeat prompt).
// The params-linear proxy underestimated small models badly:
// qwen3-4b proof channel 2026-12-23 metered 455,018 Gn/turn
// (script estimated 320,333), because the attention/context term
// does not shrink with params. qwen3-8b: 649,706 observed at
// ~30k, scaled to 31k = 671,363. qwen3-14b: 1,145,044 at 31k.
export const OBSERVED_GN_PER_TURN_31K = Object.freeze({
  'qwen3-4b': 455_018,
  'qwen3-8b': 671_363,
  'qwen3-14b': 1_145_044,
});
export function gnPerTurnEstimate(model, promptTokens = CONFIGURED_PROMPT_TOKENS) {
  const tokens = Number(promptTokens) > 0 ? Number(promptTokens) : 0;
  if (!tokens) return 0;
  const name = String(model || '').toLowerCase();
  for (const [key, observed] of Object.entries(OBSERVED_GN_PER_TURN_31K)) {
    if (name.includes(key)) return Math.round(observed * tokens / 31_000);
  }
  const params = modelParamsB(model);
  if (!params) return 0;
  // Unknown model fallback: params-linear proxy (14b-shaped).
  return Math.round(params * 77_500 * (tokens / 30_000));
}
// Mean block seconds for allowance-hour estimates. Observed
// ~0.57-0.7 blocks/s on proof night; ranking only needs a common
// yardstick, so a fixed 1.5s/block is used on both JS and Python.
export const BLOCK_SECONDS_EST = 1.5;
// Serving risk factor for ranking (proof2 2026-12-24): the
// efficiency winner boarders-h100-16 had the highest cap but
// queue 12/free 4 (utilisation at the 75% gate limit) and a
// fenced signer; session-open 503'd 42 times, 0 turns, escrow
// locked to expiry. Headroom free/(in_progress+free) multiplies
// efficiency so a slightly lower-cap miner with real headroom
// (m55 queue 9/free 23) outranks a maxed-out one. Force-open
// Signed-offer presence matters for inclusion, not just ack:
// 2026-12-24 pool ~5.9k pending, profiled-offer opens landed
// 24-37/block vs forceOpen ~1/block. But directory signed_offer
// is an announcement: boarders-h100-12 advertised one yet no live
// matching mailbox offer existed and the channel force-opened.
// So signed_offer=true only removes the force-open penalty
// (factor 1.0); offerOnly=false without it takes 0.70 (force-open
// inclusion + ack risk); offerOnly=true without it takes 0.85
// (spend fails pre-escrow, wasted slot, no funds at risk).
// Missing queue fields fail toward caution (0.5), never trust.
// Strict numeric parsing for untrusted directory/chain fields.
// Number(null), Number('') and Number(true) are 0/0/1, so a missing
// queue or escrow field would otherwise read as a perfect value
// (waiting=null passed the serving gate as waiting=0). Only real
// numbers and non-empty numeric strings are accepted; everything
// else is NaN and every caller below fails closed on it.
export function strictFiniteNumber(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : NaN;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

export function servingRiskFactor(row) {
  const inProgress = strictFiniteNumber(row?.in_progress);
  const free = strictFiniteNumber(row?.capacity_free_slots);
  let headroom = 0.5;
  if (Number.isFinite(inProgress) && Number.isFinite(free) &&
      inProgress >= 0 && free >= 0 && inProgress + free > 0) {
    headroom = Math.min(1, Math.max(0.05, free / (inProgress + free)));
  }
  const signed = row?.signed_offer === true || row?.signedOffer === true;
  const offerFactor = signed ? 1
    : row?.offerOnly === false ? 0.70
    : row?.offerOnly === true ? 0.85 : 0.85;
  return headroom * offerFactor;
}

// Miner-attributed session failure classification. A 503 whose
// body says the miner signer is fenced / has a nonce gap / takes
// no new session is the MINER failing to serve after escrow
// opened (boarders proof2), not our RPC/machine fault, and must
// record session-fail + ban. Generic 502/503/504, fetch failed,
// RPC and disconnect stay excluded as our-side faults.
export function isMinerSessionFailure(message) {
  const msg = String(message || '');
  if (/signer[^.]*\b(fenced|nonce gap)\b|nonce gap open|takes no new session|gpu_busy/i.test(msg)) {
    return true;
  }
  if (/fetch failed|\bRPC\b|\b50[234]\b|disconnect/i.test(msg)) return false;
  return /409|401|session\/(open|info|turn)|retirement|ack/i.test(msg);
}

// Simple two-pass voucher floor (user 2026-12-25: "simple ->
// run -> adapt -> stay consistent -> succeed"; idle mints 0).
// Pass 1 at MIN_VOUCHER_ESTIMATE 0.20; only if no candidate
// passes the core gate in the same scan, pass 2 at fallback
// 0.09 -- the contest-proven small-job band (3/3 cooperative
// settle at voucher 0.091/0.137/0.109, escrow 0.13/0.19/0.15).
// Core safety unchanged at both passes (calibration ACTIVE,
// queue, third-party, allowance fit, disproportionate
// big-escrow EV gate, unknown planned-escrow cap in
// supervisor). Explicit floor <= 0.09 is single-pass; 0
// disables (operator escape hatch).
// Mirror: FALLBACK_MIN_VOUCHER_EST in supervisor.py.
const envNumberOrNull = (name) => {
  const raw = String(process.env[name] || '').trim();
  return raw ? Number(raw) : null;
};
export const MIN_VOUCHER_ESTIMATE = envNumberOrNull('FLOP_MIN_VOUCHER_EST');
export const FALLBACK_MIN_VOUCHER_ESTIMATE =
  envNumberOrNull('FLOP_FALLBACK_MIN_VOUCHER_EST');
export const CONFIGURED_PROMPT_TOKENS =
  envNumberOrNull('FLOP_PROMPT_TOKENS') || 0;
export const CONFIGURED_MAX_TURNS = envNumberOrNull('FLOP_TURNS') || 0;
// Long-haul ceiling for FLOP_TURNS / FLOP_MIN_TURNS / --turns /
// --min-turns. Mirrors MAX_TURNS_LIMIT in supervisor.py; defaults
// are unchanged, operators opt in by configuring more turns.
export const MAX_TURNS_LIMIT = 256;
// Optional serving-queue ceiling. Default 12 preserves the
// original gate; waiting must still be 0, free slots >= 3 and
// utilisation <= 75% regardless of this knob. Mirrors
// parse_serving_max_queue_env in supervisor.py and the enrichment
// filter in lib/miner_caps.mjs so the three checks cannot flap
// against each other.
export const DEFAULT_SERVING_MAX_QUEUE = 12;
export function parseServingMaxQueueEnv(env = process.env) {
  const raw = env?.FLOP_SERVING_MAX_QUEUE;
  if (raw === null || raw === undefined || String(raw).trim() === '') {
    return DEFAULT_SERVING_MAX_QUEUE;
  }
  const text = String(raw).trim();
  const value = Number(text);
  if (!Number.isInteger(value) || String(value) !== text ||
      value < 1 || value > 128) {
    throw new Error(
      `FLOP_SERVING_MAX_QUEUE must be an integer in 1..128, got: ${raw}`);
  }
  return value;
}
export const CONFIGURED_MAX_DURATION =
  envNumberOrNull('FLOP_MAX_DURATION') || 0;
export const CONFIGURED_MIN_DURATION =
  envNumberOrNull('FLOP_MIN_DURATION') || 0;
export const CONFIGURED_CLOSE_MARGIN_BLOCKS =
  envNumberOrNull('FLOP_CLOSE_MARGIN_BLOCKS') || 0;
export const CONFIGURED_ESCROW_TARGET_DURATION =
  envNumberOrNull('FLOP_SLOT_ESCROW_TARGET_DURATION') || 0;
export const CONFIGURED_ESCROW_TARGET_MIN_FINISH_TIER =
  envNumberOrNull('FLOP_SLOT_ESCROW_TARGET_MIN_FINISH_TIER') ?? -1;

// Open-path fee estimates at fee multiplier ~100x / spec 1014058
// (verified partialFee via payment_queryInfo, 2026-12-25). These
// are ranking estimates, not a fee cap: --max-fee still guards the
// actual multiplier at signing, and fees move with the multiplier.
export const FORCE_OPEN_FEE_ESTIMATE = 0.85113744657;
export const SIGNED_OFFER_FEE_ESTIMATE = 1.16653694749;
export const DEFAULT_OPEN_TIP_ESTIMATE = envNumberOrNull('FLOP_OPEN_TIP_FLOP');

// Expected open fee by path. A signed-offer announcement or an
// offerOnly miner prices at the signed-offer fee; offerOnly=false
// without an announcement prices at forceOpen (the fallback spend
// actually uses when no mailbox offer matches). Missing offer data
// prices at the signed fee: unproven path, no efficiency credit.
// Directory signed_offer is still only an announcement for ack
// risk (servingRiskFactor); this only prices the likely extrinsic.
export function openFeeEstimate(row) {
  const signed = row?.signed_offer === true || row?.signedOffer === true;
  if (signed || row?.offerOnly !== false) return SIGNED_OFFER_FEE_ESTIMATE;
  return FORCE_OPEN_FEE_ESTIMATE;
}

// Bounded finish-tier factor for ranking. Cooperative-settle
// history is real ack/close evidence, so it may overcome a modest
// efficiency gap (ft4 vs ft1 = 1.33x), but it no longer ranks
// absolutely above a far more efficient job. Recent session/close
// failures (ft<=0) are excluded by the pool filter, not priced.
export function finishTierFactor(tier) {
  if (tier >= 4) return 1;
  if (tier === 3) return 0.92;
  if (tier === 2) return 0.85;
  if (tier === 1) return 0.75;
  return 0.5;
}

// Directory voucher hint, tiebreak only. Credited work counts only
// with >=100 distinct buyers (own-channel sessions earn nothing);
// log scale so a huge directory number cannot swamp efficiency.
export function directoryVoucherHint(row) {
  const v = row?.vouchers;
  const credited = Number(v?.credited) || 0;
  const buyers = Number(v?.buyers) || 0;
  if (!(credited > 0) || buyers < 100) return 0;
  return Math.log1p(credited) + Math.log1p(buyers);
}

// Job-sized escrow: lock only what the planned job needs for the
// 75%-of-escrow tariff brake to fit its voucher potential, never
// below the miner's minEscrow, never above the tier ceiling.
// voucher 0.1092/min 0.10/cap 0.8 -> 0.15; voucher 0.1365/min
// 0.5 -> 0.5 (minEscrow binds).
export function jobSizedEscrow({ voucherPotential, minEscrow, effectiveCap } = {}) {
  const potential = Number(voucherPotential);
  const min = Number(minEscrow);
  const cap = Number(effectiveCap);
  if (![potential, min, cap].every(Number.isFinite) ||
      potential < 0 || min < 0 || cap < 0 || min > cap) return null;
  const sized = Math.ceil((potential / 0.75) * 100 - 1e-9) / 100;
  return Math.min(cap, Math.max(min, sized));
}

export const HIGH_ESCROW_CLOSE_MARGIN_BLOCKS = 1800;

// Adaptive ecosystem survival (2026-12-25): announcement,
// calibration and a finish tier earned hours ago are stale evidence
// in this pool. tlaumonier-bc coop-settled repeatedly, then the next
// channels hit capacity-reservation 409 / session-info 401;
// addr.tools and mtk984-hash passed directory/calibration checks and
// never acked/served. Ranking therefore prices a posterior-ish
// P(serve) x P(cooperative close | serving) from timestamped outcome
// events with hours-scale decay, instead of multiplying static
// finish-tier/history factors. Unknown miners start from a
// conservative prior (serve Beta(1.2,1.8), close Beta(1.5,1.5):
// pSuccess 0.20), never a free pass. Operator evidence weighs half
// of own-miner evidence. A later proven settle is newer evidence and
// rehabilitates an older failure as that failure decays; a fresh
// failure after old settles likewise dominates. Legacy ledgers
// (counters + last timestamps, no events array) are read as capped
// aggregate evidence decayed from their last timestamp, so existing
// ~/.flop/miner-outcomes.json files keep working unchanged.
// Mirror: adaptive_outcome_probability in supervisor.py.
export const ADAPTIVE_SERVE_HALF_LIFE_MS = 6 * 3600_000;
export const ADAPTIVE_CLOSE_HALF_LIFE_MS = 12 * 3600_000;
export const ADAPTIVE_PRIOR = Object.freeze({
  serveAlpha: 1.2, serveBeta: 1.8, closeAlpha: 1.5, closeBeta: 1.5,
});
// A minEscrow-forced plan is disproportionate when it locks >=0.6
// for voucher <35% of escrow (escrow 1.0 / voucher 0.25) or capital
// (escrow+fee+tip) exceeds 10x the realistic voucher. The 10x
// bound stays above ordinary floor jobs priced at the signed-offer
// fee (minEscrow 0.45 / voucher 0.206 / capital ~1.68 = 8.2x). Such a plan
// only passes with proven adaptive success probability >=0.50 and
// expected voucher/capital >=0.06; otherwise idle beats burning
// ~0.916 FLOP of fee+tip on an unproven accept-only miner.
export const ADAPTIVE_DISPROPORTIONATE_MIN_ESCROW = 0.6;
export const ADAPTIVE_DISPROPORTIONATE_VOUCHER_RATIO = 0.35;
export const ADAPTIVE_DISPROPORTIONATE_CAPITAL_MULTIPLE = 10;
export const ADAPTIVE_DISPROPORTIONATE_MIN_P_SUCCESS = 0.50;
export const ADAPTIVE_DISPROPORTIONATE_MIN_EV_PER_CAPITAL = 0.06;
// Voucher is the score (airdrop weight), claim refill is fuel.
// Sustainability is therefore only a bounded secondary factor:
// settled escrow unlocks refill 2x, so net cycle cash per settle
// is approx escrow - (fee+tip) if the claim pays. A 0.32-escrow
// job needs ~31 settles (fees ~28.4) to reach claim-20, net
// about -18.3 before voucher value; escrow 1.0/1.18 proportionate
// jobs are near/above break-even. The factor saturates and is
// clamped [0.75, 1.20] (effective min 0.825 at escrow 0): it can prefer a sustainable big job over
// a similar small one, but it never overrides the disproportionate
// gate above and escrow size alone (without voucher/Gn) earns at
// most +20%, never enough to make a low-voucher job the winner.
// Mirror: _cycle_sustainability_factor in supervisor.py.
export const ADAPTIVE_SUSTAINABILITY_WEIGHT = 0.35;
export function cycleSustainabilityFactor(escrow, feeTip) {
  const e = Number(escrow) || 0;
  const f = Math.max(0, Number(feeTip) || 0);
  const cycleNet = e - f;
  const scale = f > 0 ? f : 0.91613744657;
  const raw = 1 + ADAPTIVE_SUSTAINABILITY_WEIGHT *
    (cycleNet / (Math.abs(cycleNet) + scale));
  return Math.min(1.20, Math.max(0.75, raw));
}

function adaptiveDecay(at, halfLifeMs, now) {
  const t = Number(at) || 0;
  if (!(t > 0)) return 0.35; // seeded/legacy evidence, unknown age
  const age = Math.max(0, now - t);
  return Math.pow(0.5, age / halfLifeMs);
}

export function adaptiveOutcomeProbability(row, outcomes = {}, now = Date.now()) {
  const miners = outcomes?.miners || {};
  const operators = outcomes?.operators || {};
  const own = miners[row?.miner] ||
    miners[String(row?.miner || '').toLowerCase()] || {};
  const op = operators[row?.operator] || {};
  let serveOk = ADAPTIVE_PRIOR.serveAlpha;
  let serveFail = ADAPTIVE_PRIOR.serveBeta;
  let closeOk = ADAPTIVE_PRIOR.closeAlpha;
  let closeFail = ADAPTIVE_PRIOR.closeBeta;
  let evidence = 0;
  const addEvent = (kind, at, scopeWeight, count = 1) => {
    const n = Math.min(3, Math.max(0, Number(count) || 0));
    if (!(n > 0)) return;
    const serveW = scopeWeight * n *
      adaptiveDecay(at, ADAPTIVE_SERVE_HALF_LIFE_MS, now);
    const closeW = scopeWeight * n *
      adaptiveDecay(at, ADAPTIVE_CLOSE_HALF_LIFE_MS, now);
    if (kind === 'coop-settle') {
      serveOk += serveW; closeOk += closeW; evidence += serveW;
    } else if (kind === 'session-success' || kind === 'ack-success') {
      serveOk += serveW; evidence += serveW;
    } else if (kind === 'session-fail' || kind === 'ack-timeout') {
      serveFail += serveW; evidence += serveW;
    } else if (kind === 'close-fail') {
      closeFail += closeW; evidence += closeW;
    } else if (kind === 'close-expiry') {
      // Ambiguous attribution (miner stall vs RPC/machine restart):
      // half-weight close evidence, never a ban by itself.
      closeFail += 0.5 * closeW; evidence += 0.5 * closeW;
    } else if (kind === 'ack-truncate') {
      // Yield truncation on a channel that may still settle: the
      // coop-settle event itself carries serve/close success, so
      // this only adds a small close/yield penalty.
      closeFail += 0.25 * closeW; evidence += 0.25 * closeW;
    }
  };
  const addEntry = (entry, scopeWeight) => {
    const events = Array.isArray(entry?.events) ? entry.events : [];
    if (events.length) {
      for (const e of events.slice(-40)) {
        addEvent(e?.kind, e?.at, scopeWeight, e?.count ?? 1);
      }
      return;
    }
    // Legacy aggregate counters. Ordering discount: whichever side
    // happened last is the fresher ecosystem state.
    const coopAt = Number(entry?.lastCoopAt) || 0;
    const failAt = Number(entry?.lastFailAt) || 0;
    const coopDiscount = failAt > coopAt && coopAt > 0 ? 0.5 : 1;
    const failDiscount = coopAt > failAt && failAt > 0 ? 0.35 : 1;
    if (entry?.coopSettles > 0) {
      addEvent('coop-settle', coopAt || null,
        scopeWeight * coopDiscount, entry.coopSettles);
    }
    if (entry?.sessionFails > 0) {
      addEvent('session-fail', failAt || null,
        scopeWeight * failDiscount, entry.sessionFails);
    }
    if (entry?.closeFails > 0) {
      addEvent('close-fail', failAt || null,
        scopeWeight * failDiscount, entry.closeFails);
    }
    if (entry?.closeExpiries > 0) {
      addEvent('close-expiry', entry.lastCloseExpiryAt || null,
        scopeWeight, entry.closeExpiries);
    }
    if (entry?.ackTruncates > 0) {
      addEvent('ack-truncate', entry.lastAckTruncateAt || null,
        scopeWeight, entry.ackTruncates);
    }
  };
  addEntry(own, 1);
  addEntry(op, 0.5);
  // Directory credited work for many distinct buyers is weak third-
  // party evidence, not proof this miner serves us now.
  const v = row?.vouchers;
  if (v && Number(v.credited) > 0 && Number(v.buyers) >= 100) {
    serveOk += 0.5; closeOk += 0.25; evidence += 0.5;
  }
  const pServe = serveOk / (serveOk + serveFail);
  const pClose = closeOk / (closeOk + closeFail);
  return {
    pServe, pClose, pSuccess: pServe * pClose, evidence,
    serveOk, serveFail, closeOk, closeFail,
  };
}

export function servingJobPlan(row, {
  escrowTarget = 0.8, escrowCap = 0.96, feeEstimate = null,
  tipEstimate = DEFAULT_OPEN_TIP_ESTIMATE,
  promptTokens = CONFIGURED_PROMPT_TOKENS, maxTurns = CONFIGURED_MAX_TURNS, closeMarginBlocks = CONFIGURED_CLOSE_MARGIN_BLOCKS,
  durationSeconds = null, plannedEscrowTarget = 0,
  outcomes = {}, ratioMode = 'conservative', now = Date.now(),
} = {}) {
  const minEscrow = strictFiniteNumber(row?.minEscrowFlop);
  const targetEscrow = Math.max(0, Number(plannedEscrowTarget) || 0);
  // A forced target below the miner's minimum escrow can never
  // open as planned; reject it instead of pricing an impossible
  // escrow (and a null minEscrow must not read as 0).
  if (!Number.isFinite(minEscrow) || minEscrow < 0 ||
      minEscrow > escrowCap || targetEscrow > escrowCap + 1e-9 ||
      (targetEscrow > 0 && targetEscrow < minEscrow - 1e-9)) return null;
  const gnPerTurn = gnPerTurnEstimate(row?.model, promptTokens);
  if (!gnPerTurn) return null;
  const rowDuration = Math.min(Number(row?.maxDurationSeconds || 0), 3600);
  const requestedDuration = Number(durationSeconds);
  const duration = Number.isFinite(requestedDuration) && requestedDuration > 0
    ? Math.min(rowDuration || requestedDuration, requestedDuration, 3600)
    : rowDuration;
  if (duration < 1200) return null;
  // escrowCap (and the legacy escrowTarget alias callers pass as
  // the same tier) is a CEILING, not the amount locked. Plan the
  // job first, then size escrow to it (jobSizedEscrow): a 12-turn
  // 4b job under a 0.8/0.96/1.18 tier locks 0.15, not the tier.
  void escrowTarget;
  const capEst = allowanceCapEstimate(row, outcomes, ratioMode);
  const planAtMargin = (margin) => {
    const allowanceGn = capEst * Math.max(0, duration - margin);
    const fit = Math.floor(allowanceGn / gnPerTurn);
    if (fit < 1) return null;
    const offerTurns = Number(row?.maxTurns);
    const t = Math.max(1, Math.min(maxTurns, fit,
      Number.isFinite(offerTurns) && offerTurns > 0 ? offerTurns : maxTurns));
    let turnsPlanned = t;
    let agg = turnsPlanned * gnPerTurn;
    let potential = agg * VOUCHER_TARIFF;
    let planned = jobSizedEscrow({
      voucherPotential: potential, minEscrow, effectiveCap: escrowCap,
    });
    if (planned === null) return null;
    // Exact per-slot test profile: planned escrow is forced to the
    // target even when job sizing would lock less. Voucher
    // potential is unchanged; capital/refill pricing below uses
    // the forced amount.
    if (targetEscrow) planned = targetEscrow;
    // Tariff brake: payable stops at 75% of planned escrow. When
    // the ceiling/minEscrow binds below the sized escrow, turns
    // beyond the brake mint nothing extra, so the plan (and its
    // allowance wait) stops at the brake instead of overstating
    // voucherEstimate up to the full escrow.
    const brakeTurns = Math.floor(
      (0.75 * planned + 1e-12) / (gnPerTurn * VOUCHER_TARIFF));
    if (brakeTurns < turnsPlanned) {
      turnsPlanned = brakeTurns;
      if (turnsPlanned < 1) return null;
      agg = turnsPlanned * gnPerTurn;
      potential = agg * VOUCHER_TARIFF;
      planned = jobSizedEscrow({
        voucherPotential: potential, minEscrow, effectiveCap: escrowCap,
      });
      if (planned === null) return null;
      if (targetEscrow) planned = targetEscrow;
    }
    return { turns: turnsPlanned, turnsFit: fit, aggregateGn: agg,
      voucherPotential: potential, plannedEscrow: planned,
      closeMarginBlocks: margin };
  };
  const baseMargin = Math.max(0, Number(closeMarginBlocks) || 0);
  let planned = planAtMargin(baseMargin);
  if (!planned) return null;
  // High-escrow close economics (proof 2026-12-25): PLANNED escrow
  // >= 1.18 on a 2400-block window with a 900-block margin expired
  // unsettled. Jobs locking >=1.10 replan with (1.17 planned is
  // economically the same bet as 1.18; no cliff at the tier top),
  // the 1800-block buffer; a small job under a 1.18 ceiling keeps
  // the 1200 margin (raised 2026-12-26 after a 900-margin
  // channel expired during repeated close/RPC/restart delays).
  if (!targetEscrow && planned.plannedEscrow >= 1.10 &&
      baseMargin < HIGH_ESCROW_CLOSE_MARGIN_BLOCKS) {
    planned = planAtMargin(HIGH_ESCROW_CLOSE_MARGIN_BLOCKS);
    if (!planned) return null;
  }
  const escrow = planned.plannedEscrow;
  const { turns, turnsFit, aggregateGn } = planned;
  const voucherEstimate = Math.min(
    escrow, 0.75 * escrow, planned.voucherPotential);
  const effectiveCloseMarginBlocks = planned.closeMarginBlocks;
  // Raw efficiency: expected voucher per capital at risk
  // (planned escrow + open-path fee + tip) per allowance-hour the
  // slot is occupied (aggregateGn / snapshotCapEst blocks).
  // Ranking score then prices proven ack/close risk on top:
  // serving headroom/offer factor, miner history (operator fails,
  // close-expiry, slow ack, truncated yield), and the bounded
  // finish-tier factor. Core gates stay hard filters upstream.
  const resolvedFeeEstimate = Number.isFinite(Number(feeEstimate)) &&
      feeEstimate !== null
    ? Math.max(0, Number(feeEstimate)) : openFeeEstimate(row);
  const resolvedTipEstimate = Number.isFinite(Number(tipEstimate))
    ? Math.max(0, Number(tipEstimate)) : DEFAULT_OPEN_TIP_ESTIMATE;
  const capitalEstimate = escrow + resolvedFeeEstimate + resolvedTipEstimate;
  const allowanceBlocks = capEst > 0
    ? Math.ceil(aggregateGn / capEst) : duration;
  const allowanceHours = Math.max(allowanceBlocks, 1) * BLOCK_SECONDS_EST / 3600;
  const riskFactor = servingRiskFactor(row);
  const rawEfficiencyScore = voucherEstimate /
    (capitalEstimate * allowanceHours);
  const efficiencyScore = riskFactor * rawEfficiencyScore;
  const finishTier = minerFinishTier(row, outcomes, now);
  const tierFactor = finishTierFactor(finishTier);
  const historyFactor = minerHistoryFactor(row, outcomes, now);
  // Adaptive EV ranking: expected voucher (realistic allowance-
  // bounded voucherEstimate x decayed P(serve) x P(coop close))
  // per capital at risk per allowance-hour, times current serving
  // headroom/offer risk. Finish tier/history stay as hard-exclusion
  // (ft<1) and tiebreak evidence, not stale multipliers that double
  // count the same settles the posterior already priced.
  const adaptive = adaptiveOutcomeProbability(row, outcomes, now);
  const expectedVoucher = voucherEstimate * adaptive.pSuccess;
  const expectedVoucherPerCapital = capitalEstimate > 0
    ? expectedVoucher / capitalEstimate : 0;
  const expectedVoucherPerHour = allowanceHours > 0
    ? expectedVoucher / allowanceHours : 0;
  const feeTipEstimate = resolvedFeeEstimate + resolvedTipEstimate;
  const cycleNetEstimate = escrow - feeTipEstimate;
  const sustainabilityFactor =
    cycleSustainabilityFactor(escrow, feeTipEstimate);
  // Primary: expected voucher per capital per allowance-hour.
  // Secondary: bounded claim-cycle sustainability (see above).
  // Voucher-size factor: allowance-hour efficiency alone favors
  // tiny 4B jobs that settle fast but mint little. sqrt(voucher) on escrow-target jobs
  // keeps speed relevant while preferring substantive Gn/model
  // jobs when both can serve.
  const voucherSizeFactor = targetEscrow >= 2 ? Math.sqrt(Math.max(0, voucherEstimate)) : 1;
  const rankingScore = riskFactor * expectedVoucherPerHour /
    capitalEstimate * sustainabilityFactor * voucherSizeFactor;
  // minEscrow disproportionate gate: job-sized escrow for this
  // voucher potential vs what minEscrow forces us to lock.
  const sizedEscrow = Math.ceil(
    (planned.voucherPotential / 0.75) * 100 - 1e-9) / 100;
  const minEscrowBinds = minEscrow > sizedEscrow + 1e-9;
  const capitalMultiple = voucherEstimate > 0
    ? capitalEstimate / voucherEstimate : Infinity;
  const disproportionateMinEscrow = !targetEscrow && minEscrowBinds && (
    (escrow >= ADAPTIVE_DISPROPORTIONATE_MIN_ESCROW &&
      voucherEstimate / escrow <
        ADAPTIVE_DISPROPORTIONATE_VOUCHER_RATIO) ||
    capitalMultiple > ADAPTIVE_DISPROPORTIONATE_CAPITAL_MULTIPLE);
  const targetForced = Boolean(
    targetEscrow && escrow > sizedEscrow + 1e-9);
  const targetDisproportionate = targetForced && (
    voucherEstimate / escrow <
      ADAPTIVE_DISPROPORTIONATE_VOUCHER_RATIO ||
    capitalMultiple > ADAPTIVE_DISPROPORTIONATE_CAPITAL_MULTIPLE);
  // Deliberate target escrow is priced, not rejected merely for a
  // low voucher/escrow ratio. A truly lopsided target job still
  // needs proven pSuccess/EV evidence.
  const evGateOk = (!disproportionateMinEscrow &&
    !targetDisproportionate) || (
    adaptive.pSuccess >= ADAPTIVE_DISPROPORTIONATE_MIN_P_SUCCESS &&
    expectedVoucherPerCapital >=
      ADAPTIVE_DISPROPORTIONATE_MIN_EV_PER_CAPITAL);
  return {
    model: row.model, escrow, turns, turnsFit, gnPerTurn,
    aggregateGn, voucherEstimate, voucherPotential: planned.voucherPotential,
    plannedEscrow: escrow,
    singleTurnVoucher: Math.min(escrow, gnPerTurn * VOUCHER_TARIFF),
    refillUnlock: 2 * escrow,
    feeEstimate: resolvedFeeEstimate, tipEstimate: resolvedTipEstimate,
    capitalEstimate,
    totalCostEstimate: capitalEstimate,
    voucherPerCost: voucherEstimate / capitalEstimate,
    allowanceBlocks, allowanceHours, rawEfficiencyScore,
    efficiencyScore, rankingScore, riskFactor,
    pServe: adaptive.pServe, pClose: adaptive.pClose,
    pSuccess: adaptive.pSuccess, adaptiveEvidence: adaptive.evidence,
    expectedVoucher, expectedVoucherPerCapital, expectedVoucherPerHour,
    cycleNetEstimate, sustainabilityFactor, capitalMultiple,
    sizedEscrow, minEscrowBinds, disproportionateMinEscrow, evGateOk,
    escrowTarget: targetEscrow, targetForced, targetDisproportionate,
    finishTier, finishTierFactor: tierFactor, historyFactor,
    allowanceCapEstimate: capEst,
    allowanceRatio: allowanceRatioEstimate(row, outcomes, ratioMode),
    durationSeconds: duration,
    closeMarginBlocks: effectiveCloseMarginBlocks,
  };
}

// One canonical job plan for pick, ranking, gate, and signing.
// Historical snapshot observations give two views of the same job:
// expected (median currentCap/snapshotCap ratio) prices ranking and
// sizes the escrow actually locked; gate (highest observed ratio,
// therefore lowest snapshotCap) decides the voucher floor. Keeping
// both in one object stops pick logs, supervisor gates, and fresh
// pre-sign checks from silently describing different jobs.
export function canonicalJobPlan(row, opts = {}) {
  const expected = servingJobPlan(row, { ...opts, ratioMode: 'expected' });
  const gate = servingJobPlan(row, { ...opts, ratioMode: 'conservative' });
  if (!expected || !gate) return null;
  return {
    expected,
    gate,
    plannedEscrow: expected.plannedEscrow,
    voucherEstimate: expected.voucherEstimate,
    gateVoucherEstimate: gate.voucherEstimate,
    rankingScore: expected.rankingScore,
  };
}

// Efficiency of one miner at a given escrow tier (the escrow that
// would actually be locked), or 0 when no serving job plan fits.
// Used by filterAndRankMiners; mirrors _job_efficiency in
// supervisor.py.
export function jobEfficiencyScore(row, {
  escrow = 0.8, feeEstimate = null,
  tipEstimate = DEFAULT_OPEN_TIP_ESTIMATE,
  promptTokens = CONFIGURED_PROMPT_TOKENS, maxTurns = CONFIGURED_MAX_TURNS,
  durationSeconds = null, closeMarginBlocks = CONFIGURED_CLOSE_MARGIN_BLOCKS,
  outcomes = {}, escrowTarget = 0,
} = {}) {
  const plan = canonicalJobPlan(row, {
    escrowTarget: escrow, plannedEscrowTarget: escrowTarget,
    escrowCap: escrow, feeEstimate, tipEstimate,
    promptTokens, maxTurns,
    durationSeconds, closeMarginBlocks,
    outcomes,
  });
  return plan ? plan.rankingScore : 0;
}

export async function fetchVoucherTotals({
  readers, address, fetchJson, attempts = 3, delayMs = 3000,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  const bases = splitList(Array.isArray(readers) ? readers.join(',') : readers)
    .map((r) => r.replace(/\/$/, ''));
  const errors = [];
  for (let attempt = 1; attempt <= Math.max(1, attempts); attempt++) {
    for (const reader of bases) {
      try {
        const totals = parseVoucherTotals(
          await fetchJson(`${reader}/api/accounts/${address}/vouchers`),
        );
        if (totals) return { ...totals, reader };
        errors.push(`${reader}: malformed vouchers payload`);
      } catch (e) {
        errors.push(`${reader}: ${String(e?.message || e)}`);
      }
    }
    if (attempt < attempts && delayMs > 0) await sleep(delayMs);
  }
  throw new Error(`voucher fetch failed (${errors.join('; ')})`);
}

// The reader's record of one channel. It answers 503 under load, so
// retry quickly. Null when no reader returned this channel.
export async function fetchChannelRecord({
  readers, channelId, fetchJson, attempts = 8, delayMs = 750,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  const bases = splitList(Array.isArray(readers) ? readers.join(',') : readers)
    .map((r) => r.replace(/\/$/, ''));
  for (let attempt = 1; attempt <= attempts; attempt++) {
    for (const reader of bases) {
      try {
        const record = await fetchJson(`${reader}/api/compute-channels/${channelId}`);
        if (String(record?.channelId).toLowerCase() === String(channelId).toLowerCase()) return record;
      } catch (e) { debugLog('channel-record', e); }
    }
    if (attempt < attempts) await sleep(delayMs);
  }
  return null;
}

// --- Hidden passphrase input ---

// Pure reducer for one chunk of TTY input. Handles pasted/chunked input
// character by character: Enter/EOT finishes, Ctrl-C cancels, DEL/BS erase.
export function applyHiddenInputChunk(state, chunk) {
  let { value, done, cancelled } = state;
  for (const ch of String(chunk)) {
    if (done || cancelled) break;
    if (ch === '\r' || ch === '\n' || ch === '\u0004') done = true;
    else if (ch === '\u0003') cancelled = true;
    else if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
    else if (ch >= ' ') value += ch;
  }
  return { value, done, cancelled };
}

// Buffered sequential line reader over a stream, so several prompts can be
// answered from one pipe ("pass\npass\n") without the first prompt eating
// the whole input. A final line without a trailing newline still counts.
export function createLineReader(stream) {
  let buffer = '';
  let ended = false;
  const waiters = [];
  const lines = [];

  function drain(final = false) {
    for (;;) {
      const idx = buffer.indexOf('\n');
      if (idx < 0) break;
      lines.push(buffer.slice(0, idx).replace(/\r$/, ''));
      buffer = buffer.slice(idx + 1);
    }
    if (final && buffer.length > 0) {
      lines.push(buffer.replace(/\r$/, ''));
      buffer = '';
    }
    while (waiters.length && (lines.length || ended)) {
      waiters.shift()(lines.length ? lines.shift() : '');
    }
  }

  stream.setEncoding?.('utf8');
  stream.on('data', (chunk) => { buffer += chunk; drain(); });
  stream.on('end', () => { ended = true; drain(true); });
  stream.on('error', () => { ended = true; drain(true); });
  stream.resume?.();

  return {
    nextLine() {
      if (lines.length) return Promise.resolve(lines.shift());
      if (ended) return Promise.resolve('');
      return new Promise((resolve) => waiters.push(resolve));
    },
  };
}

let sharedLineReader = null;
function stdinLineReader() {
  if (!sharedLineReader) sharedLineReader = createLineReader(process.stdin);
  return sharedLineReader;
}

export function promptHidden(label, { input = process.stdin, output = process.stdout } = {}) {
  output.write(label);
  if (!input.isTTY) {
    const reader = input === process.stdin ? stdinLineReader() : createLineReader(input);
    return reader.nextLine();
  }
  return new Promise((resolve) => {
    let state = { value: '', done: false, cancelled: false };
    const wasRaw = input.isRaw;
    input.setRawMode(true);
    input.resume();
    input.setEncoding('utf8');
    const onData = (chunk) => {
      state = applyHiddenInputChunk(state, chunk);
      if (!state.done && !state.cancelled) return;
      input.removeListener('data', onData);
      input.setRawMode(Boolean(wasRaw));
      input.pause();
      output.write('\n');
      if (state.cancelled) process.exit(130);
      resolve(state.value);
    };
    input.on('data', onData);
  });
}

// Passphrase resolution order:
//   1. FLOP_PASSPHRASE_STDIN=1 -> one line from stdin (how farm spawns children)
//   2. legacy env vars (manual/headless use only; farm never sets these)
//   3. hidden prompt (TTY) or sequential stdin lines (pipe)
export async function getPassphrase(label, { envNames = ['FLOP_KPASS', 'TECHNOCORE_PASS'] } = {}) {
  if (process.env.FLOP_PASSPHRASE_STDIN === '1') {
    return stdinLineReader().nextLine();
  }
  for (const name of envNames) {
    if (process.env[name]) return process.env[name];
  }
  return promptHidden(label);
}

// Environment for a child script: secrets stripped, stdin flag set. The
// passphrase itself is written to the child's stdin pipe, never argv/env.
export function buildChildEnv(env = process.env) {
  const child = { ...env, FLOP_PASSPHRASE_STDIN: '1' };
  delete child.FLOP_KPASS;
  delete child.TECHNOCORE_PASS;
  return child;
}

// --- Miner endpoint safety + ranking (logic preserved from spend_multiturn) ---

export function isSafeEndpoint(raw) {
  try {
    const u = new URL(String(raw || ''));
    if (u.protocol !== 'https:') return false;
    const h = normalizeHostname(u.hostname);
    if (!h || h === 'localhost' || h.endsWith('.localhost') ||
        h.endsWith('.local') || h.endsWith('.internal') ||
        h.endsWith('.home.arpa')) return false;
    if (h.includes(':')) {
      // IPv6 literal: block unspecified/loopback, link-local
      // fe80::/10, unique-local fc00::/7, multicast ff00::/8,
      // NAT64 64:ff9b::/96 and 64:ff9b:1::/48 (both embed an IPv4
      // target), IPv4-mapped/translated forms, documentation
      // 2001:db8::/32, Teredo 2001::/32 and 6to4 2002::/16 (embed
      // an IPv4 target), and discard-only 100::/64.
      const halves = h.split('::');
      const head = halves[0] ? halves[0].split(':') : [];
      const tail = halves.length > 1 && halves[1] ? halves[1].split(':') : [];
      const hextets = [...head,
        ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'),
        ...tail].map((x) => parseInt(x, 16));
      if (hextets.length !== 8 || hextets.some((x) => !Number.isFinite(x))) return false;
      const [h0, h1, h2, h3] = hextets;
      if (hextets.every((x) => x === 0)) return false; // unspecified ::
      if (hextets.slice(0, 7).every((x) => x === 0) && hextets[7] === 1) return false; // ::1
      if (h0 >= 0xfe80 && h0 <= 0xfebf) return false; // link-local
      if (h0 >= 0xfc00 && h0 <= 0xfdff) return false; // unique-local
      if (h0 >= 0xff00) return false; // multicast
      if (h0 === 0x64 && h1 === 0xff9b) return false; // NAT64
      if (hextets.slice(0, 5).every((x) => x === 0) && hextets[5] === 0xffff) return false; // v4-mapped/translated
      if (h0 === 0x2001 && (h1 === 0xdb8 || h1 === 0)) return false; // documentation / Teredo
      if (h0 === 0x2002) return false; // 6to4
      if (h0 === 0x100 && h1 === 0 && h2 === 0 && h3 === 0) return false; // discard-only
      return true;
    }
    const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
    if (v4) {
      // The URL parser has already normalized integer/hex/octal
      // IPv4 spellings to dotted-quad form.
      const [a, b, c] = [Number(v4[1]), Number(v4[2]), Number(v4[3])];
      if (a === 0 || a === 10 || a === 127) return false; // this-host, private, loopback
      if (a === 172 && b >= 16 && b <= 31) return false; // private
      if (a === 192 && b === 168) return false; // private
      if (a === 169 && b === 254) return false; // link-local / cloud metadata
      if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT shared space
      if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
      if (a >= 240) return false; // reserved, incl. limited broadcast
      // IETF special-purpose / documentation ranges.
      if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
      if (a === 192 && b === 88 && c === 99) return false;
      if (a === 198 && b === 51 && c === 100) return false;
      if (a === 203 && b === 0 && c === 113) return false;
      return true;
    }
    // A single-label hostname is an intranet name, never a public
    // miner endpoint.
    return h.includes('.');
  } catch {
    return false;
  }
}

// Settlement allowance cap estimate (Gn/block) for miner ranking/gating.
// Explicit allowance fields win when the directory provides them.
// Otherwise snapshotCap is cap_gflops divided by a ratio that is NOT
// universal: live channels on 2026-12-24 showed ratios 16/32/40/48/60
// (tlaumonier cap 646,950 -> snapshotCap 40,434 = /16, while another
// miner at cap 167,818 -> 5,244 = /32). A fixed /32 therefore both
// undervalued /16 miners by 2x (26 turns/voucher 0.595 estimated for
// a channel that actually fit 40 turns/0.916) and overvalued /60
// miners by 1.875x. Spend records the proven snapshotCap/currentCap
// ratio per channel into the outcomes ledger; ranking uses the median
// learned ratio for that miner (then operator), gates use the highest
// observed ratio (lowest cap) so a variable ratio cannot pass a gate
// on its best day. No observation yet = the old /32 prior.
export const DEFAULT_ALLOWANCE_RATIO = 32;
function learnedRatios(entry) {
  const rows = Array.isArray(entry?.allowanceRatios) ? entry.allowanceRatios : [];
  return rows
    .map((r) => Number(r?.ratio ?? r))
    .filter((r) => Number.isFinite(r) && r >= 4 && r <= 128)
    .slice(-8);
}
export function allowanceRatioEstimate(row, outcomes = {}, mode = 'conservative') {
  const miners = outcomes?.miners || {};
  const operators = outcomes?.operators || {};
  const own = miners[row?.miner] ||
    miners[String(row?.miner || '').toLowerCase()] || {};
  const op = operators[row?.operator] || {};
  const ratios = learnedRatios(own).length ? learnedRatios(own) : learnedRatios(op);
  if (!ratios.length) return DEFAULT_ALLOWANCE_RATIO;
  if (mode === 'expected') {
    const sorted = [...ratios].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }
  return Math.max(...ratios);
}
export function allowanceCapEstimate(row, outcomes = {}, mode = 'conservative') {
  for (const k of ['allowanceCapGnPerBlock', 'allowance_cap_gn_per_block', 'snapshotCap', 'calibrationCapGnPerBlock']) {
    const v = Number(row?.[k] || 0);
    if (Number.isFinite(v) && v > 0) return v;
  }
  return Math.floor(Number(row?.cap_gflops || 0) /
    allowanceRatioEstimate(row, outcomes, mode));
}

// Proven recipe Gn: one ~30k-token repeat-prompt turn measured
// 1,083,958 Gn on-chain (2026-12-22). Used to derive the miner gate
// target when --target-gn is not passed explicitly, so an already
// running supervisor with older args still cannot open low-cap channels.
export function recipeTargetGn({ turns = 0, minTurns = 0, promptTokens = 0, repeatPrompt = false, promptMode = null } = {}) {
  // Adaptive turns: the miner gate target is the MINIMUM turn count.
  // Gating on the maximum would reject slow miners before the brake
  // can settle them at the minimum. Natural prompts carry the same
  // long context per turn as the repeat recipe, so they need the
  // same allowance target: gating only repeat mode left natural
  // channels with target 0, which disabled the allowance gate and
  // the min-duration floor.
  const gateTurns = Number(minTurns) > 0 ? Number(minTurns) : Number(turns);
  if (!(repeatPrompt || promptMode === 'natural') ||
      !(Number(promptTokens) > 0) || !(gateTurns > 0)) return 0;
  return Math.ceil(gateTurns * 1_083_958 * Number(promptTokens) / 30_000);
}

// Adaptive turn plan: maxTurns is a ceiling, minTurns the floor the
// miner gate and offer filter use. An offer whose maxTurns sits
// between min and max caps the effective ceiling at offer.maxTurns.
export function adaptiveTurnPlan({ maxTurns = 8, minTurns = 8, offerMaxTurns = null } = {}) {
  const clamp = (v, d) => {
    const n = Math.floor(Number(v));
    return Number.isFinite(n) && n >= 1 ? Math.min(MAX_TURNS_LIMIT, n) : d;
  };
  const max = clamp(maxTurns, 8);
  const min = Math.min(max, clamp(minTurns, Math.min(8, max)));
  const offer = Number.isSafeInteger(offerMaxTurns) && offerMaxTurns >= 1
    ? offerMaxTurns : null;
  return {
    minTurns: min,
    maxTurns: max,
    effectiveMaxTurns: offer ? Math.min(max, offer) : max,
  };
}

// Spend CLI parsing lives here (pure, unit-testable) after a live bug:
// --min-turns was documented and passed by the supervisor but had no
// parser branch in spend_multiturn.mjs, so minTurns silently fell back
// to the --turns ceiling and the offer filter demanded 16-turn offers
// (2026-12-22). Every flag the supervisor passes must parse here.
// Native open mode: "offer" requires a live signed mailbox offer and
// never force-opens; "force" preserves offer-first probing with a
// force-open fallback; "direct" opens long channels with a bare
// openChannel (lib/direct-open.mjs, needs --miner/--miner-candidates;
// spend_multiturn.mjs only, supervisor.py rejects it). Legacy --offer-only / FLOP_OFFER_ONLY=1 map to
// "offer". Invalid values resolve to null so callers fail closed.
export function normalizeOpenMode(value) {
  const mode = String(value ?? '').trim().toLowerCase();
  if (['offer', 'offer-only', 'signed'].includes(mode)) return 'offer';
  if (['force', 'force-open', 'fallback'].includes(mode)) return 'force';
  if (mode === 'direct') return 'direct';
  return null;
}

export function resolveOpenMode({ cli = null, envMode = null,
  legacyOfferOnly = false } = {}) {
  if (cli !== null && cli !== undefined && String(cli).trim() !== '') {
    return normalizeOpenMode(cli);
  }
  if (envMode !== null && envMode !== undefined &&
      String(envMode).trim() !== '') {
    return normalizeOpenMode(envMode);
  }
  return legacyOfferOnly ? 'offer' : 'force';
}

// Resolve the effective open mode for parsed spend options. An
// explicit CLI choice always wins, including an invalid one: it must
// stay null so missingSpendOptions fails closed instead of silently
// falling back to force-open. Environment settings apply only when
// the CLI did not choose a mode.
export function resolveSpendOpenMode(opts, env = {}) {
  if (opts?.openModeExplicit) return opts.openMode ?? null;
  return resolveOpenMode({
    envMode: env.FLOP_OPEN_MODE,
    legacyOfferOnly: env.FLOP_OFFER_ONLY === '1',
  });
}

function numericOption(raw, transform = (value) => value) {
  const value = numArg(raw, null);
  return value === null || !Number.isFinite(value) ? null : transform(value);
}

export function parseSpendArgs(argv, { defaultMaxDuration = null } = {}) {
  const opts = {
    keystore: path.join(os.homedir(), '.flop', 'keystore.json'),
    escrow: null,
    turns: null,
    minTurns: null,
    maxTokens: null,
    maxDuration: defaultMaxDuration,
    minDuration: null,
    maxFee: null,
    miner: null,
    minerCandidates: [],
    offerOnly: false,
    openMode: 'force',
    openModeExplicit: false,
    directWait: 0,
    dryRun: false,
    skipPreflight: false,
    clearPending: false,
    resumeOnly: false,
    sessionTimeout: null,
    safeBlocks: null,
    targetGn: 0,
    closeMarginBlocks: null,
    openEraPeriod: null,
    openTipFlop: null,
    openTipMaxFlop: null,
    minVoucherEstimate: null,
    minPlannedEscrow: null,
    escrowTarget: 0,
    escrowTargetDuration: null,
    escrowTargetMinFinishTier: null,
    maxParallel: null,
    slot: 0,
    promptTokens: null,
    repeatPrompt: false,
    promptMode: null,
    journal: null,
    rpc: null, reader: null, flopmeshMiners: null, indexer: null, offerIndexerUrls: null, blacklist: null,
    fallbackMinVoucherEstimate: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--keystore' && argv[i + 1]) opts.keystore = expandHome(argv[++i]);
    else if (a === '--escrow' && argv[i + 1]) opts.escrow = numericOption(argv[++i], (value) => Math.max(0.05, value)); // ceiling; job-sized at signing (0.27 at the 0.20 floor)
    else if (a === '--turns' && argv[i + 1]) opts.turns = numericOption(argv[++i], (value) => Math.max(1, Math.min(MAX_TURNS_LIMIT, Math.floor(value))));
    else if (a === '--min-turns' && argv[i + 1]) opts.minTurns = numericOption(argv[++i], (value) => Math.max(1, Math.min(MAX_TURNS_LIMIT, Math.floor(value))));
    else if (a === '--max-tokens' && argv[i + 1]) opts.maxTokens = numericOption(argv[++i], (value) => Math.max(8, Math.min(1024, Math.floor(value))));
    else if (a === '--max-duration' && argv[i + 1]) opts.maxDuration = numericOption(argv[++i], (value) => Math.max(180, Math.floor(value)));
    else if (a === '--min-duration' && argv[i + 1]) opts.minDuration = numericOption(argv[++i], (value) => Math.max(180, Math.floor(value)));
    else if (a === '--max-fee' && argv[i + 1]) opts.maxFee = numericOption(argv[++i], (value) => Math.max(1, value));
    else if (a === '--miner' && argv[i + 1]) opts.miner = argv[++i];
    else if (a === '--miner-candidates' && argv[i + 1]) {
      opts.minerCandidates = [...new Set(splitList(argv[++i]))].slice(0, 64);
    }
    else if (a === '--strict-miner') opts.strictMiner = true;
    else if (a === '--direct-wait' && argv[i + 1]) opts.directWait = numericOption(argv[++i], (value) => Math.max(0, Math.min(900, Math.floor(value))));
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
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--skip-preflight') opts.skipPreflight = true;
    else if (a === '--clear-pending') opts.clearPending = true;
    else if (a === '--resume-only') opts.resumeOnly = true;
    else if (a === '--session-timeout' && argv[i + 1]) opts.sessionTimeout = numericOption(argv[++i], (value) => value);
    else if (a === '--prompt-tokens' && argv[i + 1]) opts.promptTokens = numericOption(argv[++i], (value) => Math.max(0, Math.min(31000, Math.floor(value))));
    else if (a === '--repeat-prompt') opts.repeatPrompt = true;
    else if (a === '--prompt-mode' && argv[i + 1]) opts.promptMode = ['repeat', 'natural'].includes(argv[++i]) ? argv[i] : null;
    else if (a === '--prompt-mode') opts.promptMode = null;
    else if (a === '--journal' && argv[i + 1]) opts.journal = expandHome(argv[++i]);
    else if (a === '--safe-blocks' && argv[i + 1]) opts.safeBlocks = numericOption(argv[++i], (value) => Math.max(100, Math.min(2000, Math.floor(value))));
    else if (a === '--target-gn' && argv[i + 1]) opts.targetGn = numericOption(argv[++i], (value) => Math.max(0, Math.floor(value)));
    else if (a === '--close-margin-blocks' && argv[i + 1]) opts.closeMarginBlocks = numericOption(argv[++i], (value) => Math.max(0, Math.min(2000, Math.floor(value))));
    else if (a === '--open-era-period' && argv[i + 1]) opts.openEraPeriod = numericOption(argv[++i], (value) => Math.max(4, Math.min(1024, Math.floor(value))));
    else if (a === '--open-tip-flop' && argv[i + 1]) opts.openTipFlop = numericOption(argv[++i], (value) => Math.max(0, Math.min(2, value)));
    else if (a === '--open-tip-max-flop' && argv[i + 1]) opts.openTipMaxFlop = numericOption(argv[++i], (value) => Math.max(0, Math.min(12, value)));
    else if (a === '--min-voucher-est' && argv[i + 1]) opts.minVoucherEstimate = numericOption(argv[++i], (value) => Math.max(0, Math.min(2, value)));
    else if (a === '--fallback-min-voucher-est' && argv[i + 1]) opts.fallbackMinVoucherEstimate = numericOption(argv[++i], (value) => Math.max(0, Math.min(2, value)));
    else if (a === '--min-planned-escrow' && argv[i + 1]) opts.minPlannedEscrow = numericOption(argv[++i], (value) => Math.max(0, Math.min(50, value)));
    else if (a === '--escrow-target' && argv[i + 1]) opts.escrowTarget = numericOption(argv[++i], (value) => Math.max(0, Math.min(50, value)));
    else if (a === '--escrow-target-duration' && argv[i + 1]) opts.escrowTargetDuration = numericOption(argv[++i], (value) => Math.max(180, Math.min(7200, Math.floor(value))));
    else if (a === '--escrow-target-min-finish-tier' && argv[i + 1]) opts.escrowTargetMinFinishTier = numericOption(argv[++i], (value) => Math.max(0, Math.min(10, Math.floor(value))));
    else if (a === '--max-parallel' && argv[i + 1]) opts.maxParallel = numericOption(argv[++i], (value) => Math.max(1, Math.floor(value)));
    else if (a === '--slot' && argv[i + 1]) opts.slot = numericOption(argv[++i], (value) => Math.max(0, Math.floor(value)));
    else if (a === '--rpc' && argv[i + 1]) opts.rpc = String(argv[++i]);
    else if (a === '--reader' && argv[i + 1]) opts.reader = String(argv[++i]);
    else if (a === '--flopmesh-miners' && argv[i + 1]) opts.flopmeshMiners = String(argv[++i]);
    else if (a === '--indexer' && argv[i + 1]) opts.indexer = String(argv[++i]);
    else if (a === '--offer-indexer-urls' && argv[i + 1]) opts.offerIndexerUrls = parseOfferIndexerUrls(argv[++i]);
    else if (a === '--blacklist' && argv[i + 1]) opts.blacklist = String(argv[++i]);
    else if (a === '-h' || a === '--help') opts.help = true;
  }
  opts.offerOnly = opts.openMode === 'offer';
  // Adaptive turns: --turns is the ceiling, --min-turns the floor the
  // miner gate/offer filter use. Default floor = ceiling (old fixed
  // behaviour) when --min-turns is not passed.
  if (opts.promptMode === 'repeat') opts.repeatPrompt = true;
  if (opts.promptMode === 'natural') opts.repeatPrompt = false;
  if (opts.minTurns > 0 && opts.turns > 0) {
    opts.minTurns = Math.min(opts.minTurns, opts.turns);
  }
  if (!opts.targetGn && opts.promptTokens > 0 && opts.minTurns > 0) {
    opts.targetGn = recipeTargetGn(opts);
  }
  return opts;
}


export const REQUIRED_SPEND_OPTIONS = Object.freeze([
  ['escrow', '--escrow'], ['turns', '--turns'],
  ['minTurns', '--min-turns'], ['maxTokens', '--max-tokens'],
  ['maxDuration', '--max-duration'], ['minDuration', '--min-duration'],
  ['maxFee', '--max-fee'], ['safeBlocks', '--safe-blocks'],
  ['closeMarginBlocks', '--close-margin-blocks'],
  ['openEraPeriod', '--open-era-period'],
  ['openTipFlop', '--open-tip-flop'],
  ['minVoucherEstimate', '--min-voucher-est'],
  ['fallbackMinVoucherEstimate', '--fallback-min-voucher-est'],
  ['minPlannedEscrow', '--min-planned-escrow'],
  ['maxParallel', '--max-parallel'],
  ['promptTokens', '--prompt-tokens'], ['promptMode', '--prompt-mode'],
]);

export function missingSpendOptions(opts) {
  const missing = REQUIRED_SPEND_OPTIONS
    .filter(([key]) => opts?.[key] === null || opts?.[key] === undefined)
    .map(([, flag]) => flag);
  if (!['offer', 'force', 'direct'].includes(opts?.openMode)) {
    missing.push('--open-mode <offer|force|direct>');
  }
  if (opts?.openMode === 'direct' && !opts.resumeOnly &&
      !opts.miner && !opts.minerCandidates?.length) {
    missing.push('--miner or --miner-candidates (direct mode)');
  }
  if (Number(opts?.escrowTarget || 0) > 0) {
    if (opts.escrowTargetDuration === null) missing.push('--escrow-target-duration');
    if (opts.escrowTargetMinFinishTier === null) {
      missing.push('--escrow-target-min-finish-tier');
    }
  }
  return missing;
}

// Effective channel window for one miner: the requested duration is a
// ceiling/preference (supervisor recipe 2400); a miner whose signed
// offer only supports 1800 gets an 1800 channel, never a 2400 request
// its offer must reject (market 2026-12-23: all 74 miners 1200/1800).
export function effectiveChannelDuration(row, requestedDuration = 2400) {
  const requested = Math.max(0, Math.floor(Number(requestedDuration || 0)));
  const minerDur = Math.floor(Number(row?.maxDurationSeconds || 0));
  return minerDur > 0 ? Math.min(requested, minerDur) : requested;
}

// A miner is only suitable for a known Gn target when its estimated
// allowance cap covers that target before the close-margin window:
//   capGnPerBlock * (effectiveDuration - closeMarginBlocks) >= targetGn
// Reaching allowance exactly at expiry is a failure mode: cooperative
// close/reconciliation then has no blocks left (observed 2026-12-22).
// Adaptive duration: a window passes ONLY when that formula
// passes with the close margin (cap 570k/1800 ->
// 17812*600 >= 8,671,664; m56-class cap 211286/1800 ->
// 6602*600 = 3,961,200 < target, still rejected). Duration
// floor stays 1800; allowance-impossible jobs reject.
export function minerAllowanceGate(row, {
  targetGn = 0, maxDuration = CONFIGURED_MAX_DURATION, minDuration = CONFIGURED_MIN_DURATION, closeMarginBlocks = CONFIGURED_CLOSE_MARGIN_BLOCKS,
  outcomes = {},
} = {}) {
  const target = Number(targetGn || 0);
  const capGnPerBlock = allowanceCapEstimate(row, outcomes, 'conservative');
  const effectiveDuration = effectiveChannelDuration(row, maxDuration);
  const usableBlocks = Math.max(0, effectiveDuration -
    Math.max(0, Math.floor(Number(closeMarginBlocks || 0))));
  const allowanceGn = capGnPerBlock * usableBlocks;
  const floor = Math.max(0, Math.floor(Number(minDuration || 0)));
  return {
    // The duration floor applies even with no Gn target: a window
    // below min-duration cannot settle safely at any allowance.
    ok: effectiveDuration >= floor &&
      (!(target > 0) || allowanceGn >= target),
    capGnPerBlock,
    allowanceRatio: allowanceRatioEstimate(row, outcomes, 'conservative'),
    effectiveDuration,
    usableBlocks,
    allowanceGn,
    targetGn: target,
  };
}

// Gn per ~30k repeat-prompt turn scales with model size (observed
// 2026-12-23: qwen3-14b 1,083,958 Gn/turn, qwen3-8b 649,706). A
// smaller model needs proportionally more turns to reach the same
// target Gn, and every extra turn is another ack that can time out
// and truncate the channel (m31 8b: ack failed at turn 4 and turn 1
// on two channels the same morning). Ranking therefore prefers
// fewer estimated turns to target over raw cap_gflops.
export function modelParamsB(model) {
  const m = String(model || '').match(/(\d+(?:\.\d+)?)\s*b\b/i);
  return m ? Number(m[1]) : 0;
}

export function estimatedTurnsToTarget(
  row, targetGn, promptTokens = CONFIGURED_PROMPT_TOKENS,
) {
  const gnPerTurn = gnPerTurnEstimate(row?.model, promptTokens);
  if (!gnPerTurn || !(targetGn > 0)) return Number.POSITIVE_INFINITY;
  return Math.ceil(targetGn / gnPerTurn);
}


// Pre-sign SERVING gate (user rule 2026-12-23): "Check the miner
// before you sign. Calibration active on-chain, waiting plus
// in_progress low enough to finish, third-party miner. Busy miners
// accept then fail after escrow opened, and calibration offered but
// not active. Announcement is not capacity, serving is."
//
// Directory rows are announcements: ready/free/cap/signed_offer say
// what a miner claims, not what it can serve right now. Observed
// failures this gate exists to stop, all AFTER escrow opened:
// m48 in_progress=16 -> turn 429 gpu_busy; m60 in_progress=14
// free=2 -> session-open 409 retirement, 0 turns; anguschen
// in_progress=29-33 -> turns fine but allowance settle outlived the
// window; lecca in_progress=26 latency 5.8s despite cap 4.8M.
// Thresholds from live pool 2026-12-23 22:26 WIB: tier-1.18 gate
// pool 27, queue<=12 keeps 7, plus free>=3 and utilisation<=75%
// keeps 5 (surf 7/9, surf 9/7, maro 10/22, boarders 11/5,
// avocet 11/5). No preferred/strict bypass: an explicitly chosen
// busy miner waits until its queue drops, escrow is never the probe.
export const SERVING_GATE = Object.freeze({
  maxQueue: parseServingMaxQueueEnv(), // waiting + in_progress
  minFreeSlots: 3,     // capacity_free_slots
  maxUtilisation: 0.75, // in_progress / (in_progress + free)
  maxChallengeMs: 2500, // /session/info challenge response time
});

export function minerServingGate(row, {
  selfMiner = null,
  requireCalibration = false,
  maxQueue = SERVING_GATE.maxQueue,
  minFreeSlots = SERVING_GATE.minFreeSlots,
  maxUtilisation = SERVING_GATE.maxUtilisation,
} = {}) {
  const reasons = [];
  if (!Number.isInteger(maxQueue) || maxQueue < 1 || maxQueue > 128) {
    reasons.push(`invalid serving max queue ${maxQueue} (must be 1..128)`);
  }
  const miner = String(row?.miner || '');
  if (!miner) reasons.push('no miner address');
  // Third-party only: never sign escrow to our own agent address.
  if (selfMiner && miner && miner === String(selfMiner)) {
    reasons.push('miner is our own agent address (not third-party)');
  }
  if (!row?.ready) reasons.push('not ready');
  if (row?.gasPaused) reasons.push('gasPaused');
  if (row?.calibrationBlocked || row?.calibration_blocked) {
    reasons.push('calibrationBlocked');
  }
  // Calibration must be ACTIVE on-chain (benchmarkBurstCaps lease
  // unexpired, verified by lib/miner_caps.mjs), not merely offered
  // in the directory / signed offer.
  if (requireCalibration && row?.calibrationActive !== true) {
    reasons.push('calibration not proven active on-chain');
  }
  const waiting = strictFiniteNumber(row?.waiting);
  const inProgress = strictFiniteNumber(row?.in_progress);
  const free = strictFiniteNumber(row?.capacity_free_slots);
  if (!Number.isFinite(waiting) || !Number.isFinite(inProgress) ||
      !Number.isFinite(free) ||
      waiting < 0 || inProgress < 0 || free < 0) {
    reasons.push('queue fields missing (waiting/in_progress/free)');
  } else {
    if (waiting !== 0) reasons.push(`waiting=${waiting} (must be 0)`);
    const queue = waiting + inProgress;
    if (queue > maxQueue) {
      reasons.push(`queue waiting+in_progress=${queue} > ${maxQueue}`);
    }
    if (free < minFreeSlots) {
      reasons.push(`free slots=${free} < ${minFreeSlots}`);
    }
    const utilisation = inProgress / Math.max(1, inProgress + free);
    if (utilisation > maxUtilisation) {
      reasons.push(`utilisation=${utilisation.toFixed(2)} > ${maxUtilisation}`);
    }
  }
  return { ok: reasons.length === 0, reasons };
}


// Cooperative settlement is what counts (user, 2026-12-23): agent
// and miner both sign, miner is credited with the verified Gn, the
// agent voucher mints from the same work. Timeout, forced, or
// own-channel settlement earns the miner nothing. So selection must
// prefer a miner who FINISHES AND SIGNS, not one who only accepts:
//   tier 4: THIS miner acked + cooperatively settled with us
//           (miner-level outcomes ledger), no recent failure.
//           Proof3 2026-12-24: surfai queue 1/free 15, operator
//           proven, specific miner never acked force-open,
//           escrow locked to expiry. Operator proof is not
//           miner proof.
//   tier 3: operator-level cooperative settler with us, this
//           specific miner unproven
//   tier 2: directory-proven credited work for many distinct buyers
//           (vouchers.credited > 0, buyers >= 100: third-party demand,
//           not own-channel sessions)
//   tier 1: unknown (announcement only)
//   tier 0: recent session failure after escrow opened
//   tier -1: recent cooperative-close failure (accepted, did not
//           sign) within 24h; also banned in spend, this is defence
//           in depth if the ban file is lost
// Finish tier is priced into rankingScore via finishTierFactor
// (bounded, see above), not ranked absolutely above efficiency:
// every pool member already passed the hard serving gate, and a
// far more efficient job must not lose to history alone.

// Ambiguous close-expiry / slow-ack risk (2026-12-25): proof
// expired before cooperative close after hung/in-progress
// deliveries; W1/W2 acked never. Close-expiry is NOT explicit
// refusal (no ban, no closeFails), but it is proven operator
// close risk for 24h. Slow ack (>100 blocks, worse >300) is
// proven ack latency risk. A cooperative settle after the event
// clears the penalty: finishing-and-signing redeems the miner /
// operator. Own-miner events need an own coop after them;
// operator events are cleared by own or operator coop after.
function closeExpiryRisk(own, op, now) {
  const recent = (at) => Number(at) > 0 && now - Number(at) < 24 * 3600_000;
  const ownAt = Number(own?.lastCloseExpiryAt) || 0;
  const opAt = Number(op?.lastCloseExpiryAt) || 0;
  const ownRisk = recent(ownAt) && !(Number(own?.lastCoopAt) > ownAt);
  const opRisk = recent(opAt) &&
    !(Number(own?.lastCoopAt) > opAt) && !(Number(op?.lastCoopAt) > opAt);
  return ownRisk || opRisk;
}

function ackLatencyRiskBlocks(own, op, now = Date.now()) {
  const worstFor = (entry, ownEntry) => {
    let worst = 0;
    const rows = Array.isArray(entry?.ackLatencies) ? entry.ackLatencies : [];
    const consider = (blocks, at) => {
      const b = Number(blocks) || 0;
      const t = Number(at) || 0;
      if (!(b > 0) || !(t > 0)) return;
      if (now - t >= 24 * 3600_000) return;
      if (t > 0 && Number(entry?.lastCoopAt) > t) return;
      if (ownEntry && t > 0 && Number(ownEntry?.lastCoopAt) > t) return;
      if (b > worst) worst = b;
    };
    for (const r of rows) consider(r?.blocks, r?.at);
    if (!rows.length) consider(entry?.lastAckLatencyBlocks, entry?.lastAckLatencyAt);
    return worst;
  };
  return Math.max(worstFor(own, null), worstFor(op, own));
}

export function minerOutcomeRiskFactor(row, outcomes = {}, now = Date.now()) {
  const miners = outcomes?.miners || {};
  const operators = outcomes?.operators || {};
  const own = miners[row?.miner] ||
    miners[String(row?.miner || '').toLowerCase()] || {};
  const op = operators[row?.operator] || {};
  let factor = 1;
  if (closeExpiryRisk(own, op, now)) factor *= 0.35;
  const ackBlocks = ackLatencyRiskBlocks(own, op, now);
  if (ackBlocks > 300) factor *= 0.5;
  else if (ackBlocks > 100) factor *= 0.75;
  return factor;
}

export function minerFinishTier(row, outcomes = {}, now = Date.now()) {
  const miners = outcomes?.miners || {};
  const operators = outcomes?.operators || {};
  const own = miners[row?.miner] || miners[String(row?.miner || '').toLowerCase()] || {};
  const op = operators[row?.operator] || {};
  const recent = (at, hours) => Number(at) > 0 && now - Number(at) < hours * 3600_000;
  // Ambiguous close-expiry caps proven tiers at directory level
  // for 24h; very slow ack (>300 blocks) caps miner-proven 4 -> 3.
  // Session-fail 0 / close-fail -1 below stay harsher.
  const capTier = (tier) => {
    if (tier <= 0) return tier;
    let capped = tier;
    if (closeExpiryRisk(own, op, now)) capped = Math.min(capped, 2);
    if (ackLatencyRiskBlocks(own, op, now) > 300) capped = Math.min(capped, 3);
    return capped;
  };
  if ((own.closeFails > 0 && recent(own.lastFailAt, 24)) ||
      (op.closeFails > 0 && recent(op.lastFailAt, 24))) return -1;
  // Session failure starts miner-level (one busy/broken node must
  // not taint a whole operator), but ack reliability is operator
  // infra at scale: ambitiouslabs m17 + m13 both PendingAck to
  // deadline within ~1.5h (2026-12-24) while m11 acked and its
  // close stalled, and the supervisor kept picking the same
  // operator family on cap/efficiency. Two operator session
  // fails inside 6h with no cooperative settle after the last
  // fail = operator cooldown (tier 0) for every miner of that
  // operator, except a miner that itself coop-settled after the
  // operator's last fail. One recent operator fail demotes
  // operator-proven tier 3 to directory tier 2.
  const sessionFailedRecently =
    own.sessionFails > 0 && recent(own.lastFailAt, 6);
  const opFails = Number(op.sessionFails) || 0;
  const opFailRecent = opFails > 0 && recent(op.lastFailAt, 6);
  const opCoopAfterFail = Number(op.lastCoopAt) > Number(op.lastFailAt || 0);
  const ownCoopAfterOpFail = own.coopSettles > 0 &&
    Number(own.lastCoopAt) > Number(op.lastFailAt || 0);
  if (opFailRecent && opFails >= 2 && !opCoopAfterFail &&
      !ownCoopAfterOpFail) return 0;
  if (own.coopSettles > 0 && !sessionFailedRecently) return capTier(4);
  if (op.coopSettles > 0 && !sessionFailedRecently) {
    return capTier(opFailRecent && !opCoopAfterFail ? 2 : 3);
  }
  const v = row?.vouchers;
  if (v && Number(v.credited) > 0 && Number(v.buyers) >= 100) return capTier(2);
  if (sessionFailedRecently) return 0;
  return capTier(1);
}

// History quality inside a finish tier. Tier alone says a miner
// signed before; it does not say how much verified work survived
// ack. m35 settled 28.6m Gn (25 turns) while boarders-h100-12
// settled 9.16m Gn after ack 502 cut turn 8 (2026-12-24): both
// ft4, very different voucher per escrow+fee+tip. Factor scales
// efficiency by last cooperative Gn against a 16-turn 14b
// reference (18,320,704), floored so one truncated channel does
// not blacklist a proven signer, with a further 0.7x for an ack
// truncation inside 24h. Seeded settles without Gn data get 0.65
// (proven signer, unknown yield). No miner history = neutral 1;
// finish tier already separates proven from unknown. Operator
// coopGn is not used: seeded/manual entries make its average
// unreliable, miner-level lastCoopGn is exact going forward.
export function minerHistoryFactor(row, outcomes = {}, now = Date.now()) {
  const miners = outcomes?.miners || {};
  const operators = outcomes?.operators || {};
  const own = miners[row?.miner] ||
    miners[String(row?.miner || '').toLowerCase()] || {};
  const op = operators[row?.operator] || {};
  // Operator ack-fail penalty inside the tier: one recent operator
  // session fail halves efficiency, two or more quarters it,
  // unless the operator coop-settled after the last fail. This
  // applies even without own-miner history, so an unproven miner
  // of a failing operator cannot win on raw cap alone.
  const opFails = Number(op.sessionFails) || 0;
  const opPenalty = opFails > 0 && Number(op.lastFailAt) > 0 &&
      now - Number(op.lastFailAt) < 6 * 3600_000 &&
      !(Number(op.lastCoopAt) > Number(op.lastFailAt))
    ? (opFails >= 2 ? 0.25 : 0.5) : 1;
  const riskFactor = minerOutcomeRiskFactor(row, outcomes, now);
  if (!(own.coopSettles > 0)) return Math.max(0.1, opPenalty * riskFactor);
  const gnRef = Number(own.lastCoopGn) > 0 ? Number(own.lastCoopGn)
    : Number(own.coopGn) > 0 ? Number(own.coopGn) / own.coopSettles : 0;
  let factor = gnRef > 0
    ? 0.35 + 0.65 * Math.min(1, gnRef / 18_320_704)
    : 0.65;
  if (own.ackTruncates > 0 && Number(own.lastAckTruncateAt) > 0 &&
      now - Number(own.lastAckTruncateAt) < 24 * 3600_000) {
    factor *= 0.7;
  }
  return Math.max(0.1, Math.min(1, factor * opPenalty * riskFactor));
}

export function filterAndRankMiners(rows, {
  maxEscrow = 0.8, blacklist = new Set(), banned = new Set(),
  endpointBlacklist = new Set(), preferredMiner = null,
  selfMiner = null, requireCalibration = false, outcomes = {},
  targetGn = 0, maxDuration = CONFIGURED_MAX_DURATION, minDuration = CONFIGURED_MIN_DURATION, closeMarginBlocks = CONFIGURED_CLOSE_MARGIN_BLOCKS,
  feeEstimate = null, tipEstimate = DEFAULT_OPEN_TIP_ESTIMATE,
  promptTokens = CONFIGURED_PROMPT_TOKENS, maxTurns = CONFIGURED_MAX_TURNS,
  minVoucherEstimate = MIN_VOUCHER_ESTIMATE,
  fallbackMinVoucherEstimate = FALLBACK_MIN_VOUCHER_ESTIMATE,
  minPlannedEscrow = 0, escrowTarget = 0,
  escrowTargetDuration = CONFIGURED_ESCROW_TARGET_DURATION, escrowTargetMinFinishTier = CONFIGURED_ESCROW_TARGET_MIN_FINISH_TIER,
} = {}) {
  // Serving gate is a hard filter for every candidate, including an
  // explicitly chosen --miner/--strict-miner: preferredMiner only
  // orders candidates (candidateOrder), it never bypasses queue,
  // third-party, or calibration checks (user rule 2026-12-23;
  // supersedes the load-33 preferred bypass from earlier that day).
  void preferredMiner;
  // maxEscrow is a ceiling: the 1800 close buffer applies only
  // when the PLANNED (job-sized) escrow reaches 1.18, which
  // servingJobPlan decides per miner. Forcing it from the ceiling
  // shrank/rejected small jobs that lock 0.15 under a 1.18 tier.
  const effectiveCloseMarginBlocks = closeMarginBlocks;
  // Two-pass floor, same scan: configured floor (default 0.20)
  // first; only an empty pool retries at fallback 0.09. A
  // fallback job never outranks a serving 0.20 job, and core
  // gates never loosen. Explicit floor <= 0.09 single-pass;
  // 0 disables.
  const poolFor = (floor) => (rows || []).filter((m) =>
    m.miner && isSafeEndpoint(m.endpoint) &&
    m.capacity_fits !== false &&
    !endpointHostBlocked(m.endpoint, endpointBlacklist) &&
    !blacklist.has(String(m.miner).toLowerCase()) &&
    !banned.has(String(m.miner).toLowerCase()) &&
    minerServingGate(m, { selfMiner, requireCalibration }).ok &&
    minerFinishTier(m, outcomes) >= 1 &&
    strictFiniteNumber(m.minEscrowFlop) >= 0 &&
    strictFiniteNumber(m.minEscrowFlop) <= maxEscrow &&
    (() => {
      // An unconfigured floor (null/NaN) is not a disabled floor:
      // in JS both null <= 0 and !(null > 0) are true, which used
      // to admit miners with no canonical job plan at all. Only an
      // explicit floor of 0 disables the voucher gate.
      if (!Number.isFinite(floor) || floor < 0) return false;
      const effectiveDuration = effectiveChannelDuration(m, maxDuration);
      const canonical = canonicalJobPlan(m, {
        escrowTarget: maxEscrow, plannedEscrowTarget: escrowTarget,
        escrowCap: maxEscrow,
        feeEstimate, tipEstimate, promptTokens, maxTurns, outcomes,
        closeMarginBlocks: effectiveCloseMarginBlocks,
        durationSeconds: effectiveDuration,
      });
      const plan = canonical?.expected;
      const gatePlan = canonical?.gate;
      if (canonical) {
        m.jobPlan = canonical;
        m.plannedEscrow = plan.plannedEscrow;
        m.voucherEstimate = plan.voucherEstimate;
        m.gateVoucherEstimate = gatePlan.voucherEstimate;
        m.gatePlannedEscrow = gatePlan.plannedEscrow;
        m.efficiencyScore = plan.rankingScore;
        m.pSuccess = plan.pSuccess;
        m.expectedVoucher = plan.expectedVoucher;
        m.expectedVoucherPerCapital = plan.expectedVoucherPerCapital;
        m.expectedVoucherPerHour = plan.expectedVoucherPerHour;
        m.cycleNetEstimate = plan.cycleNetEstimate;
        m.sustainabilityFactor = plan.sustainabilityFactor;
        m.capitalEstimate = plan.capitalEstimate;
        m.evGateOk = gatePlan.evGateOk;
        m.gateVoucherFloor = floor;
      }
      if (!canonical) return floor <= 0;
      if (!(floor > 0)) return true;
      // Disproportionate minEscrow-forced capital needs proven
      // adaptive success. A deliberate escrow target is priced by
      // refill economics and is not rejected merely for its
      // voucher/escrow ratio.
      if (gatePlan.disproportionateMinEscrow && !gatePlan.evGateOk) {
        return false;
      }
      if (Number.isFinite(fallbackMinVoucherEstimate) &&
          fallbackMinVoucherEstimate > 0 &&
          gatePlan.voucherEstimate < fallbackMinVoucherEstimate) {
        return false;
      }
      if (plan.plannedEscrow < Math.max(0, Number(minPlannedEscrow) || 0)) {
        return false;
      }
      if (escrowTarget) {
        // Exact target profile: at least a 2400 window, our own
        // miner or operator cooperative-settle history, exact escrow.
        if (effectiveDuration < escrowTargetDuration) return false;
        if (minerFinishTier(m, outcomes) < escrowTargetMinFinishTier) return false;
        if (Math.abs(plan.plannedEscrow - escrowTarget) > 1e-9) {
          return false;
        }
      }
      // High PLANNED escrow on a short window must still buy
      // enough verified work to justify ack/close expiry risk:
      // duration <3600 locking >=1.10 requires >=16 planned
      // turns and >=0.30 voucher under the 1800-margin plan.
      if (!escrowTarget && plan.plannedEscrow >= 1.10 &&
          effectiveDuration < 3600 &&
          !(gatePlan.turns >= 16 && gatePlan.voucherEstimate >= 0.30)) return false;
      if (!(gatePlan.turns >= 4 && gatePlan.voucherEstimate >= floor)) {
        return false;
      }
      return minerAllowanceGate(m, {
        // Cap the Gn target at 8 substantive turns of THIS model
        // (recipe min-turns), so an 8b/4b that can settle is not
        // rejected for failing a 14b-shaped 16-turn target.
        // Allowance-impossible jobs (cap x usable blocks below
        // the 8-turn target) still reject: they cannot
        // cooperative-close before expiry.
        targetGn: gnPerTurnEstimate(m.model, promptTokens) > 0
          ? Math.min(targetGn, gnPerTurnEstimate(m.model, promptTokens) * 8)
          : targetGn,
        maxDuration, minDuration,
        closeMarginBlocks: effectiveCloseMarginBlocks, outcomes,
      }).ok;
    })(),
  );
  let pool = poolFor(minVoucherEstimate);
  // Pass 2 runs only at a configured, positive fallback floor. A
  // null fallback used to satisfy min > null and then bypass every
  // core gate inside poolFor(null).
  if (!pool.length && !escrowTarget &&
      Number.isFinite(minVoucherEstimate) &&
      Number.isFinite(fallbackMinVoucherEstimate) &&
      fallbackMinVoucherEstimate > 0 &&
      minVoucherEstimate > fallbackMinVoucherEstimate) {
    pool = poolFor(fallbackMinVoucherEstimate);
  }
  pool.sort((a, b) => {
    // Expected voucher per capital per allowance-hour first
    // (rankingScore: raw efficiency x serving/history risk x
    // bounded finish-tier factor). Finish tier is priced, not
    // absolute: a proven signer overcomes a modest gap, never a
    // far more efficient small/fast job. Directory voucher hint
    // is tiebreak only inside a 1% score band, after finish tier.
    const effOpts = {
      escrow: maxEscrow, escrowTarget, feeEstimate, tipEstimate,
      promptTokens, maxTurns, outcomes,
      closeMarginBlocks: effectiveCloseMarginBlocks,
    };
    const scoreA = jobEfficiencyScore(a, {
      ...effOpts, durationSeconds: effectiveChannelDuration(a, maxDuration),
    });
    const scoreB = jobEfficiencyScore(b, {
      ...effOpts, durationSeconds: effectiveChannelDuration(b, maxDuration),
    });
    // 1% log buckets keep the comparator transitive in big pools:
    // same bucket = efficiency tie for finish-tier/hint purposes.
    const bucket = (score) => score > 0
      ? Math.floor(Math.log(score) / Math.log(1.01)) : -Infinity;
    if (bucket(scoreB) !== bucket(scoreA)) {
      return bucket(scoreB) - bucket(scoreA);
    }
    const finishDiff = minerFinishTier(b, outcomes) - minerFinishTier(a, outcomes);
    if (finishDiff !== 0) return finishDiff;
    const hintDiff = directoryVoucherHint(b) - directoryVoucherHint(a);
    if (hintDiff !== 0) return hintDiff;
    if (scoreB !== scoreA) return scoreB - scoreA;
    // Queue is already hard-gated (<=12); inside the pool, allowance
    // cap still outranks small queue differences because it decides
    // whether verified turns can cooperatively settle in-window.
    const turnsA = estimatedTurnsToTarget(a, targetGn, promptTokens);
    const turnsB = estimatedTurnsToTarget(b, targetGn, promptTokens);
    if (Number.isFinite(turnsA) && Number.isFinite(turnsB) && turnsA !== turnsB) {
      return turnsA - turnsB;
    }
    // Allowance cap (Gn/block) decides whether verified turns can
    // settle inside the channel window; it outranks cap_gflops/load.
    const allowDiff = allowanceCapEstimate(b, outcomes, 'expected') - allowanceCapEstimate(a, outcomes, 'expected');
    if (allowDiff !== 0) return allowDiff;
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

// Candidate order for opening: a preferred miner (--miner, chosen by the
// supervisor) goes first, but a pre-open failure on it (no live signed
// offer, banned/filtered out of the ranked pool) must fall through to the
// other ranked miners in the same run. Observed 2026-12-22: supervisor
// forced one miner per attempt; banned/offerless picks burned 120s retry
// cycles while a suitable miner had a verified offer.
export function candidateOrder(ranked, preferredMiner = null, limit = 12, rotate = 0, strict = false, candidateMiners = []) {
  const pool = Array.isArray(ranked) ? ranked : [];
  const cap = Math.max(1, Math.floor(Number(limit) || 12));
  // Supervisor quality-band set: spend may re-pick ONLY inside this
  // exact ordered set (live-offer probe), never fall through to an
  // unranked miner the supervisor did not gate. Preferred stays first.
  const wanted = [...new Set((candidateMiners || []).filter(Boolean))];
  if (wanted.length) {
    const byMiner = new Map(pool.map((m) => [m.miner, m]));
    const ordered = [];
    if (preferredMiner && byMiner.has(preferredMiner)) ordered.push(byMiner.get(preferredMiner));
    for (const miner of wanted) {
      const row = byMiner.get(miner);
      if (row && !ordered.includes(row)) ordered.push(row);
    }
    return ordered.slice(0, cap);
  }
  const preferred = preferredMiner
    ? pool.filter((m) => m.miner === preferredMiner)
    : [];
  // Strict mode (exact test channel): never fall through to another
  // miner. Observed 2026-12-23: --miner was preference only and a
  // failed 32b test opened a 14b channel instead, escrow spent.
  if (strict && preferredMiner) return preferred.slice(0, cap);
  const rest = pool.filter((m) => !preferredMiner || m.miner !== preferredMiner);
  // Parallel workers rotate the fallthrough order by slot so a
  // pre-open failure does not send every slot to the same next miner
  // (2026-12-23: w0+w3 both opened on m31, w1+w2 both on amb-m19;
  // doubled load, turn acks timed out). Preferred stays first.
  const r = rest.length ? ((Math.floor(Number(rotate) || 0) % rest.length) + rest.length) % rest.length : 0;
  const rotated = r ? [...rest.slice(r), ...rest.slice(0, r)] : rest;
  return [...preferred, ...rotated].slice(0, cap);
}

// Live-offer probe decision (P0 audit 2026-12-24): directory
// signed_offer is an announcement, not a mailbox offer. When the
// picked miner has no live matching signed offer but later gated
// candidates remain unprobed, defer its force-open and probe the next
// candidate first -- signed opens land far faster than forceOpen in a
// congested pool and ack is the miner's own commitment. Strict single
// miner and the last probed candidate force-open as before; deferred
// candidates remain the fallback in original order. Probe budget caps
// identity/mailbox latency so a whole pool of offerless miners cannot
// burn the serving window.
export function liveOfferDecision({
  hasSignedOffer = false, strict = false, probesUsed = 0,
  candidatesRemaining = 0, maxProbes = 5, offerOnly = false, openMode = null,
} = {}) {
  if (hasSignedOffer) return 'open-signed';
  if (offerOnly || openMode === 'offer') return 'skip-no-offer';
  if (!strict && candidatesRemaining > 0 && probesUsed < maxProbes) {
    return 'defer-force';
  }
  return 'open-force';
}

// --- Claim / recover decisions (pure, so retry policy is testable) ---

// Pinned FLOP Testnet genesis (same pin as the official SDK's
// D10_FAUCET_GENESIS_HASH). A faucet serving any other genesis is refused.
export const TESTNET_GENESIS_HASH =
  '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';

export function isPinnedTestnetGenesis(genesisHash) {
  return typeof genesisHash === 'string' &&
    genesisHash.toLowerCase() === TESTNET_GENESIS_HASH;
}

export function isValidClaimReceipt(receipt) {
  return typeof receipt === 'string' && /^0x[0-9a-f]{32}$/.test(receipt);
}

function isValidClaimSuccess(json, { hadReceipt = false } = {}) {
  if (!json || json.success !== true) return false;
  if (!Number.isSafeInteger(json.amount) || json.amount <= 0) return false;
  if (typeof json.txHash !== 'string' || !/^0x[0-9a-f]{64}$/i.test(json.txHash)) return false;
  // After an async receipt, the SDK also requires an included/finalized status.
  if (hadReceipt && json.status !== 'included' && json.status !== 'finalized') return false;
  return true;
}

// Claim outcome model ported from @flop-labs/sdk dist/faucet.js:
//   success      valid success payload (see isValidClaimSuccess)
//   busy_queue   faucet_busy with queue:"busy" — attempt not forwarded,
//                retry the SAME nonce after Retry-After
//   busy_nonce   faucet_busy without queue:"busy" — nonce may be recorded
//                as failed; retry with nonce+1
//   busy_same    signing_held — nothing reserved; retry same nonce later
//   fresh_nonce  transfer_failed / transfer_preparation_failed /
//                nonce_reused — definitively unpaid; use a fresh nonce
//   rate_limited HTTP 429 — stop until cooldown expires
//   unknown      ambiguous (other 5xx/408, network, invalid 202/success,
//                any polling error after a receipt except 502
//                transfer_failed): may still pay. Never clear state and
//                never blindly POST again; reconcile the saved nonce/receipt.
//   reject       definitive non-429 4xx refusal

// Faucet refill cycle (user, 2026-12-23): claim, spend, settle,
// claim again. Refill = floor(2 x gross settled escrow since the
// last claim), minimum 10, capped per rolling 24h (100 when
// measured; supervisor.py reads the live cap from /limits). The
// reader's inference-spend total records only the miner's 85%
// share of escrow, so gross escrow = reader settled spend / 0.85.
// Proven live twice: reader delta 19.0485 paid 44 (gross 22.410),
// and reader delta 18.020 paid 42 (gross 21.200). The minimum
// reader settled spend to unlock a refill is 0.425, equal to gross
// escrow 0.50 (live /limits: refillFlop 10,
// refillSpendMultiplier 2, rolling24HourCapFlop 100,
// minimumRefillSpendFlop 0.425, rolloverRequiresSpend true).
// Settled escrow is the unlock: holding balance earns nothing, and
// only cooperative settlement counts. Fees are
// high and temporary (open fee ~1.2 FLOP at ~100x multiplier);
// balance going down is fees + escrow distribution, NOT voucher
// going down: every completed job mints its voucher in full
// (min(settled escrow, Gn x 2e-8)) and vouchers never decrease.
// Claim-cycle target (user 2026-12-25): spend -> cooperative
// settle -> accumulate reader settled spend >= 8.5 (gross
// escrow >= 10) -> claim refill 20-30
// at a favorable faucet window -> spend again. The 0.425 unlock /
// minimum refill 10 is only the eligibility floor, NOT the
// target: claiming 10 after every small settle wastes grant
// slots (per-IP grants/day, faucet busy queue) bolak-balik. Do
// not wait for 30 if a favorable window arrives at 20-29; if
// accumulation naturally reaches ~28-30 first, claim that.
// Estimator only: faucet response + balance delta are the proof.
export const READER_SETTLED_SPEND_SHARE = 0.85;
export function refillEstimate({
  settledSinceLastClaim = 0, claimedRolling24h = 0,
  multiplier = 2, minimum = 10, cap24h = 100, minimumSpend = 0.425,
} = {}) {
  const settled = Number(settledSinceLastClaim) || 0;
  const grossSettledEscrow = settled / READER_SETTLED_SPEND_SHARE;
  const capLeft = Math.max(0, cap24h - (Number(claimedRolling24h) || 0));
  const raw = Math.floor(multiplier * grossSettledEscrow + 1e-9);
  const amount = settled < minimumSpend ? 0 : Math.min(Math.max(minimum, raw), capLeft);
  return {
    eligible: settled >= minimumSpend && capLeft > 0,
    settledSinceLastClaim: settled,
    grossSettledEscrow,
    rawRefill: raw,
    amount,
    capLeft,
    // Reader settled spend still needed to reach the next whole
    // refill FLOP above the minimum, and to saturate the cap.
    settledToBeatMinimum: Math.max(0,
      ((minimum + 1) / multiplier) * READER_SETTLED_SPEND_SHARE - settled),
    settledToSaturateCap: Math.max(0,
      (capLeft / multiplier) * READER_SETTLED_SPEND_SHARE - settled),
  };
}

export const CLAIM_CYCLE_TARGET_REFILL = 20;
export const CLAIM_CYCLE_MIN_SETTLED_SPEND = 8.5; // reader 85% of gross escrow 10; refill 20 at 2x gross
export const CLAIM_CYCLE_ELIGIBILITY_SPEND = 0.425;
export const CLAIM_CYCLE_MIN_REFILL = 10;

// Pure claim-cycle trigger decision, mirrored by
// refill_claim_decision in supervisor.py. Eligible when the
// estimated refill reaches the 20 target (reader settled >= 8.5,
// gross escrow >= 10), which
// already respects the rolling-24h cap via refillEstimate
// (capLeft < 20 caps amount below target and defers). The only
// exception is a truly short balance runway: balance cannot
// fund the next channel while keeping the reserve, and at
// least the minimum refill 10 is unlocked. No stale-claim
// exception: amount 10-19 with healthy balance defers and keeps
// accumulating. Queue admission is never guaranteed by this
// decision; the favorable-window claim engine still decides
// when a POST is actually sent, and a pending same-nonce
// receipt always resumes regardless of this helper.
export function refillClaimDecision({
  settledSinceLastClaim = 0, claimedRolling24h = 0,
  estimate = null, balance = null, reserve = 5,
  nextChannelCost = null,
} = {}) {
  const est = estimate || refillEstimate({
    settledSinceLastClaim, claimedRolling24h,
  });
  const amount = Number(est.amount) || 0;
  const capLeft = Number(est.capLeft) || 0;
  const bal = balance === null || balance === undefined
    ? null : Number(balance);
  const cost = nextChannelCost === null ||
      nextChannelCost === undefined
    ? null : Number(nextChannelCost);
  const runwayShort = bal !== null && Number.isFinite(bal) &&
    cost !== null && Number.isFinite(cost) &&
    bal - cost < Number(reserve);
  if (amount >= CLAIM_CYCLE_TARGET_REFILL) {
    return { ...est, eligible: true, runwayShort,
      reason: 'target-reached' };
  }
  if (amount >= CLAIM_CYCLE_MIN_REFILL && runwayShort) {
    return { ...est, eligible: true, runwayShort,
      reason: 'runway-short' };
  }
  return { ...est, eligible: false, runwayShort,
    reason: capLeft < CLAIM_CYCLE_TARGET_REFILL &&
        (Number(est.settledSinceLastClaim) || 0) >=
          CLAIM_CYCLE_MIN_SETTLED_SPEND
      ? 'cap-left-below-target' : 'below-target' };
}

export function claimDecision(status, json = {}, { hadReceipt = false } = {}) {
  const reason = json && typeof json === 'object' ? json.reason : undefined;
  if (isValidClaimSuccess(json, { hadReceipt })) return 'success';
  // A 429 is final for the session even with a saved receipt: the
  // receipt stays in claim state for reconciliation after the
  // supervisor pause, but polling through a rate limit only extends
  // the edge ban (live 2026-12-29).
  if (status === 429) return 'rate_limited';
  if (hadReceipt) {
    if (status === 502 && reason === 'transfer_failed') return 'fresh_nonce';
    return 'unknown';
  }
  if (reason === 'faucet_busy') return json.queue === 'busy' ? 'busy_queue' : 'busy_nonce';
  if (reason === 'signing_held') return 'busy_same';
  if (reason === 'transfer_failed' || reason === 'transfer_preparation_failed' ||
      reason === 'nonce_reused') return 'fresh_nonce';
  if (status === 0 || status === 408 || status >= 500) return 'unknown';
  if (status === 202 || (status >= 200 && status < 300)) return 'unknown';
  return 'reject';
}

// Saved claim state is cleared only on definitive success/rejection.
// busy_*/fresh_nonce overwrite it with the next nonce; unknown/rate_limited
// keep it (including any receipt) for reconciliation.
export function shouldClearClaimState(decision) {
  return decision === 'success' || decision === 'reject';
}

// Wait before the next claim attempt: exactly the server's Retry-After,
// with NO added jitter/backoff on top (operator instruction 2026-12-21:
// extra wait after retry loses the queue slot). Without Retry-After use
// the configured default; the min-wait floor still applies either way.
// Parse a Retry-After header/body value into whole seconds. The
// header may be delay-seconds or an HTTP-date; Number(date) is NaN,
// which previously fell back to the default wait and could retry
// far earlier than the faucet asked. Invalid/absent -> body value,
// then 0 (caller default). Never negative.
export function claimRetryAfterSec(headers, json = {}, now = Date.now()) {
  const raw = typeof headers?.get === 'function'
    ? headers.get('retry-after') : headers?.['retry-after'];
  if (raw !== null && raw !== undefined && String(raw).trim() !== '') {
    const secs = Number(raw);
    if (Number.isFinite(secs) && secs > 0) return Math.ceil(secs);
    const at = Date.parse(String(raw));
    if (Number.isFinite(at) && at > now) return Math.ceil((at - now) / 1000);
  }
  const body = Number(json?.retryAfterSeconds || 0);
  return Number.isFinite(body) && body > 0 ? Math.ceil(body) : 0;
}

export function claimWaitMs({ retryAfterSec = 0, defaultWaitSec = 30, minWaitSec = 15 } = {}) {
  const waitSec = retryAfterSec > 0 ? retryAfterSec : defaultWaitSec;
  return Math.max(minWaitSec, waitSec) * 1000;
}

// Pinned-chain verification is read-only and must pass before any
// claim POST. A background claim session therefore rides out a
// transient faucet /chain 502/503/504 for up to about 4.5 minutes
// instead of exiting after 30s and waiting for the supervisor's
// next five-minute pending check. Manual/status runs stay short.
// This never relaxes the network/genesis check itself.
export function claimChainRetryPlan({
  maxDurationSec = 0, statusOnly = false,
} = {}) {
  const duration = Math.max(0, Number(maxDurationSec) || 0);
  if (statusOnly || duration <= 0) {
    return { attempts: 3, waitMs: 10_000 };
  }
  const attempts = Math.min(19, Math.max(3,
    Math.floor(duration / 15) + 1));
  return { attempts, waitMs: 15_000 };
}

// Receipt-status polling is a read-only GET with the saved receipt; a
// transient gateway/network failure there must NOT end the claim run.
// Observed 2026-12-22: every supervisor claim exited in ~5s because the
// first status poll returned HTTP 502 and was treated as final unknown,
// even though no new POST is needed to reconcile the same receipt.
// Definitive outcomes still return immediately: success payloads,
// 502 transfer_failed (fresh nonce), non-transient 4xx, and 429.
// A status-route 429 must end the session (rate_limited / STOP [429]
// with the receipt preserved) so the supervisor pauses; continuing
// to poll through it only extends the edge rate limit.
export function claimPollDecision(status, json = {}) {
  if (isValidClaimSuccess(json, { hadReceipt: true })) return 'return';
  if (status === 502 && json?.reason === 'transfer_failed') return 'return';
  if ([0, 202, 408, 500, 502, 503, 504].includes(status)) return 'continue';
  return 'return';
}

// Poll wait. A 202 honours the faucet's Retry-After exactly, with a
// 15s default when none is sent. Gateway/network errors (status 0,
// 408, 5xx) without Retry-After back off 30s doubling to a 60s cap:
// the old 3s default meant ~20 status requests/minute for the whole
// 20-minute poll window, which itself triggered Cloudflare 429s
// (live 2026-12-29). A short Retry-After on an error response is
// floored at the same backoff so it cannot restore the hammering
// cadence; a longer one is honoured as sent.
export function claimPollWaitMs({
  retryAfterSec = 0, defaultWaitSec = null, status = null,
  consecutiveErrors = 0,
} = {}) {
  const ra = Number(retryAfterSec || 0);
  const code = status === null || status === undefined
    ? null : Number(status);
  const isError = code !== null &&
    (code === 0 || code === 408 || code >= 500);
  if (!isError) {
    if (ra > 0) return ra * 1000;
    return Math.max(15, Number(defaultWaitSec) || 0) * 1000;
  }
  const streak = Math.max(1, Math.floor(Number(consecutiveErrors) || 1));
  const backoffSec = Math.min(60, 30 * 2 ** (streak - 1));
  const floorSec = Math.max(backoffSec, Number(defaultWaitSec) || 0);
  return Math.max(ra, floorSec) * 1000;
}

// Reconciling re-POST decision. Official SDK / flop.network/llms.txt:
// repeating the IDENTICAL address+nonce+signature POST is idempotent and
// never pays twice; a fresh nonce is only taken after a final outcome.
// When a saved receipt exists but its status endpoint is stuck (observed
// 2026-12-22: origin_bad_gateway 502 on every status poll for hours),
// ONE identical re-POST per claim session reconciles the claim instead of
// polling a dead status path forever. Outcomes:
//   success      valid success payload (amount + txHash proven)
//   pending      202 pending with a valid receipt: save it, keep polling
//   fresh_nonce  definitive unpaid (transfer_failed et al.): fresh nonce
//   rate_limited HTTP 429: stop until cooldown expires
//   busy_queue   faucet_busy queue:"busy": attempt not forwarded;
//                repeat the identical re-POST after exact Retry-After
//                within the tries budget (the POST route answers
//                definitively while receipt-status stays gateway-502,
//                observed 2026-12-22; 20m status polling must not
//                block this retry lane)
//   busy_same    signing_held: nothing reserved; same retry as above
//   poll         everything else (gateway 5xx, network, 4xx,
//                invalid payloads): keep the saved receipt/state and
//                continue status polling; never advance the nonce and
//                never clear state while a receipt exists.
export function claimReconcileDecision(status, json = {}) {
  const reason = json && typeof json === 'object' ? json.reason : undefined;
  if (isValidClaimSuccess(json)) return 'success';
  if (status === 202 && json?.status === 'pending' && json?.success === false &&
      isValidClaimReceipt(json?.receipt)) return 'pending';
  if (reason === 'transfer_failed' || reason === 'transfer_preparation_failed' ||
      reason === 'nonce_reused') return 'fresh_nonce';
  if (status === 429) return 'rate_limited';
  if (reason === 'faucet_busy' && json.queue === 'busy') return 'busy_queue';
  if (reason === 'signing_held') return 'busy_same';
  return 'poll';
}

// Stale async-receipt escape hatch. Official issues #4279/#4393/
// #4422 document accepted 202 claims whose status route returns
// gateway 502s and whose grant never lands; Cloudflare can also
// replace an origin JSON transfer_failed body with an HTML 502.
// Reconciling that receipt forever wastes every scarce edge slot
// that finally gets through. Rotation is deliberately narrow:
// the receipt must be at least 2 hours old (override with
// FLOP_CLAIM_STALE_RECEIPT_MIN_AGE_MS), at least three
// HTTP 502 outcomes (JSON or not) must be recorded for the nonce,
// and the current balance must not exceed the balance recorded
// when the receipt was created. A JSON 503 faucet_busy /
// signing_held is edge capacity, not evidence that the receipt
// is dead: it neither counts nor resets the 502 evidence, or a
// dead receipt alternating 502/503 would never rotate. Only a
// healthy origin answer (JSON 200/202 or a final 4xx outcome)
// resets the streak. Missing age/balance evidence fails closed.
export const CLAIM_STALE_RECEIPT_MIN_AGE_MS = 2 * 60 * 60_000;
export function claimStaleReceiptMinAgeMs(env = process.env) {
  const raw = Number(env?.FLOP_CLAIM_STALE_RECEIPT_MIN_AGE_MS);
  return Number.isFinite(raw) && raw > 0
    ? raw : CLAIM_STALE_RECEIPT_MIN_AGE_MS;
}
export function staleReceiptPollExit({
  status, receiptCreatedAt = null, nonJson502Count = 0,
  staleEscapeUsed = false, now = Date.now(),
  minAgeMs = CLAIM_STALE_RECEIPT_MIN_AGE_MS,
  minNonJson502 = CLAIM_STALE_RECEIPT_MIN_NON_JSON_502,
} = {}) {
  if (status !== 502 || staleEscapeUsed) return false;
  const createdMs = typeof receiptCreatedAt === 'number'
    ? receiptCreatedAt : Date.parse(String(receiptCreatedAt || ''));
  return Number.isFinite(createdMs) && now - createdMs >= minAgeMs &&
    Number(nonJson502Count) >= minNonJson502;
}
export function nextNonJson502Count(count, { status, isJson, hasReceipt } = {}) {
  const current = Math.max(0, Number(count) || 0);
  if (hasReceipt && status === 502) return current + 1;
  if (isJson && (status === 200 || status === 202 ||
      (status >= 400 && status < 500))) return 0;
  return current;
}
export const CLAIM_STALE_RECEIPT_MIN_NON_JSON_502 = 3;
export function staleReceiptDecision({
  receiptCreatedAt = null, balanceBeforeRaw = null,
  balanceNowRaw = null, nonJson502Count = 0,
  minClaimDeltaRaw = 0n,
  now = Date.now(), minAgeMs = CLAIM_STALE_RECEIPT_MIN_AGE_MS,
  minNonJson502 = CLAIM_STALE_RECEIPT_MIN_NON_JSON_502,
} = {}) {
  const createdMs = typeof receiptCreatedAt === 'number'
    ? receiptCreatedAt : Date.parse(String(receiptCreatedAt || ''));
  const ageMs = Number.isFinite(createdMs) ? now - createdMs : null;
  let balanceBefore = null;
  let balanceNow = null;
  let minDelta = 0n;
  try {
    if (balanceBeforeRaw !== null && balanceBeforeRaw !== undefined &&
        String(balanceBeforeRaw) !== '') balanceBefore = BigInt(String(balanceBeforeRaw));
    if (balanceNowRaw !== null && balanceNowRaw !== undefined &&
        String(balanceNowRaw) !== '') balanceNow = BigInt(String(balanceNowRaw));
    if (minClaimDeltaRaw !== null && minClaimDeltaRaw !== undefined &&
        String(minClaimDeltaRaw) !== '') minDelta = BigInt(String(minClaimDeltaRaw));
  } catch { /* invalid balance evidence fails closed below */ }
  const balanceIncreased = balanceBefore !== null && balanceNow !== null
    ? (minDelta > 0n ? (balanceNow - balanceBefore) >= minDelta : balanceNow > balanceBefore)
    : null;
  const rotate = ageMs !== null && ageMs >= minAgeMs &&
    Number(nonJson502Count) >= minNonJson502 &&
    balanceIncreased === false;
  return {
    rotate,
    ageMs,
    nonJson502Count: Number(nonJson502Count) || 0,
    balanceIncreased,
    reason: rotate ? 'stale-receipt-escape'
      : ageMs === null ? 'receipt-age-unknown'
      : ageMs < minAgeMs ? 'receipt-too-young'
      : Number(nonJson502Count) < minNonJson502
        ? 'insufficient-non-json-502-evidence'
        : balanceIncreased === null ? 'balance-evidence-unknown'
        : 'balance-increased',
  };
}

// Background pre-claim decision, mirrored by
// background_claim_decision in supervisor.py. Edge admission is
// probabilistic, so a target refill starts claiming while the
// balance still has a comfortable runway instead of waiting for
// reserve pressure. The 20-30 target remains intact: a minimum
// refill only starts early on a genuinely short runway.
export const CLAIM_BACKGROUND_BALANCE = 35;
export const CLAIM_BACKGROUND_RUNWAY_BALANCE = 20;
export function backgroundClaimDecision({
  estimate = null, settledSinceLastClaim = 0,
  claimedRolling24h = 0, balance = null, pending = false,
  backgroundBalance = CLAIM_BACKGROUND_BALANCE,
  runwayBalance = CLAIM_BACKGROUND_RUNWAY_BALANCE,
} = {}) {
  const est = estimate || refillEstimate({
    settledSinceLastClaim, claimedRolling24h,
  });
  const amount = Number(est.amount) || 0;
  const bal = balance === null || balance === undefined
    ? null : Number(balance);
  if (pending) return { ...est, eligible: true, reason: 'pending-receipt' };
  if (bal === null || !Number.isFinite(bal)) {
    return { ...est, eligible: false, reason: 'balance-unknown' };
  }
  if (amount >= CLAIM_CYCLE_TARGET_REFILL && bal < backgroundBalance) {
    return { ...est, eligible: true, reason: 'background-target' };
  }
  if (amount >= CLAIM_CYCLE_MIN_REFILL && bal < runwayBalance) {
    return { ...est, eligible: true, reason: 'background-runway' };
  }
  return { ...est, eligible: false,
    reason: amount >= CLAIM_CYCLE_TARGET_REFILL
      ? 'balance-comfortable' : 'below-target' };
}

// Nonce to persist for the next attempt after a busy/fresh outcome.
export function nextClaimNonce(nonce, decision, now = Date.now()) {
  const cur = BigInt(String(nonce));
  if (decision === 'busy_nonce') return String(cur + 1n);
  if (decision === 'fresh_nonce') {
    const fresh = BigInt(Math.floor(now));
    return String(fresh > cur ? fresh : cur + 1n);
  }
  return String(cur);
}

// An offer that cannot run the MINIMUM number of turns must never get
// an escrow opened against it. Offers between min and max are fine:
// adaptiveTurnPlan caps the effective ceiling at offer.maxTurns.
export function offerSupportsTurns(offer, turns) {
  return Number.isSafeInteger(offer?.maxTurns) && offer.maxTurns >= turns;
}

// Force-open fallback plan. Directory miners split in two (observed
// 2026-12-23, ?all=1: 832 rows): offerOnly miners publish signed
// session offers (cheapest live offer then: minEscrow 4.90,
// maxTurns 2, duration 1200), while cheap gate-passing miners
// (offerOnly=false, minEscrow 0.10-1.15) publish NO signed offers at
// all -- 0 offers for all 172 ready miners with minEscrow <= 1.18.
// Those miners are reached by permissionless forceOpen + miner
// forceAck (SDK via=auto/force), not by offer acceptance. An
// offerOnly miner must never be force-opened: it opted into signed
// terms only. Directory maxTurns caps the SLA turn ceiling.
export function forceOpenPlan(target, { turns = 8, minTurns = 8 } = {}) {
  if (!target || target.offerOnly) return null;
  const dirMax = Number(target.maxTurns);
  if (!Number.isSafeInteger(dirMax) || dirMax < minTurns) return null;
  return { maxTurns: Math.min(turns, dirMax) };
}

// Returns { action: 'skip'|'eligible'|'refund', reason, failClosed? }
// Fail-closed: if the timeout fee could not be estimated (paymentInfo
// failed) or maxDuration is missing/invalid, never refund — the anti-loss
// guard cannot be evaluated, so guessing could burn escrow on fees.
export function recoverDecision({
  isOpen, isPendingAck = false, age, maxDur,
  blockNow = null, ackDeadline = null,
  escrowRaw, feeRaw = 0n, freeBalRaw = null, force = false,
  statusOnly = false, paymentInfoOk = true,
}) {
  if (!isOpen && !isPendingAck) return { action: 'skip', reason: 'channel is no longer open' };
  if (isPendingAck) {
    if (!Number.isFinite(blockNow) || blockNow <= 0) {
      return { action: 'skip', failClosed: true, reason: 'blockNow missing/invalid on-chain; refusing to expire PendingAck blind' };
    }
    if (!Number.isFinite(ackDeadline) || ackDeadline <= 0) {
      return { action: 'skip', failClosed: true, reason: 'ackDeadline missing/invalid on-chain; refusing to expire PendingAck blind' };
    }
    if (paymentInfoOk === false) {
      return { action: 'skip', failClosed: true, reason: 'paymentInfo failed; expireForceOpen fee unknown, refusing to refund blind' };
    }
    if (blockNow <= ackDeadline) {
      return { action: 'skip', reason: `${ackDeadline - blockNow} blocks remaining until ackDeadline` };
    }
  } else {
    // A missing/invalid openedAt makes age NaN, and NaN <= maxDur is
    // false, so an unproven age must fail closed here instead of
    // falling through to 'expired'. A negative age (openedAt ahead
    // of head) is equally unproven.
    if (!Number.isFinite(age) || age < 0) {
      return { action: 'skip', failClosed: true, reason: 'channel age missing/invalid on-chain; refusing to refund blind' };
    }
    if (!Number.isFinite(maxDur) || maxDur <= 0) {
      return { action: 'skip', failClosed: true, reason: 'maxDuration missing/invalid on-chain; refusing to refund blind' };
    }
    if (paymentInfoOk === false) {
      return { action: 'skip', failClosed: true, reason: 'paymentInfo failed; timeout fee unknown, refusing to refund blind' };
    }
    if (age <= maxDur) return { action: 'skip', reason: `${maxDur - age} blocks remaining until maxDuration` };
  }
  const escrow = toRawBigInt(escrowRaw);
  const fee = toRawBigInt(feeRaw);
  if (fee < 0n) {
    return { action: 'skip', failClosed: true, reason: 'timeout fee/tip invalid; refusing to refund blind' };
  }
  if (!force && fee > 0n && fee >= escrow) {
    return { action: 'skip', reason: 'anti-loss guard: timeout fee >= escrow' };
  }
  if (statusOnly) return { action: 'eligible', reason: isPendingAck ? 'expired PendingAck channel' : 'expired open channel' };
  if (freeBalRaw !== null && fee > 0n && toRawBigInt(freeBalRaw) <= fee) {
    return { action: 'skip', reason: 'free balance too low for timeout fee' };
  }
  return { action: 'refund', reason: isPendingAck ? 'expired PendingAck channel' : 'expired open channel' };
}

// --- Atomic JSON state files (0600, tmp + rename) ---

export function atomicWriteJson(filePath, value) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, filePath);
  try { fs.chmodSync(filePath, 0o600); } catch (e) { debugLog('state', e); }
}

export function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (e) {
    debugLog('state', `ignoring unreadable state ${filePath}: ${e.message}`);
    return null;
  }
}

// Strict state reader for safety-critical journals: an existing file
// whose JSON is truncated/corrupt (e.g. OOM crash) must fail closed
// rather than reading as absent and permitting a second escrow open.
export function readJsonStrict(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      return { exists: false, data: null, corrupt: false, error: null };
    }
    return { exists: true, data: null, corrupt: true, error: e.message || String(e) };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, data: null, corrupt: true, error: 'journal root is not a JSON object' };
    }
    return { exists: true, data: parsed, corrupt: false, error: null };
  } catch (e) {
    return { exists: true, data: null, corrupt: true, error: e.message || String(e) };
  }
}

export function removeFileSafe(filePath) {
  try { fs.unlinkSync(filePath); } catch (e) { debugLog('state', e); }
}
