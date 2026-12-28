import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  attemptForceSettle, channelStateName, submitForceSettle, finalizeDecision, forceSettleDecision,
  forceSettleFallbackEnabled, isToplocMissingError, settlingChallengeEnd,
} from '../lib/force-settle.mjs';

const OK = {
  enabled: true, stateName: 'open', evidencePresent: true, closeInFlight: false,
  hasClaim: true, escrowRaw: 5_000_000_000_000_000_000n, feeRaw: 200_000_000_000_000_000n,
};

test('flag is off by default and parses truthy values', () => {
  assert.equal(forceSettleFallbackEnabled({}), false);
  assert.equal(forceSettleFallbackEnabled({ FLOP_FORCE_SETTLE_FALLBACK: '0' }), false);
  assert.equal(forceSettleFallbackEnabled({ FLOP_FORCE_SETTLE_FALLBACK: '1' }), true);
  assert.equal(forceSettleFallbackEnabled({ FLOP_FORCE_SETTLE_FALLBACK: 'TRUE' }), true);
});

test('channelStateName / settlingChallengeEnd normalise polkadot JSON', () => {
  assert.equal(channelStateName({ state: { open: null } }), 'open');
  assert.equal(channelStateName({ state: { pendingAck: { ackDeadline: 1 } } }), 'pendingack');
  assert.equal(channelStateName({ state: 'Settling' }), 'settling');
  assert.equal(channelStateName({}), null);
  assert.equal(settlingChallengeEnd({ state: { settling: { challengeEnd: 123 } } }), 123n);
  assert.equal(settlingChallengeEnd({ state: { open: null } }), null);
});

test('forceSettleDecision submits only when every precondition holds', () => {
  assert.equal(forceSettleDecision(OK).action, 'force-settle');
});

test('forceSettleDecision skips when disabled, not Open, no claim, or racing close', () => {
  assert.match(forceSettleDecision({ ...OK, enabled: false }).reason, /off/);
  assert.match(forceSettleDecision({ ...OK, stateName: 'settling' }).reason, /not Open/);
  assert.match(forceSettleDecision({ ...OK, stateName: 'closed' }).reason, /not Open/);
  assert.match(forceSettleDecision({ ...OK, hasClaim: false }).reason, /claim/);
  assert.match(forceSettleDecision({ ...OK, closeInFlight: true }).reason, /in flight/);
});

test('forceSettleDecision fails closed on missing/unverified TOPLOC evidence', () => {
  const missing = forceSettleDecision({ ...OK, evidencePresent: false });
  assert.equal(missing.action, 'skip');
  assert.match(missing.reason, /RequiredToplocEvidenceMissing/);
  assert.match(forceSettleDecision({ ...OK, evidencePresent: null }).reason, /fail closed/);
});

test('forceSettleDecision keeps the anti-loss guard and fails closed without fee info', () => {
  assert.match(forceSettleDecision({ ...OK, feeRaw: 5_000_000_000_000_000_000n }).reason, /anti-loss/);
  assert.match(forceSettleDecision({ ...OK, feeRaw: 6_000_000_000_000_000_000n }).reason, /anti-loss/);
  assert.match(forceSettleDecision({ ...OK, paymentInfoOk: false }).reason, /fee unknown/);
});

test('finalizeDecision waits until challengeEnd then finalizes', () => {
  const base = { stateName: 'settling', challengeEnd: 1000n, escrowRaw: 5n * 10n ** 18n, feeRaw: 10n ** 17n };
  assert.equal(finalizeDecision({ ...base, block: 999n }).action, 'wait');
  assert.equal(finalizeDecision({ ...base, block: 1000n }).action, 'finalize');
  assert.equal(finalizeDecision({ ...base, block: 5000 }).action, 'finalize');
});

test('finalizeDecision skips non-Settling, unproven, fee>=escrow', () => {
  const base = { stateName: 'settling', block: 2000n, challengeEnd: 1000n, escrowRaw: 5n * 10n ** 18n, feeRaw: 10n ** 17n };
  assert.equal(finalizeDecision({ ...base, stateName: 'open' }).action, 'skip');
  assert.equal(finalizeDecision({ ...base, stateName: 'closed' }).action, 'skip');
  assert.equal(finalizeDecision({ ...base, challengeEnd: null }).failClosed, true);
  assert.equal(finalizeDecision({ ...base, paymentInfoOk: false }).failClosed, true);
  assert.match(finalizeDecision({ ...base, feeRaw: 5n * 10n ** 18n }).reason, /anti-loss/);
  assert.equal(finalizeDecision({ ...base, feeRaw: 5n * 10n ** 18n, force: true }).action, 'finalize');
});

test('isToplocMissingError matches the chain error', () => {
  assert.equal(isToplocMissingError(new Error('computeChannel.RequiredToplocEvidenceMissing')), true);
  assert.equal(isToplocMissingError(new Error('other')), false);
});

