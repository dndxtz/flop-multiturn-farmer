import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeReadinessDecision, createCloseDelivery } from '../lib/close-delivery.mjs';

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('single-flight: concurrent submits share one underlying close', async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const submit = createCloseDelivery({
    closeFn: async () => { calls++; await gate; return { txHash: '0xabc' }; },
    pollMs: 5,
  });
  const a = submit();
  const b = submit();
  await tick();
  assert.equal(calls, 1);
  release();
  assert.deepEqual(await a, { txHash: '0xabc' });
  assert.deepEqual(await b, { txHash: '0xabc' });
  assert.equal(calls, 1);
});

test('single-flight: chain closes while SDK leg hangs, no resubmit', async () => {
  let calls = 0;
  let polls = 0;
  const submit = createCloseDelivery({
    closeFn: () => { calls++; return new Promise(() => {}); },
    pollClosed: async () => { polls++; return polls >= 2; },
    pollMs: 5,
  });
  const res = await submit();
  assert.deepEqual(res, { txHash: '(settled-by-miner)' });
  assert.equal(calls, 1);
});

test('single-flight: rejection propagates once, next submit is fresh', async () => {
  let calls = 0;
  const submit = createCloseDelivery({
    closeFn: async () => {
      calls++;
      if (calls === 1) throw new Error('RECONCILIATION_UNKNOWN');
      return { txHash: '0xdef' };
    },
    pollMs: 5,
  });
  await assert.rejects(submit(), /RECONCILIATION_UNKNOWN/);
  assert.deepEqual(await submit(), { txHash: '0xdef' });
  assert.equal(calls, 2);
});

test('single-flight: empty result is no-submitter refusal', async () => {
  const submit = createCloseDelivery({ closeFn: async () => null, pollMs: 5 });
  await assert.rejects(submit(), /no cooperative submitter/);
});

test('readiness: challenge advertised submits even when queue saturated', () => {
  const d = closeReadinessDecision({ challengeOk: true, remainingBlocks: 1000n });
  assert.equal(d.action, 'submit');
});

test('readiness: missing challenge backs off while lifetime plentiful', () => {
  const d = closeReadinessDecision({
    challengeOk: false, remainingBlocks: 1000n, backoffAttempt: 0,
  });
  assert.equal(d.action, 'backoff');
  assert.equal(d.delayMs, 60_000);
});

test('readiness: near expiry or backoff budget exhausted submits anyway', () => {
  assert.equal(closeReadinessDecision({
    challengeOk: false, remainingBlocks: 300n, backoffAttempt: 0,
  }).action, 'submit');
  assert.equal(closeReadinessDecision({
    challengeOk: false, remainingBlocks: 1000n, backoffAttempt: 5,
  }).action, 'submit');
  assert.equal(closeReadinessDecision({
    challengeOk: false, remainingBlocks: null, backoffAttempt: 0,
  }).action, 'backoff');
});


test('watchdog: hung SDK leg polls chain, throws coded timeout, cap stops spam', async () => {
  let now = 0;
  let calls = 0;
  let closed = false;
  const submit = createCloseDelivery({
    closeFn: () => { calls++; return new Promise(() => {}); },
    pollClosed: async () => closed,
    pollMs: 30,
    watchdogMs: 180,
    maxWatchdogEscalations: 2,
    sleep: async (ms) => { now += ms; await tick(); },
    now: () => now,
  });
  await assert.rejects(submit(), (e) =>
    e.code === 'CLOSE_DELIVERY_TIMEOUT' && e.watchdogEscalations === 1);
  assert.equal(submit.watchdogEscalations, 1);
  await assert.rejects(submit(), (e) =>
    e.code === 'CLOSE_DELIVERY_TIMEOUT' && e.watchdogEscalations === 2);
  assert.equal(calls, 2);
  // Third delivery: cap exhausted, watchdog must not throw a
  // third resubmit signal. It polls chain until closed.
  const third = submit();
  await tick();
  closed = true;
  assert.deepEqual(await third, { txHash: '(settled-by-miner)' });
  assert.equal(calls, 3);
  assert.equal(submit.watchdogEscalations, 2);
});

test('watchdog: chain closed at watchdog poll wins over timeout', async () => {
  let now = 0;
  let polls = 0;
  const submit = createCloseDelivery({
    closeFn: () => new Promise(() => {}),
    pollClosed: async () => ++polls >= 2,
    pollMs: 100,
    watchdogMs: 180,
    sleep: async (ms) => { now += ms; await tick(); },
    now: () => now,
  });
  assert.deepEqual(await submit(), { txHash: '(settled-by-miner)' });
  assert.equal(submit.watchdogEscalations, 0);
});

test('watchdog: caller-noted in-progress escalation shares the cap', async () => {
  let now = 0;
  let closed = false;
  const submit = createCloseDelivery({
    closeFn: () => new Promise(() => {}),
    pollClosed: async () => closed,
    pollMs: 30,
    watchdogMs: 180,
    maxWatchdogEscalations: 2,
    sleep: async (ms) => { now += ms; await tick(); },
    now: () => now,
  });
  assert.equal(submit.noteEscalation(), 1);
  assert.equal(submit.noteEscalation(), 2);
  assert.equal(submit.noteEscalation(), 2);
  const pending = submit();
  await tick();
  closed = true;
  assert.deepEqual(await pending, { txHash: '(settled-by-miner)' });
});
