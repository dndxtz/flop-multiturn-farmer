// lib/auto-tip.mjs — Zero-dependency opt-in auto-adaptive mempool tip calculator.
// Reads author_pendingExtrinsics, decodes signed extrinsic tips (Polkadot.js
// GenericExtrinsic, pre-parsed objects, or raw SCALE hex/Uint8Array), and
// computes a bounded tip that outranks all but the first block's worth of
// the pool, staying at baseTipFlop when quiet or disabled.
//
// Runtime 1014062 orders the pool by tip times how many such calls fit in
// a block, i.e. tip / block share, so a light call needs a smaller tip
// than a heavy batch. Followed live 2026-12-31 from pool to block (3,754
// opens, 340 blocks, pool 115-1068): tips of 0.2-0.3 FLOP landed 97% with
// a 2-block median, the same as tips of 0.7-1.0.

const PLANCK_PER_FLOP = 1e18;

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

function ceil4(n) {
  return Math.ceil((n * 10000) - 1e-9) / 10000;
}

function hexToBytes(hex) {
  const clean = hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;
  if (clean.length === 0 || (clean.length & 1) !== 0) return null;
  if (!/^[0-9a-fA-F]+$/.test(clean)) return null;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function readCompact(bytes, offset) {
  if (offset >= bytes.length) return null;
  const b0 = bytes[offset];
  const mode = b0 & 0x03;
  if (mode === 0) {
    return { value: BigInt(b0 >> 2), next: offset + 1 };
  }
  if (mode === 1) {
    if (offset + 2 > bytes.length) return null;
    const v = ((b0 | (bytes[offset + 1] << 8)) >>> 2);
    return { value: BigInt(v), next: offset + 2 };
  }
  if (mode === 2) {
    if (offset + 4 > bytes.length) return null;
    const v = ((b0 | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 2);
    return { value: BigInt(v), next: offset + 4 };
  }
  const byteLen = (b0 >> 2) + 4;
  if (offset + 1 + byteLen > bytes.length) return null;
  let value = 0n;
  for (let i = byteLen - 1; i >= 0; i--) {
    value = (value << 8n) | BigInt(bytes[offset + 1 + i]);
  }
  return { value, next: offset + 1 + byteLen };
}

function parseRawScaleSignedExtrinsic(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4) return null;
  const lenDec = readCompact(bytes, 0);
  if (!lenDec) return null;
  const bodyLen = Number(lenDec.value);
  if (!Number.isSafeInteger(bodyLen) || bodyLen <= 0) return null;
  const end = lenDec.next + bodyLen;
  if (end > bytes.length) return null;

  let pos = lenDec.next;
  if (pos >= end) return null;
  const version = bytes[pos++];
  // Bit 0x80 indicates signed extrinsic.
  if ((version & 0x80) === 0) return null;

  // MultiAddress::Id (0x00 + 32 bytes)
  if (pos >= end) return null;
  const addrTag = bytes[pos++];
  if (addrTag !== 0x00) return null;
  pos += 32;
  if (pos > end) return null;

  // MultiSignature: 0 (Ed25519) = 64B, 1 (Sr25519) = 64B, 2 (Ecdsa) = 65B
  if (pos >= end) return null;
  const sigTag = bytes[pos++];
  let sigLen;
  if (sigTag === 0 || sigTag === 1) sigLen = 64;
  else if (sigTag === 2) sigLen = 65;
  else return null;
  pos += sigLen;
  if (pos > end) return null;

  // Era: 0x00 = 1 byte immortal, else 2 bytes mortal
  if (pos >= end) return null;
  const eraFirst = bytes[pos++];
  if (eraFirst !== 0x00) {
    pos += 1;
    if (pos > end) return null;
  }

  // Compact nonce
  const nonceDec = readCompact(bytes, pos);
  if (!nonceDec || nonceDec.next > end) return null;
  pos = nonceDec.next;

  // Compact tip
  const tipDec = readCompact(bytes, pos);
  if (!tipDec || tipDec.next > end) return null;
  pos = tipDec.next;

  // Call index: palletIndex (1B) + callIndex (1B)
  if (pos + 2 > end) return null;
  const palletIndex = bytes[pos];
  const callIndex = bytes[pos + 1];

  const tipFlop = Number(tipDec.value) / PLANCK_PER_FLOP;
  if (!Number.isFinite(tipFlop) || tipFlop < 0) return null;
  return {
    tipFlop,
    section: null,
    method: null,
    palletIndex,
    callIndex,
  };
}

/**
 * Extract signed extrinsic tip (in FLOP) and call metadata from:
 * - Polkadot.js GenericExtrinsic ({ isSigned, tip, method })
 * - Pre-parsed object ({ tipFlop, section?, method?, palletIndex?, callIndex? })
 * - Raw hex string or Uint8Array (SCALE-encoded extrinsic)
 * Returns null for unsigned or malformed inputs; never throws.
 */
export function extractSignedExtrinsicTipFlop(ext) {
  try {
    if (ext == null) return null;

    if (typeof ext === 'string') {
      const bytes = hexToBytes(ext.trim());
      return bytes ? parseRawScaleSignedExtrinsic(bytes) : null;
    }

    if (ext instanceof Uint8Array) {
      return parseRawScaleSignedExtrinsic(ext);
    }

    if (typeof ext === 'object') {
      // Pre-parsed object form
      if (typeof ext.tipFlop === 'number') {
        if (ext.isSigned === false) return null;
        if (!Number.isFinite(ext.tipFlop) || ext.tipFlop < 0) return null;
        return {
          tipFlop: ext.tipFlop,
          section: typeof ext.section === 'string' ? ext.section : null,
          method: typeof ext.method === 'string' ? ext.method : null,
          palletIndex: Number.isInteger(ext.palletIndex) ? ext.palletIndex : null,
          callIndex: Number.isInteger(ext.callIndex) ? ext.callIndex : null,
        };
      }

      // Polkadot.js GenericExtrinsic form
      if ('isSigned' in ext) {
        if (ext.isSigned !== true) return null;
        let tipRaw = 0n;
        if (ext.tip != null) {
          if (typeof ext.tip === 'bigint') tipRaw = ext.tip;
          else if (typeof ext.tip.toBigInt === 'function') tipRaw = ext.tip.toBigInt();
          else if (typeof ext.tip === 'number' && Number.isFinite(ext.tip)) tipRaw = BigInt(Math.trunc(ext.tip));
          else tipRaw = BigInt(String(ext.tip));
        }
        if (tipRaw < 0n) return null;
        const tipFlop = Number(tipRaw) / PLANCK_PER_FLOP;
        if (!Number.isFinite(tipFlop) || tipFlop < 0) return null;

        const m = ext.method;
        const section = typeof m?.section === 'string' ? m.section : null;
        const method = typeof m?.method === 'string' ? m.method : null;
        let palletIndex = null;
        let callIndex = null;
        if (m?.callIndex && m.callIndex.length >= 2) {
          palletIndex = Number(m.callIndex[0]);
          callIndex = Number(m.callIndex[1]);
        }
        return { tipFlop, section, method, palletIndex, callIndex };
      }
    }

    return null;
  } catch {
    return null;
  }
}

// Block share (max of weight and length) per call, measured at runtime
// 1014062. Live shares replace these whenever the call is in the pool.
export const DEFAULT_BLOCK_SHARE = 0.004;
export const OWN_BLOCK_SHARES = Object.freeze({
  'computeChannel.openChannelWithProfiledOffer': 0.0041,
  'computeChannel.openChannel': 0.0034,
  'computeChannel.forceOpen': 0.0030,
  'computeChannel.timeout': 0.0049,
});

const validShare = (v) => Number.isFinite(v) && v > 0 && v <= 1;

function ownBlockShare(targetCall, signed) {
  if (!targetCall) return DEFAULT_BLOCK_SHARE;
  const live = signed
    .filter((x) => x.section === targetCall.section && x.method === targetCall.method && validShare(x.blockShare))
    .map((x) => x.blockShare).sort((a, b) => a - b);
  if (live.length) return live[Math.floor(live.length / 2)];
  return OWN_BLOCK_SHARES[`${targetCall.section}.${targetCall.method}`] ?? DEFAULT_BLOCK_SHARE;
}

/**
 * `pending` items may carry `blockShare` (0..1); others count as
 * DEFAULT_BLOCK_SHARE. The tip outranks everything after the first
 * `targetBlocks` blocks of the pool, ordered by tip / block share.
 */
export function computeAdaptiveTip({
  pending = [],
  baseTipFlop = 0,
  maxTipFlop = 0,
  targetCall = null,
  quietPendingThreshold = 25,
  targetBlocks = 1,
  bumpFactor = 1.05,
  bumpFlatFlop = 0.01,
} = {}) {
  const baseNum = Number(baseTipFlop);
  const maxNum = Number(maxTipFlop);
  const base = Number.isFinite(baseNum) && baseNum >= 0 ? round4(baseNum) : 0;
  const max = Number.isFinite(maxNum) && maxNum >= 0 ? round4(maxNum) : 0;
  const atBase = (mode, reason, n = 0) => ({
    tipFlop: base, mode, reason, pendingTotal: n, poolBlocks: 0, refTipFlop: null,
  });

  if (!(max > base)) return atBase('static', 'disabled');

  const signed = [];
  if (Array.isArray(pending)) {
    for (const ext of pending) {
      const parsed = extractSignedExtrinsicTipFlop(ext);
      if (parsed) signed.push({ ...parsed, blockShare: ext?.blockShare });
    }
  }
  if (signed.length < quietPendingThreshold) return atBase('floor-quiet', 'quiet-mempool', signed.length);

  const own = ownBlockShare(targetCall, signed);
  const ranked = signed
    .map((x) => {
      const share = validShare(x.blockShare) ? x.blockShare : DEFAULT_BLOCK_SHARE;
      return { share, priority: x.tipFlop / share };
    })
    .sort((a, b) => b.priority - a.priority);
  const poolBlocks = Math.round(ranked.reduce((sum, x) => sum + x.share, 0) * 100) / 100;

  let filled = 0;
  let ref = null;
  for (const x of ranked) {
    filled += x.share;
    if (filled >= targetBlocks) { ref = x; break; }
  }
  // The whole pool fits in the target: the base tip already lands.
  if (!ref) return { ...atBase('floor', 'pool-fits', signed.length), poolBlocks };

  const refTip = ref.priority * own;
  const desired = ceil4(refTip * bumpFactor + bumpFlatFlop);
  return {
    tipFlop: round4(Math.min(max, Math.max(base, desired))),
    mode: desired >= max ? 'capped' : (desired <= base ? 'floor' : 'adaptive'),
    reason: 'ok',
    pendingTotal: signed.length,
    poolBlocks,
    refTipFlop: round4(refTip),
    desiredTipFlop: desired,
  };
}

// Wrapper calls vary in weight with what they carry, so they are
// measured per size bucket; every other call has one weight.
// Larger calls are refused by the RPC (HTTP 413 at 43 KB); their length
// share stands in for the weight.
const MAX_WEIGHED_BYTES = 16_384;
const WRAPPER_SECTIONS = new Set(['utility', 'proxy', 'multisig', 'flopSessionKeys']);

/**
 * Attach the live block share to each pending extrinsic, asking the
 * runtime once per call type. Best effort inside `timeoutMs`: whatever
 * is not measured in time keeps the default share.
 */
export async function withBlockShares(api, pending, { timeoutMs = 5000, maxQueries = 60, concurrency = 8 } = {}) {
  const shares = new Map();
  const keyOf = new Map();
  let timer = null;
  try {
    const maxWeight = Number(api.consts.system.blockWeights.perClass.normal.maxTotal.unwrap().refTime.toString());
    const maxLength = Number(api.consts.system.blockLength.max.normal.toString());
    const groups = new Map();
    for (const ext of pending) {
      const { section, method } = ext?.method ?? {};
      if (!ext?.isSigned || !section || typeof ext.toU8a !== 'function') continue;
      const size = WRAPPER_SECTIONS.has(section) || ext.encodedLength > MAX_WEIGHED_BYTES ? `:${Math.round(Math.log2(ext.encodedLength) * 2)}` : '';
      const key = `${section}.${method}${size}`;
      keyOf.set(ext, key);
      if (ext.encodedLength > MAX_WEIGHED_BYTES) {
        shares.set(key, Math.min(1, Math.max(DEFAULT_BLOCK_SHARE, ext.encodedLength / maxLength)));
        continue;
      }
      const g = groups.get(key);
      if (g) g.count++; else groups.set(key, { key, ext, count: 1 });
    }
    const queue = [...groups.values()].sort((a, b) => b.count - a.count).slice(0, maxQueries);
    let stop = false;
    const worker = async () => {
      while (!stop && queue.length) {
        const { key, ext } = queue.shift();
        try {
          const bytes = ext.toU8a();
          const info = await api.call.transactionPaymentApi.queryInfo(bytes, bytes.length);
          const share = Math.max(Number(info.weight.refTime.toString()) / maxWeight, bytes.length / maxLength);
          if (validShare(share)) shares.set(key, share);
        } catch { /* default share */ }
      }
    };
    await Promise.race([
      Promise.all(Array.from({ length: concurrency }, worker)),
      new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
    stop = true;
  } catch { /* metadata unavailable: default shares */ } finally {
    if (timer !== null) clearTimeout(timer);
  }
  return pending.map((ext) => {
    const parsed = extractSignedExtrinsicTipFlop(ext);
    return parsed && { ...parsed, blockShare: shares.get(keyOf.get(ext)) };
  }).filter(Boolean);
}

/**
 * Tip (raw) for one recovery tx. The sweep-wide adaptive tip is used
 * only while fee + tip stays below this channel's escrow; otherwise
 * fall back to the base tip, so congestion cannot make the anti-loss
 * guard skip a refund that is still worthwhile at the base tip.
 */
export function recoverTipRaw({ adaptiveTipRaw, baseTipRaw, feeRaw, escrowRaw, force = false }) {
  if (force || adaptiveTipRaw <= baseTipRaw) return adaptiveTipRaw;
  return feeRaw + adaptiveTipRaw < escrowRaw ? adaptiveTipRaw : baseTipRaw;
}

export async function resolveAdaptiveTip({
  api,
  fallbackApis = [],
  baseTipFlop = 0,
  maxTipFlop = 0,
  targetCall = null,
  timeoutMs = 8000,
  log = console.log,
  weightTimeoutMs = 5000,
} = {}) {
  const baseNum = Number(baseTipFlop);
  const maxNum = Number(maxTipFlop);
  const base = Number.isFinite(baseNum) && baseNum >= 0 ? round4(baseNum) : 0;
  const max = Number.isFinite(maxNum) && maxNum >= 0 ? round4(maxNum) : 0;

  if (!(max > base)) {
    return {
      tipFlop: base,
      mode: 'static',
      reason: 'disabled',
      pendingTotal: 0,
      poolBlocks: 0,
      refTipFlop: null,
    };
  }

  const candidates = [];
  const rawList = [api, ...(Array.isArray(fallbackApis) ? fallbackApis : [])];
  for (const candidate of rawList) {
    if (candidate && typeof candidate?.rpc?.author?.pendingExtrinsics === 'function' && !candidates.includes(candidate)) {
      candidates.push(candidate);
    }
  }

  let lastErr = new Error('author.pendingExtrinsics RPC unavailable');
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    let timer = null;
    try {
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`pendingExtrinsics timeout after ${timeoutMs}ms`)), timeoutMs);
      });
      const pending = await Promise.race([
        Promise.resolve().then(() => candidate.rpc.author.pendingExtrinsics()),
        timeoutPromise,
      ]);
      const list = Array.isArray(pending) ? pending : (pending && typeof pending[Symbol.iterator] === 'function' ? [...pending] : []);
      const res = computeAdaptiveTip({
        pending: await withBlockShares(candidate, list, { timeoutMs: weightTimeoutMs }),
        baseTipFlop: base,
        maxTipFlop: max,
        targetCall,
      });
      if (typeof log === 'function') {
        log(`[auto-tip] tip=${res.tipFlop} FLOP (mode=${res.mode}, pending=${res.pendingTotal}, blocks=${res.poolBlocks}, ref=${res.refTipFlop ?? '-'}, base=${base}, max=${max})`);
      }
      return res;
    } catch (err) {
      lastErr = err;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  const msg = String(lastErr?.message || lastErr || 'unknown error').slice(0, 120);
  if (typeof log === 'function') {
    log(`[auto-tip] fallback tip=${base} FLOP (rpc error: ${msg})`);
  }
  return {
    tipFlop: base,
    mode: 'fallback-error',
    reason: msg,
    pendingTotal: 0,
    poolBlocks: 0,
    refTipFlop: null,
  };
}
