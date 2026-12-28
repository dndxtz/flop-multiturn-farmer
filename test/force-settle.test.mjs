import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  attemptForceSettle, channelStateName, finalizeDecision, forceSettleDecision,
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
