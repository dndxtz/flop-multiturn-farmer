import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractSignedExtrinsicTipFlop,
  computeAdaptiveTip,
  resolveAdaptiveTip,
  recoverTipRaw,
} from '../lib/auto-tip.mjs';
import { parseFlopToRaw, recoverDecision } from '../lib/common.mjs';

// Helper to encode unsigned BigInt in SCALE compact format for tests.
function encodeCompact(n) {
  const v = BigInt(n);
  if (v < 64n) return Uint8Array.from([Number(v << 2n)]);
  if (v < 16384n) {
    const x = Number((v << 2n) | 1n);
    return Uint8Array.from([x & 0xff, (x >> 8) & 0xff]);
  }
  if (v < 1073741824n) {
    const x = Number((v << 2n) | 2n);
    return Uint8Array.from([x & 0xff, (x >> 8) & 0xff, (x >> 16) & 0xff, (x >> 24) & 0xff]);
  }
  const bytes = [];
  let tmp = v;
  while (tmp > 0n) {
    bytes.push(Number(tmp & 0xffn));
    tmp >>= 8n;
  }
  while (bytes.length < 4) bytes.push(0);
  const header = ((bytes.length - 4) << 2) | 3;
  return Uint8Array.from([header, ...bytes]);
}

function buildRawExtrinsic({
  signed = true,
  addrTag = 0x00,
  sigTag = 0x00,
  mortalEra = true,
  nonce = 7n,
  tipRaw = 500_000_000_000_000_000n, // 0.5 FLOP
  palletIndex = 23,
  callIndex = 4,
} = {}) {
  const parts = [];
  parts.push(Uint8Array.from([signed ? 0x84 : 0x04]));
  if (signed) {
    parts.push(Uint8Array.from([addrTag]), new Uint8Array(32).fill(0x11));
    const sigLen = sigTag === 2 ? 65 : 64;
    parts.push(Uint8Array.from([sigTag]), new Uint8Array(sigLen).fill(0x22));
    parts.push(mortalEra ? Uint8Array.from([0x15, 0x02]) : Uint8Array.from([0x00]));
    parts.push(encodeCompact(nonce));
    parts.push(encodeCompact(tipRaw));
  }
  parts.push(Uint8Array.from([palletIndex, callIndex, 0xaa, 0xbb]));
  const bodyLen = parts.reduce((acc, p) => acc + p.length, 0);
  const lenPrefix = encodeCompact(BigInt(bodyLen));
  const out = new Uint8Array(lenPrefix.length + bodyLen);
  out.set(lenPrefix, 0);
  let off = lenPrefix.length;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function bytesToHex(u8) {
  return '0x' + Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');
}

test('extractSignedExtrinsicTipFlop handles Polkadot.js GenericExtrinsic, pre-parsed, and raw SCALE', () => {
  // Polkadot.js GenericExtrinsic mock
  const pjs = {
    isSigned: true,
    tip: { toBigInt: () => 250_000_000_000_000_000n },
    method: { section: 'computeChannel', method: 'forceOpen', callIndex: Uint8Array.from([23, 5]) },
  };
  assert.deepEqual(extractSignedExtrinsicTipFlop(pjs), {
    tipFlop: 0.25,
    section: 'computeChannel',
    method: 'forceOpen',
    palletIndex: 23,
    callIndex: 5,
  });
  assert.equal(extractSignedExtrinsicTipFlop({ isSigned: false, tip: { toBigInt: () => 0n } }), null);

  // Pre-parsed object
  assert.deepEqual(
    extractSignedExtrinsicTipFlop({ tipFlop: 0.42, section: 'computeChannel', method: 'openWithOffer' }),
    { tipFlop: 0.42, section: 'computeChannel', method: 'openWithOffer', palletIndex: null, callIndex: null },
  );
  assert.equal(extractSignedExtrinsicTipFlop({ tipFlop: -1 }), null);
  assert.equal(extractSignedExtrinsicTipFlop({ tipFlop: 0.5, isSigned: false }), null);

  // Raw SCALE Uint8Array & hex string (Ed25519 mortal, Ecdsa immortal)
  const rawEd = buildRawExtrinsic({ sigTag: 0, mortalEra: true, tipRaw: 750_000_000_000_000_000n, palletIndex: 23, callIndex: 2 });
  assert.deepEqual(extractSignedExtrinsicTipFlop(rawEd), {
    tipFlop: 0.75,
    section: null,
    method: null,
    palletIndex: 23,
    callIndex: 2,
  });
  const rawEcdsa = buildRawExtrinsic({ sigTag: 2, mortalEra: false, nonce: 1000n, tipRaw: 0n, palletIndex: 23, callIndex: 9 });
  assert.deepEqual(extractSignedExtrinsicTipFlop(bytesToHex(rawEcdsa)), {
    tipFlop: 0,
    section: null,
    method: null,
    palletIndex: 23,
    callIndex: 9,
  });

  // Unsigned & malformed never throw and return null
  const unsigned = buildRawExtrinsic({ signed: false });
  assert.equal(extractSignedExtrinsicTipFlop(unsigned), null);
  assert.equal(extractSignedExtrinsicTipFlop('0xzzzz'), null);
  assert.equal(extractSignedExtrinsicTipFlop('0x048400'), null);
  assert.equal(extractSignedExtrinsicTipFlop(new Uint8Array([1, 2])), null);
  assert.equal(extractSignedExtrinsicTipFlop(null), null);
  assert.equal(extractSignedExtrinsicTipFlop(undefined), null);
});

test('computeAdaptiveTip static/disabled, quiet mempool, same-call vs all pool, and strict clamp', () => {
  // Disabled when maxTipFlop <= baseTipFlop
  const dis = computeAdaptiveTip({ pending: [{ tipFlop: 1 }], baseTipFlop: 0.065, maxTipFlop: 0.065 });
  assert.equal(dis.mode, 'static');
  assert.equal(dis.reason, 'disabled');
  assert.equal(dis.tipFlop, 0.065);

  const disZero = computeAdaptiveTip({ pending: [{ tipFlop: 1 }], baseTipFlop: 0.065, maxTipFlop: 0 });
  assert.equal(disZero.mode, 'static');
  assert.equal(disZero.tipFlop, 0.065);

  // Quiet mempool (< 25 signed pending)
  const quiet = computeAdaptiveTip({
    pending: Array.from({ length: 24 }, () => ({ tipFlop: 0.9 })),
    baseTipFlop: 0.065,
    maxTipFlop: 1.2,
  });
  assert.equal(quiet.mode, 'floor-quiet');
  assert.equal(quiet.tipFlop, 0.065);
  assert.equal(quiet.pendingTotal, 24);

  // Always ranks against full signed mempool (poolScope === 'all') even when >= 10 low-tip calls match targetCall
  const fullPoolPending = [
    ...Array.from({ length: 20 }, () => ({ tipFlop: 0.6, section: 'computeChannel', method: 'forceOpen' })),
    ...Array.from({ length: 15 }, () => ({
      tipFlop: 0.05,
      section: 'computeChannel',
      method: 'openChannelWithProfiledOffer',
    })),
  ];
  const fullRes = computeAdaptiveTip({
    pending: fullPoolPending,
    baseTipFlop: 0.065,
    maxTipFlop: 1.2,
    targetCall: { section: 'computeChannel', method: 'openChannelWithProfiledOffer' },
  });
  assert.equal(fullRes.poolScope, 'all');
  assert.equal(fullRes.poolSize, 35);
  assert.equal(fullRes.refTipFlop, 0.6);
  // ceil((0.6 * 1.05 + 0.01) * 10000) / 10000 = 0.64 (does NOT underbid at 0.065!)
  assert.equal(fullRes.tipFlop, 0.64);
  assert.equal(fullRes.mode, 'adaptive');

  // Fewer than 10 matching targetCall falls back to all signed pending
  const mixedPending = [
    ...Array.from({ length: 20 }, () => ({ tipFlop: 0.5, section: 'balances', method: 'transferKeepAlive' })),
    ...Array.from({ length: 9 }, () => ({ tipFlop: 0.05, section: 'computeChannel', method: 'forceOpen' })),
    { isSigned: false, tipFlop: 9.9 }, // ignored
  ];
  const allRes = computeAdaptiveTip({
    pending: mixedPending,
    baseTipFlop: 0.065,
    maxTipFlop: 1.2,
    targetCall: { section: 'computeChannel', method: 'forceOpen' },
  });
  assert.equal(allRes.poolScope, 'all');
  assert.equal(allRes.poolSize, 29);
  assert.equal(allRes.refTipFlop, 0.5);
  // ceil((0.5 * 1.05 + 0.01) * 10000) / 10000 = 0.535
  assert.equal(allRes.tipFlop, 0.535);

  // Strict ceiling clamp
  const highPending = Array.from({ length: 30 }, () => ({ tipFlop: 1.5 }));
  const capped = computeAdaptiveTip({ pending: highPending, baseTipFlop: 0.065, maxTipFlop: 1.2 });
  assert.equal(capped.tipFlop, 1.2);
  assert.equal(capped.mode, 'capped');

  // Strict floor clamp
  const lowPending = Array.from({ length: 30 }, () => ({ tipFlop: 0.01 }));
  const floored = computeAdaptiveTip({ pending: lowPending, baseTipFlop: 0.065, maxTipFlop: 1.2 });
  assert.equal(floored.tipFlop, 0.065);
  assert.equal(floored.mode, 'floor');
});

test('resolveAdaptiveTip makes 0 RPC calls when disabled, adapts when enabled, and falls back on RPC error/timeout', async () => {
  let rpcCalls = 0;
  const mockApi = {
    rpc: {
      author: {
        pendingExtrinsics: async () => {
          rpcCalls += 1;
          return Array.from({ length: 30 }, () => ({ tipFlop: 0.4, section: 'computeChannel', method: 'forceOpen' }));
        },
      },
    },
  };

  // Disabled -> 0 RPC calls
  const staticRes = await resolveAdaptiveTip({ api: mockApi, baseTipFlop: 0.065, maxTipFlop: 0, log: () => {} });
  assert.equal(rpcCalls, 0);
  assert.equal(staticRes.mode, 'static');
  assert.equal(staticRes.tipFlop, 0.065);

  // Enabled -> 1 RPC call + [auto-tip] log line
  const logs = [];
  const adaptRes = await resolveAdaptiveTip({
    api: mockApi,
    baseTipFlop: 0.065,
    maxTipFlop: 1.2,
    targetCall: { section: 'computeChannel', method: 'forceOpen' },
    log: (line) => logs.push(line),
  });
  assert.equal(rpcCalls, 1);
  assert.equal(adaptRes.tipFlop, 0.43); // 0.4 * 1.05 + 0.01 = 0.43
  assert.ok(logs.some((l) => l.includes('[auto-tip]')));

  // RPC error -> safe fallback without throw
  const errApi = { rpc: { author: { pendingExtrinsics: async () => { throw new Error('ws closed'); } } } };
  const errRes = await resolveAdaptiveTip({ api: errApi, baseTipFlop: 0.07, maxTipFlop: 1.0, log: () => {} });
  assert.equal(errRes.mode, 'fallback-error');
  assert.equal(errRes.tipFlop, 0.07);

  // RPC timeout -> safe fallback without throw
  const slowApi = { rpc: { author: { pendingExtrinsics: () => new Promise(() => {}) } } };
  const toRes = await resolveAdaptiveTip({ api: slowApi, baseTipFlop: 0.07, maxTipFlop: 1.0, timeoutMs: 25, log: () => {} });
  assert.equal(toRes.mode, 'fallback-error');
  assert.equal(toRes.tipFlop, 0.07);

  // Primary RPC fails/times out -> failover to fallbackApis[0] returns adaptive tip
  let fallbackCalls = 0;
  const healthyFallback = {
    rpc: {
      author: {
        pendingExtrinsics: async () => {
          fallbackCalls += 1;
          return Array.from({ length: 30 }, () => ({ tipFlop: 0.5, section: 'computeChannel', method: 'forceOpen' }));
        },
      },
    },
  };
  const foErrRes = await resolveAdaptiveTip({
    api: errApi,
    fallbackApis: [healthyFallback],
    baseTipFlop: 0.065,
    maxTipFlop: 1.2,
    timeoutMs: 25,
    log: () => {},
  });
  assert.equal(fallbackCalls, 1);
  assert.equal(foErrRes.mode, 'adaptive');
  assert.equal(foErrRes.poolScope, 'all');
  assert.equal(foErrRes.tipFlop, 0.535);

  const foTimeoutRes = await resolveAdaptiveTip({
    api: slowApi,
    fallbackApis: [healthyFallback],
    baseTipFlop: 0.065,
    maxTipFlop: 1.2,
    timeoutMs: 25,
    log: () => {},
  });
  assert.equal(fallbackCalls, 2);
  assert.equal(foTimeoutRes.mode, 'adaptive');
  assert.equal(foTimeoutRes.tipFlop, 0.535);
});

test('recoverTipRaw keeps small-escrow refunds eligible during congestion', () => {
  const raw = (v) => parseFlopToRaw(v);
  const pick = (escrow, fee, force = false) => recoverTipRaw({
    adaptiveTipRaw: raw('1.5'), baseTipRaw: raw('0.07'),
    feeRaw: raw(fee), escrowRaw: raw(escrow), force,
  });
  const decide = (escrow, fee, tip) => recoverDecision({
    isOpen: true, age: 5000, maxDur: 3600,
    escrowRaw: raw(escrow), feeRaw: raw(fee) + tip,
  }).action;

  // The sweep-wide tip alone would skip this refund.
  assert.equal(decide('1.18', '0.5', raw('1.5')), 'skip');
  assert.equal(pick('1.18', '0.5'), raw('0.07'));
  assert.equal(decide('1.18', '0.5', pick('1.18', '0.5')), 'refund');
  // Large escrow keeps the adaptive tip; equality counts as a loss.
  assert.equal(pick('6', '0.5'), raw('1.5'));
  assert.equal(pick('2', '0.5'), raw('0.07'));
  // Unprofitable even at the base tip: still skipped.
  assert.equal(decide('0.5', '0.5', pick('0.5', '0.5')), 'skip');
  // --force bypasses anti-loss, so it keeps the tip meant to land.
  assert.equal(pick('1.18', '0.5', true), raw('1.5'));
});
