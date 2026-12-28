import { test } from 'node:test';
import assert from 'node:assert/strict';
import { earlyForceSettleTrigger, forceSettleYieldDecision } from '../lib/force-settle.mjs';
import { createCloseDelivery } from '../lib/close-delivery.mjs';

test('early trigger fires only when enabled, escalation is poll-expiry, and far from expiry', () => {
  assert.equal(earlyForceSettleTrigger({ enabled: true, escalationAction: 'poll-expiry', remainingBlocks: 900n }), true);
  assert.equal(earlyForceSettleTrigger({ enabled: false, escalationAction: 'poll-expiry', remainingBlocks: 900n }), false);
  assert.equal(earlyForceSettleTrigger({ enabled: true, escalationAction: 'brief-poll-resubmit', remainingBlocks: 900n }), false);
  assert.equal(earlyForceSettleTrigger({ enabled: true, escalationAction: 'poll-to-critical', remainingBlocks: 900n }), false);
  assert.equal(earlyForceSettleTrigger({ enabled: true, escalationAction: 'poll-expiry', remainingBlocks: 120n }), false);
  assert.equal(earlyForceSettleTrigger({ enabled: true, escalationAction: 'poll-expiry', remainingBlocks: 50n }), false);
  assert.equal(earlyForceSettleTrigger({ enabled: true, escalationAction: 'poll-expiry', remainingBlocks: null }), false);
});

test('hung-delivery yield only when enabled and far from expiry', () => {
  assert.equal(forceSettleYieldDecision({ enabled: true, remainingBlocks: 500n }), true);
  assert.equal(forceSettleYieldDecision({ enabled: false, remainingBlocks: 500n }), false);
  assert.equal(forceSettleYieldDecision({ enabled: true, remainingBlocks: 100n }), false);
  assert.equal(forceSettleYieldDecision({ enabled: true, remainingBlocks: null }), false);
});

test('delivery yields CLOSE_ESCALATION_EXHAUSTED after watchdog cap when asked', async () => {
  const submit = createCloseDelivery({
    closeFn: () => new Promise(() => {}),
    pollClosed: async () => false,
    pollMs: 5,
    watchdogMs: 10,
    maxWatchdogEscalations: 0,
    shouldYieldWhenExhausted: async () => true,
  });
  await assert.rejects(submit(), (e) => e.code === 'CLOSE_ESCALATION_EXHAUSTED');
});

test('delivery keeps polling (no yield) when the hook is absent', async () => {
  let polls = 0;
  const submit = createCloseDelivery({
    closeFn: () => new Promise(() => {}),
    pollClosed: async () => { polls++; return polls >= 6; },
    pollMs: 5,
    watchdogMs: 10,
    maxWatchdogEscalations: 0,
  });
  assert.deepEqual(await submit(), { txHash: '(settled-by-miner)' });
});

test('delivery does not yield when the hook says no', async () => {
  let polls = 0;
  const submit = createCloseDelivery({
    closeFn: () => new Promise(() => {}),
    pollClosed: async () => { polls++; return polls >= 6; },
    pollMs: 5,
    watchdogMs: 10,
    maxWatchdogEscalations: 0,
    shouldYieldWhenExhausted: async () => false,
  });
  assert.deepEqual(await submit(), { txHash: '(settled-by-miner)' });
});
