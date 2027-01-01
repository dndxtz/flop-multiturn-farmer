import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  corroborateEnclaveKey, directOpenConstants, directOpenPlan, directProofExpectation, directRowGate, findRoom, nextBlockCapacity, outbidTip,
} from '../lib/direct-open.mjs';
import { missingSpendOptions, parseSpendArgs, resolveSpendOpenMode } from '../lib/common.mjs';

const FLOP = 10n ** 18n;
const constants = { tariff: 41335978835n, maxBlocks: 14400n, maxSettlementTurns: 1024 };
const base = {
  capacity: { fits: true, rate: 20805n }, constants, escrowRaw: 10n * FLOP,
  maxDuration: 12000, minDuration: 10000, turns: 200, closeMarginBlocks: 800,
  minVoucherEstimate: 0.9, model: 'qwen/qwen3-14b', promptTokens: 31000,
};

test('direct plan: escrow, request, and runtime each bound the window', () => {
  // Live 2026-12-31: 10.28 FLOP opened 12,000 blocks at about this rate.
  const plan = directOpenPlan(base);
  assert.equal(plan.ok, true, plan.reason);
  assert.equal(plan.blocks, Number(10n * FLOP / (20805n * constants.tariff)));
  assert.ok(plan.blocks > 11_000 && plan.blocks < 12_000);
  assert.ok(plan.floorRaw <= base.escrowRaw);
  assert.ok(plan.floorRaw + 20805n * constants.tariff > base.escrowRaw);
  assert.ok(plan.voucherEstimate > 4 && plan.voucherEstimate < 5, plan.voucherEstimate);
  assert.equal(directOpenPlan({ ...base, escrowRaw: 20n * FLOP }).blocks, 12000);
  assert.equal(directOpenPlan({ ...base, escrowRaw: 20n * FLOP, maxDuration: 99999 }).blocks, 14400);
  // Turns bound the estimate too.
  assert.ok(directOpenPlan({ ...base, turns: 40 }).voucherEstimate < 1.5);
});

test('direct plan: refuses full miners, short windows, and weak vouchers', () => {
  for (const [over, reason] of [
    [{ capacity: { fits: false, reason: 'fully_reserved' } }, /fully_reserved/],
    [{ capacity: undefined }, /unavailable/],
    [{ capacity: { fits: true, rate: 0n } }, /floor/],
    [{ escrowRaw: 6n * FLOP }, /below minimum 10000/],
    [{ escrowRaw: 0n }, /no escrow/],
    [{ minVoucherEstimate: 5 }, /voucher estimate/],
    [{ model: 'mystery' }, /no Gn estimate/],
  ]) {
    const plan = directOpenPlan({ ...base, ...over });
    assert.equal(plan.ok, false);
    assert.match(plan.reason, reason);
  }
  assert.throws(() => directOpenConstants({ consts: { computeChannel: {} } }), /unavailable/);
});

test('direct row gate ignores slot counts but not readiness or min escrow', () => {
  const row = { miner: '5M', ready: true, waiting: 0, capacity_free_slots: 0,
    in_progress: null, minEscrowFlop: '6' };
  assert.equal(directRowGate(row, { escrow: 10 }), null);
  for (const over of [{ ready: false }, { gasPaused: true }, { waiting: 2 },
    { minEscrowFlop: '25' }, { minEscrowFlop: null }]) {
    assert.ok(directRowGate({ ...row, ...over }, { escrow: 10 }), JSON.stringify(over));
  }
  assert.ok(directRowGate(undefined, { escrow: 10 }));
  assert.ok(directRowGate(row, { escrow: 10, selfMiner: '5M' }));
});

test('enclave key must match channels held by other agents', async () => {
  const key = `0x${'ab'.repeat(32)}`;
  const chain = (keys) => ({ query: { computeChannel: { channels: async (id) => ({
    isSome: true, unwrap: () => ({ miner: '5M', enclaveKey: { toHex: () => keys[id] || key } }),
  }) } } });
  const row = (channelId, agent) => ({ channelId, agent, miner: '5M', status: 'open' });
  const run = (channels, keys = {}) => corroborateEnclaveKey({
    api: chain(keys), miner: '5M', enclaveKeyHex: key, channels, selfAddress: '5Us' });
  assert.equal(await run([row('1', 'a'), row('2', 'b')]), 2);
  await assert.rejects(run([row('1', 'a'), row('2', 'a')]), /corroborated by 1/);
  await assert.rejects(run([row('1', 'a'), row('2', '5Us')]), /corroborated by 1/);
  await assert.rejects(run([]), /corroborated by 0/);
  await assert.rejects(run([row('1', 'a'), row('2', 'b'), row('3', 'c')],
    { 3: `0x${'cd'.repeat(32)}` }), /differs/);
});

