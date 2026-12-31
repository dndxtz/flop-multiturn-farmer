// lib/auto-tip.mjs — Zero-dependency opt-in auto-adaptive mempool tip calculator.
// Reads author_pendingExtrinsics, decodes signed extrinsic tips (Polkadot.js
// GenericExtrinsic, pre-parsed objects, or raw SCALE hex/Uint8Array), and
// computes a bounded tip to land inside the target priority rank during
// mempool congestion while staying at baseTipFlop when quiet or disabled.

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

export function computeAdaptiveTip({
  pending = [],
  baseTipFlop = 0,
  maxTipFlop = 0,
  targetCall = null, // kept for caller compatibility; Substrate shares one block weight budget across all signed calls
  quietPendingThreshold = 25,
  targetRank = 15,
  bumpFactor = 1.05,
  bumpFlatFlop = 0.01,
} = {}) {
  void targetCall;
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
      poolSize: 0,
      poolScope: 'none',
      refTipFlop: null,
    };
  }

  const signed = [];
  if (Array.isArray(pending)) {
    for (const ext of pending) {
      const parsed = extractSignedExtrinsicTipFlop(ext);
      if (parsed) signed.push(parsed);
    }
  }

  if (signed.length < quietPendingThreshold) {
    return {
      tipFlop: base,
      mode: 'floor-quiet',
      reason: 'quiet-mempool',
      pendingTotal: signed.length,
      poolSize: signed.length,
      poolScope: 'all',
      refTipFlop: null,
    };
  }

  const pool = signed;
  const poolScope = 'all';

  const descTips = pool.map((item) => item.tipFlop).sort((a, b) => b - a);
  const rankIdx = Math.min(Math.max(0, Math.floor(targetRank) - 1), descTips.length - 1);
  const refTip = descTips[rankIdx];
  const desired = ceil4(refTip * bumpFactor + bumpFlatFlop);
  const clamped = round4(Math.min(max, Math.max(base, desired)));
  const mode = desired >= max ? 'capped' : (desired <= base ? 'floor' : 'adaptive');

  return {
    tipFlop: clamped,
    mode,
    reason: 'ok',
    pendingTotal: signed.length,
    poolSize: pool.length,
    poolScope,
    refTipFlop: round4(refTip),
    desiredTipFlop: desired,
  };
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
  quietPendingThreshold = 25,
  targetRank = 15,
  bumpFactor = 1.05,
  bumpFlatFlop = 0.01,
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
      poolSize: 0,
      poolScope: 'none',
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
        pending: list,
        baseTipFlop: base,
        maxTipFlop: max,
        targetCall,
        quietPendingThreshold,
        targetRank,
        bumpFactor,
        bumpFlatFlop,
      });
      if (typeof log === 'function') {
        log(`[auto-tip] tip=${res.tipFlop} FLOP (mode=${res.mode}, scope=${res.poolScope}, pending=${res.pendingTotal}, pool=${res.poolSize}, ref=${res.refTipFlop ?? '-'}, base=${base}, max=${max})`);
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
    poolSize: 0,
    poolScope: 'none',
    refTipFlop: null,
  };
}
