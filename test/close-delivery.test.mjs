import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closePollDecision, closeReadinessDecision, closeRetryBackoffMs, closeWatchdogMs, createCloseDelivery } from '../lib/close-delivery.mjs';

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


test('close poll decision stops at critical remaining, not wall clock (H5)', () => {
  const expiryBlock = 10000n;
  assert.deepEqual(
    closePollDecision({ block: 9000, expiryBlock, channelState: 'Open', stopAtRemainingBlocks: 600n }),
    { action: 'continue', remainingBlocks: 1000n });
  assert.deepEqual(
    closePollDecision({ block: 9400, expiryBlock, channelState: 'Open', stopAtRemainingBlocks: 600n }),
    { action: 'critical', remainingBlocks: 600n });
  // Crossing straight past the no-resubmit zone is still critical,
  // so the caller rechecks remaining lifetime before resubmitting.
  assert.equal(closePollDecision({
    block: 9950, expiryBlock, channelState: 'Open', stopAtRemainingBlocks: 600n,
  }).action, 'critical');
  assert.equal(closePollDecision({
    block: 10091, expiryBlock, channelState: 'Open', stopAtRemainingBlocks: 600n,
  }).action, 'expired');
  assert.equal(closePollDecision({
    block: 9400, expiryBlock, channelState: 'Closed', stopAtRemainingBlocks: 600n,
  }).action, 'closed');
  assert.equal(closePollDecision({
    block: null, expiryBlock, channelState: 'Open', stopAtRemainingBlocks: 600n,
  }).action, 'continue');
});

test('close delivery stops terminal past expiry after watchdog cap (H6)', async () => {
  let now = 0;
  let expired = false;
  const sleep = async (ms) => { now += ms; await tick(); };
  const submit = createCloseDelivery({
    closeFn: () => new Promise(() => {}), // hung SDK leg
    pollClosed: async () => false, // expired channel stays Open
    isExpired: async () => expired,
    pollMs: 1000, watchdogMs: 1000, maxWatchdogEscalations: 1,
    sleep, now: () => now,
  });
  await assert.rejects(submit(), (err) => err.code === 'CLOSE_DELIVERY_TIMEOUT');
  expired = true;
  await assert.rejects(submit(), (err) => err.code === 'CLOSE_EXPIRED');
});

test('close delivery maximum wait is a terminal bound (H6)', async () => {
  let now = 0;
  const sleep = async (ms) => { now += ms; await tick(); };
  const submit = createCloseDelivery({
    closeFn: () => new Promise(() => {}),
    pollClosed: async () => false,
    maxWaitMs: 5000,
    pollMs: 1000, watchdogMs: 1000, maxWatchdogEscalations: 1,
    sleep, now: () => now,
  });
  await assert.rejects(submit(), (err) => err.code === 'CLOSE_DELIVERY_TIMEOUT');
  await assert.rejects(submit(), (err) => err.code === 'CLOSE_EXPIRED');
});

test('close watchdog: long-haul sessions get 300s, short keep 180s', () => {
  assert.equal(closeWatchdogMs(0), 180_000);
  assert.equal(closeWatchdogMs(20), 180_000);
  assert.equal(closeWatchdogMs(39), 180_000);
  assert.equal(closeWatchdogMs(40), 300_000);
  assert.equal(closeWatchdogMs(85), 300_000);
  assert.equal(closeWatchdogMs(120), 300_000);
  assert.equal(closeWatchdogMs(undefined), 180_000);
  assert.equal(closeWatchdogMs('nope'), 180_000);
});

test('close retry backoff graduates while lifetime is plentiful', () => {
  const seq = [1, 2, 3, 4, 5, 6, 7, 8].map((closeAttempt) =>
    closeRetryBackoffMs({ closeAttempt, remainingBlocks: 2000n }));
  assert.deepEqual(seq,
    [30_000, 60_000, 120_000, 240_000, 300_000, 300_000, 300_000, 300_000]);
});

test('close retry backoff stays flat near expiry or unknown lifetime', () => {
  for (const remainingBlocks of [300n, 299n, 121n, 0n, null, undefined]) {
    assert.equal(
      closeRetryBackoffMs({ closeAttempt: 6, remainingBlocks }), 30_000);
  }
  assert.equal(closeRetryBackoffMs({
    closeAttempt: 6, remainingBlocks: 2000n,
    escalationAction: 'poll-to-critical',
  }), 30_000);
});

test('close retry backoff never sleeps past the 120-block boundary', () => {
  // Just above the plentiful threshold the full sequence still
  // fits before the boundary at the conservative block estimate.
  assert.equal(
    closeRetryBackoffMs({ closeAttempt: 8, remainingBlocks: 301n }),
    300_000);
  for (const remainingBlocks of [301n, 500n, 1000n, 5000n]) {
    const delay = closeRetryBackoffMs({ closeAttempt: 8, remainingBlocks });
    assert.ok(delay <= Number(remainingBlocks - 120n) * 2500);
  }
});