test('proof expectation pins the registry identity', () => {
  const hex = (b) => b.repeat(32);
  const hexToU8a = (h) => Uint8Array.from(Buffer.from(h.slice(2), 'hex'));
  const u8aEq = (a, b) => Buffer.from(a).equals(Buffer.from(b));
  const identity = { precision: 1, modelHash: hexToU8a(`0x${hex('01')}`),
    decodePolicyHash: hexToU8a(`0x${hex('02')}`), measuredRoot: hexToU8a(`0x${hex('03')}`) };
  const proof = { enclave_key: hex('04'), model_identity: { precision: 1,
    model_hash: hex('01'), decode_policy_hash: hex('02'), measured_root: hex('03') } };
  const run = (p) => directProofExpectation({ proof: p, identity, hexToU8a, u8aEq });
  assert.equal(run(proof).enclaveKey[0], 4);
  assert.throws(() => run({ ...proof, enclave_key: '' }), /enclave key/);
  assert.throws(() => run({ ...proof,
    model_identity: { ...proof.model_identity, measured_root: hex('09') } }), /differs/);
  assert.throws(() => run(undefined), /model hash/);
});

test('direct mode is opt-in and needs a named miner', () => {
  const mode = (argv, env = {}) => resolveSpendOpenMode(parseSpendArgs(argv), env);
  assert.equal(mode([]), 'force');
  assert.equal(mode(['--open-mode', 'direct']), 'direct');
  assert.equal(mode([], { FLOP_OPEN_MODE: 'direct' }), 'direct');
  const missing = (argv) => missingSpendOptions(parseSpendArgs(['--open-mode', 'direct', ...argv]))
    .some((x) => x.includes('--miner'));
  assert.equal(missing([]), true);
  assert.equal(missing(['--miner', '5M']), false);
  assert.equal(missing(['--miner-candidates', '5M,5N']), false);
  assert.equal(missing(['--resume-only']), false);
  // Direct opens never fall back to a force-open or an offer.
  const spend = fs.readFileSync(new URL('../spend_multiturn.mjs', import.meta.url), 'utf8');
  assert.match(spend, /let forcePlan = signed \|\| direct \? null/);
  assert.match(spend, /openVia: direct \? 'direct'/);
});

test('findRoom reads all miners in one batch and survives a bad one', async () => {
  let multis = 0;
  const api = {
    rpc: { chain: {} },
    at: async (hash) => ({ hash, query: { computeChannel: { rate: {
      multi: async (keys) => { multis++; return keys.map((k) => ({ a: 20000n, b: 21000n, c: 0n })[k]); },
    } } } }),
  };
  const out = await findRoom({
    api, head: '0xhead', miners: ['a', 'b', 'c', 'd'],
    readCapacity: async (pinned, miner) => {
      assert.equal(await pinned.rpc.chain.getFinalizedHead(), '0xhead');
      const rate = await (await pinned.at('0xhead')).query.computeChannel.rate(miner);
      if (miner === 'd') throw new Error('rpc');
      return { fits: rate > 0n, reason: 'fully_reserved', rate };
    },
    planFor: (_miner, capacity) => directOpenPlan({ ...base, capacity }),
  });
  assert.equal(multis, 1);
  assert.deepEqual(out.room.map((x) => x.miner), ['b', 'a']);
  assert.match(out.rejected.find((x) => x.miner === 'd').plan.reason, /read failed/);
});

test('room is judged at the next block, where the open can land', () => {
  const live = (state) => ({ fits: state.reservations.every((r) => r.lapsesAt <= state.block) });
  const state = { block: 100n, reservations: [{ lapsesAt: 101n }] };
  assert.equal(live(state).fits, false);
  assert.equal(nextBlockCapacity(state, live).fits, true);
  assert.equal(nextBlockCapacity({ ...state, block: 99n }, live).fits, false);
  assert.equal(nextBlockCapacity(undefined, live), undefined);
});

test('direct tip outbids the usual top bid within the cap', () => {
  const rivals = [0.2, 0.3, 0.8, 1.5, 1.5, 1.5, 1.5, 1.5, 1.5, 9];
  assert.equal(outbidTip({ rivals, baseTip: 0.3, maxTip: 2.5 }), 1.6);
  assert.equal(outbidTip({ rivals, baseTip: 0.3, maxTip: 1 }), 1);
  assert.equal(outbidTip({ rivals, baseTip: 2, maxTip: 2.5 }), 2);
  assert.equal(outbidTip({ rivals: [1.5, 1.5], baseTip: 0.3, maxTip: 2.5 }), 0.3);
  assert.equal(outbidTip({ rivals, baseTip: 0.3, maxTip: 0 }), 0.3);
});