function fakeApi({ state = { open: null }, evidence = { turnsCommitted: 3, commitmentRef: '0x01' }, fee = '1000000000000000' } = {}) {
  return {
    query: { computeChannel: {
      channels: async () => ({ toJSON: () => ({ escrow: '5000000000000000000', state }) }),
      channelToplocEvidence: async () => ({ toJSON: () => evidence }),
    } },
    tx: { computeChannel: { finalize: () => ({ paymentInfo: async () => ({ partialFee: { toString: () => fee } }) }) } },
  };
}

test('attemptForceSettle never submits when the flag is off', async () => {
  let calls = 0;
  const res = await attemptForceSettle({
    api: fakeApi(), chain: { forceSettle: async () => { calls++; } }, channelId: '0x01',
    claim: {}, address: '5A', env: {}, log: () => {},
  });
  assert.equal(res.posted, false);
  assert.equal(calls, 0);
});

test('attemptForceSettle submits exactly once when allowed', async () => {
  let calls = 0;
  const res = await attemptForceSettle({
    api: fakeApi(), chain: { forceSettle: async () => { calls++; return { txHash: '0xaa', challengeEnd: 99n }; } },
    channelId: '0x01', claim: { a: 1 }, address: '5A',
    env: { FLOP_FORCE_SETTLE_FALLBACK: '1' }, log: () => {},
  });
  assert.equal(res.posted, true);
  assert.equal(res.challengeEnd, 99n);
  assert.equal(calls, 1);
});

test('attemptForceSettle skips on missing evidence, non-Open state and in-flight close', async () => {
  const env = { FLOP_FORCE_SETTLE_FALLBACK: '1' };
  let calls = 0;
  const chain = { forceSettle: async () => { calls++; return { txHash: '0x', challengeEnd: 1n }; } };
  const run = (api, extra = {}) => attemptForceSettle({ api, chain, channelId: '0x01', claim: {}, address: '5A', env, log: () => {}, ...extra });
  assert.match((await run(fakeApi({ evidence: null }))).reason, /TOPLOC/);
  assert.match((await run(fakeApi({ state: { settling: { challengeEnd: 5 } } }))).reason, /not Open/);
  assert.match((await run(fakeApi(), { closeInFlight: true })).reason, /in flight/);
  assert.equal(calls, 0);
});

test('attemptForceSettle reports a TOPLOC rejection from chain without throwing', async () => {
  const res = await attemptForceSettle({
    api: fakeApi(), chain: { forceSettle: async () => { throw new Error('computeChannel.RequiredToplocEvidenceMissing'); } },
    channelId: '0x01', claim: {}, address: '5A', env: { FLOP_FORCE_SETTLE_FALLBACK: '1' }, log: () => {},
  });
  assert.equal(res.posted, false);
  assert.match(res.reason, /RequiredToplocEvidenceMissing/);
});

import { forceSettleArgs, forceSettleTipRaw, hungLegExhaustedDecision } from '../lib/force-settle.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('hungLegExhaustedDecision only when cap used up and leg pending', () => {
  assert.equal(hungLegExhaustedDecision({ legsPending: 1, escalationsUsed: 2, maxEscalations: 2 }), true);
  assert.equal(hungLegExhaustedDecision({ legsPending: 1, escalationsUsed: 1, maxEscalations: 2 }), false);
  assert.equal(hungLegExhaustedDecision({ legsPending: 0, escalationsUsed: 2, maxEscalations: 2 }), false);
  assert.equal(hungLegExhaustedDecision({ legsPending: 1, escalationsUsed: 0, maxEscalations: 0 }), false);
});

test('forceSettleTipRaw rejects negative and invalid tips', () => {
  assert.equal(forceSettleTipRaw({}), 70_000_000_000_000_000n);
  assert.equal(forceSettleTipRaw({ FLOP_RECOVER_TIP_FLOP: '0' }), 0n);
  assert.throws(() => forceSettleTipRaw({ FLOP_RECOVER_TIP_FLOP: '-0.1' }), /non-negative/);
  assert.throws(() => forceSettleTipRaw({ FLOP_RECOVER_TIP_FLOP: 'abc' }), /non-negative/);
});

test('forceSettleArgs mirrors SDK settlementArgs and tolerates checkpoint claim', () => {
  const args = forceSettleArgs({
    channelId: '0xc', finalRoot: '0xr', aggregateGn: 5n,
    claimedMeasuredRoot: '0xm', agentReceiptSig: '0xs', transcriptRef: null,
  });
  assert.deepEqual(args, ['0xc', '0xr', 5n, '0xm', '0xs', null, []]);
  const withTurn = forceSettleArgs({
    channelId: '0xc', finalRoot: '0xr', aggregateGn: 5n,
    claimedMeasuredRoot: '0xm', agentReceiptSig: '0xs',
    transcriptRef: { commitment: '0xk', providerId: 1, retention: 'x' },
    verifiedTurns: [{ leafVersion: 3, turnIndex: 0, hIn: 'a', hOut: 'b', gN: 1n,
      hIds: [], toplocCommitmentHash: 't', minerRecvMs: 1, minerDoneMs: 2,
      latencyMs: 1, enclaveSig: 'e', merklePath: [] }],
  });
  assert.equal(withTurn[5].provider_id, 1);
  assert.equal(withTurn[6][0].g_n, 1n);
  assert.equal(withTurn[6][0].decode_policy_hash.length, 32);
});

