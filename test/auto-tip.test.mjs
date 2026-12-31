import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractSignedExtrinsicTipFlop,
  computeAdaptiveTip,
  resolveAdaptiveTip,
  withBlockShares,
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

test('computeAdaptiveTip static/disabled, quiet mempool, whole-pool ranking, and strict clamp', () => {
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

  // Ranks against the whole signed pool, not only calls like ours:
  // 300 x 0.004 = 1.2 blocks at 0.6, plus cheap calls of our own type.
  const full = computeAdaptiveTip({
    pending: [
      ...Array.from({ length: 300 }, () => ({ tipFlop: 0.6, section: 'computeChannel', method: 'forceOpen', blockShare: 0.004 })),
      ...Array.from({ length: 15 }, () => ({ tipFlop: 0.05, section: 'computeChannel', method: 'openChannel', blockShare: 0.004 })),
      { isSigned: false, tipFlop: 9.9 }, // ignored
    ],
    baseTipFlop: 0.065, maxTipFlop: 1.2,
    targetCall: { section: 'computeChannel', method: 'openChannel' },
  });
  assert.equal(full.pendingTotal, 315);
  assert.equal(full.poolBlocks, 1.26);
  assert.equal(full.refTipFlop, 0.6);
  assert.equal(full.tipFlop, 0.64); // 0.6 * 1.05 + 0.01
  assert.equal(full.mode, 'adaptive');

  // Strict ceiling clamp
  const highPending = Array.from({ length: 300 }, () => ({ tipFlop: 1.5 }));
  const capped = computeAdaptiveTip({ pending: highPending, baseTipFlop: 0.065, maxTipFlop: 1.2 });
  assert.equal(capped.tipFlop, 1.2);
  assert.equal(capped.mode, 'capped');

  // Strict floor clamp
  const lowPending = Array.from({ length: 300 }, () => ({ tipFlop: 0.01 }));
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
          return Array.from({ length: 300 }, () => ({ tipFlop: 0.4, section: 'computeChannel', method: 'forceOpen', blockShare: 0.004 }));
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
  // No weights measurable: the pool counts as 0.004, forceOpen as 0.0030.
  assert.equal(adaptRes.tipFlop, 0.325); // 0.4 * 0.75 * 1.05 + 0.01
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
          return Array.from({ length: 300 }, () => ({ tipFlop: 0.5, section: 'computeChannel', method: 'forceOpen' }));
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
  assert.equal(foErrRes.tipFlop, 0.535); // no targetCall: same share as the pool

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

test('computeAdaptiveTip ranks by tip per block share and ignores big tips on heavy calls', () => {
  const open = { section: 'computeChannel', method: 'openChannel' };
  const call = (n, tipFlop, blockShare, c = { section: 'utility', method: 'batchAll' }) =>
    Array.from({ length: n }, () => ({ ...c, tipFlop, blockShare }));
  const opts = { baseTipFlop: 0.065, maxTipFlop: 2.5, targetCall: open };
  // 20 heavy batches at 2 FLOP fill 0.2 blocks; opens at 0.3 fill the rest.
  const mixed = computeAdaptiveTip({
    ...opts, pending: [...call(20, 2, 0.01), ...call(300, 0.3, 0.004, open)],
  });
  assert.equal(mixed.refTipFlop, 0.3);
  assert.equal(mixed.tipFlop, 0.325);
  // Same tips on heavier calls mean a lower tip for our lighter one.
  const heavy = computeAdaptiveTip({ ...opts, pending: [...call(200, 1, 0.01), ...call(1, 0.1, 0.004, open)] });
  assert.equal(heavy.refTipFlop, 0.4);
  // Under one block of pool: the base tip lands, whatever others pay.
  const fits = computeAdaptiveTip({ ...opts, pending: call(100, 2, 0.004) });
  assert.deepEqual([fits.tipFlop, fits.reason, fits.poolBlocks], [0.065, 'pool-fits', 0.4]);
  // A deeper pool at the same tips never lowers the tip.
  const deep = computeAdaptiveTip({ ...opts, pending: [...call(400, 0.9, 0.004, open), ...call(300, 0.3, 0.004, open)] });
  assert.equal(deep.refTipFlop, 0.9);
});

test('withBlockShares measures each call type once and survives failures', async () => {
  const num = (v) => ({ toString: () => String(v) });
  const queried = [];
  const api = {
    consts: { system: {
      blockWeights: { perClass: { normal: { maxTotal: { unwrap: () => ({ refTime: num(1000) }) } } } },
      blockLength: { max: { normal: num(100_000) } },
    } },
    call: { transactionPaymentApi: { queryInfo: async (bytes) => {
      queried.push(bytes[0]);
      if (bytes[0] === 3) throw new Error('trap');
      return { weight: { refTime: num(bytes[0] * 5) } };
    } } },
  };
  const ext = (id, section, method, length = 100) => ({
    isSigned: true, tip: 10n ** 17n, method: { section, method }, encodedLength: length,
    toU8a: () => new Uint8Array(length).fill(id),
  });
  const pending = [
    ext(1, 'computeChannel', 'openChannel'), ext(1, 'computeChannel', 'openChannel'),
    ext(2, 'utility', 'batchAll', 100), ext(4, 'utility', 'batchAll', 5000),
    ext(3, 'balances', 'transferAllowDeath'), { isSigned: false },
    ext(9, 'computeChannel', 'settle', 40_000), // too large to ask the RPC about
  ];
  const got = await withBlockShares(api, pending);
  assert.deepEqual(got.map((x) => x.blockShare), [0.005, 0.005, 0.01, 0.05, undefined, 0.4]);
  assert.deepEqual(queried.sort(), [1, 2, 3, 4]);
  // A stuck weight RPC keeps the defaults instead of blocking the open.
  api.call.transactionPaymentApi.queryInfo = () => new Promise(() => {});
  const slow = await withBlockShares(api, pending, { timeoutMs: 20 });
  assert.deepEqual(slow.map((x) => x.blockShare), [undefined, undefined, undefined, undefined, undefined, 0.4]);
});