test('attemptForceSettle submits under nonce lock and skips negative tip fee', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flop-fs-'));
  const lockPath = path.join(dir, 'nonce.lock');
  let calls = 0;
  const res = await attemptForceSettle({
    api: fakeApi(), chain: { forceSettle: async () => { calls++; return { txHash: '0xaa', challengeEnd: 1n }; } },
    channelId: '0x01', claim: {}, address: '5A',
    env: { FLOP_FORCE_SETTLE_FALLBACK: '1', FLOP_NONCE_LOCK_PATH: lockPath }, log: () => {},
  });
  assert.equal(res.posted, true);
  assert.equal(calls, 1);
  assert.equal(fs.existsSync(lockPath), false);
  const bad = await attemptForceSettle({
    api: fakeApi(), chain: { forceSettle: async () => { calls++; } },
    channelId: '0x01', claim: {}, address: '5A',
    env: { FLOP_FORCE_SETTLE_FALLBACK: '1', FLOP_RECOVER_TIP_FLOP: '-1', FLOP_NONCE_LOCK_PATH: lockPath },
    log: () => {},
  });
  assert.equal(bad.posted, false);
  assert.equal(calls, 1);
});

// HttpProvider regression: signAndSend with a subscription callback
// throws on HttpProvider, so the pair path must sign offline,
// submitExtrinsic the hex, and poll channel state to Settling.
test('submitForceSettle with pair signs offline and polls to Settling', async () => {
  const calls = [];
  let polls = 0;
  const claim = { channelId: '0x01', finalRoot: 'r', aggregateGn: 1n,
    claimedMeasuredRoot: 'm', agentReceiptSig: 's', transcriptRef: null };
  const api = {
    tx: { computeChannel: { forceSettle: (...args) => {
      calls.push(['forceSettle', args.length]);
      return {
        signAsync: async (pair, opts) => { calls.push(['signAsync', pair.address, opts]); },
        signAndSend: () => { throw new Error('Subscriptions are not supported with the HttpProvider'); },
        toHex: () => '0xdeadbeef',
      };
    } } },
    rpc: {
      system: { accountNextIndex: async (addr) => { calls.push(['nonce', addr]); return 7; } },
      author: { submitExtrinsic: async (hex) => {
        calls.push(['submitExtrinsic', hex]);
        return { toHex: () => '0xtxhash' };
      } },
    },
    query: { computeChannel: { channels: async (id) => {
      calls.push(['channels', id]);
      polls++;
      return { toJSON: () => (polls < 2
        ? { state: { open: null } }
        : { state: { settling: { challengeEnd: 4242 } } }) };
    } } },
  };
  const res = await submitForceSettle({
    api, chain: null, claim, pair: { address: '5Pair' }, channelId: '0x01',
    env: {}, pollMs: 1, timeoutMs: 5_000,
  });
  assert.equal(res.txHash, '0xtxhash');
  assert.equal(res.challengeEnd, 4242n);
  const sign = calls.find((c) => c[0] === 'signAsync');
  assert.equal(sign[1], '5Pair');
  assert.equal(sign[2].nonce, 7);
  assert.equal(sign[2].era, 128);
  assert.ok(sign[2].tip > 0n);
  assert.deepEqual(calls.find((c) => c[0] === 'submitExtrinsic'), ['submitExtrinsic', '0xdeadbeef']);
  assert.equal(polls, 2);
});

// Transient poll failure after submitExtrinsic: one HTTPS 502 must
// not abort; polling retries until Settling (nonce lock stays held).
test('submitForceSettle retries poll after transient query error', async () => {
  let polls = 0;
  const claim = { channelId: '0x02', finalRoot: 'r', aggregateGn: 1n,
    claimedMeasuredRoot: 'm', agentReceiptSig: 's', transcriptRef: null };
  const api = {
    tx: { computeChannel: { forceSettle: () => ({
      signAsync: async () => {},
      toHex: () => '0xdeadbeef',
    }) } },
    rpc: {
      system: { accountNextIndex: async () => 7 },
      author: { submitExtrinsic: async () => ({ toHex: () => '0xtxhash' }) },
    },
    query: { computeChannel: { channels: async (id) => {
      assert.equal(id, '0x02');
      polls++;
      if (polls === 1) throw new Error('HTTPS 502 Bad Gateway');
      return { toJSON: () => ({ state: { settling: { challengeEnd: 4243 } } }) };
    } } },
  };
  const res = await submitForceSettle({
    api, chain: null, claim, pair: { address: '5Pair' },
    env: {}, pollMs: 1, timeoutMs: 5_000,
  });
  assert.equal(res.txHash, '0xtxhash');
  assert.equal(res.challengeEnd, 4243n);
  assert.equal(polls, 2);
});
