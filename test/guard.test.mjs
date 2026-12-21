import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  preflightDecision, extractTxHash, reconcileDecision, circuitBreakerDecision,
} from '../lib/guard.mjs';
import { saveFarmState, loadFarmState, farmResumeGate } from '../lib/state.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const F = 10n ** 18n;

test('preflight blocks channel open when any infra leg fails', () => {
  assert.equal(preflightDecision({ wssOk: true, readerOk: true, faucetReady: true }).ok, true);
  for (const bad of [
    { wssOk: false, readerOk: true, faucetReady: true },
    { wssOk: true, readerOk: false, faucetReady: true },
    { wssOk: true, readerOk: true, faucetReady: false },
    { wssOk: null, readerOk: true, faucetReady: true },
  ]) {
    const d = preflightDecision(bad);
    assert.equal(d.ok, false);
    assert.ok(d.failures.length >= 1);
  }
});

test('preflight skip flag bypasses but reports skipped failures', () => {
  const d = preflightDecision({ wssOk: false, readerOk: false, faucetReady: false, skip: true });
  assert.equal(d.ok, true);
  assert.equal(d.skipped, true);
  assert.equal(d.failures.length, 3);
});

test('extractTxHash finds hash in timeout error', () => {
  const h = '0xd2ca43ffd447087e8e161f2e3c7c9f2f53cb37a932a8f1934519927c5e33e61f';
  assert.equal(extractTxHash(`Transaction outcome unconfirmed (Timeout, ${h})`), h);
  assert.equal(extractTxHash('no hash here'), null);
});

test('reconcile: chain channel proves opened', () => {
  const d = reconcileDecision({
    txStatus: 'unknown', beforeIds: ['0xaa'], afterIds: null,
    chainChannel: { channelId: '0xbb', state: 'open' },
  });
  assert.equal(d.outcome, 'opened');
  assert.equal(d.channelId, '0xbb');
});

test('reconcile: new reader channel proves opened', () => {
  const d = reconcileDecision({ txStatus: 'unknown', beforeIds: ['0xaa'], afterIds: ['0xaa', '0xcc'] });
  assert.equal(d.outcome, 'opened');
  assert.equal(d.channelId, '0xcc');
});

test('reconcile: failed tx with no new channel proves not opened', () => {
  const d = reconcileDecision({ txStatus: 'failed', beforeIds: ['0xaa'], afterIds: ['0xaa'] });
  assert.equal(d.outcome, 'not_opened');
});

test('reconcile: in-block tx without channel evidence stays unknown', () => {
  const d = reconcileDecision({ txStatus: 'in_block', beforeIds: ['0xaa'], afterIds: ['0xaa'] });
  assert.equal(d.outcome, 'unknown');
});

test('reconcile: no evidence at all stays unknown (never guess)', () => {
  const d = reconcileDecision({ txStatus: 'not_found', beforeIds: null, afterIds: null });
  assert.equal(d.outcome, 'unknown');
});

test('circuit breaker trips on unreconciled open', () => {
  const d = circuitBreakerDecision({
    unreconciledOpen: true, startBalanceRaw: 5n * F, currentBalanceRaw: 5n * F,
    settledThisRun: 0, escrowRaw: F / 2n,
  });
  assert.equal(d.trip, true);
});

test('circuit breaker trips on balance loss beyond threshold without settle', () => {
  const d = circuitBreakerDecision({
    unreconciledOpen: false, startBalanceRaw: 5n * F,
    currentBalanceRaw: 5n * F - 3n * F, settledThisRun: 0, escrowRaw: 55n * F / 100n,
  });
  assert.equal(d.trip, true);
});

test('circuit breaker does not trip on normal escrow-sized dip or after settle', () => {
  assert.equal(circuitBreakerDecision({
    unreconciledOpen: false, startBalanceRaw: 5n * F,
    currentBalanceRaw: 5n * F - 55n * F / 100n, settledThisRun: 0, escrowRaw: 55n * F / 100n,
  }).trip, false);
  assert.equal(circuitBreakerDecision({
    unreconciledOpen: false, startBalanceRaw: 5n * F,
    currentBalanceRaw: 2n * F, settledThisRun: 1, escrowRaw: 55n * F / 100n,
  }).trip, false);
});

test('circuit breaker honors explicit maxLoss', () => {
  const d = circuitBreakerDecision({
    unreconciledOpen: false, startBalanceRaw: 5n * F,
    currentBalanceRaw: 5n * F - F, settledThisRun: 0,
    escrowRaw: 55n * F / 100n, maxLossRaw: F / 2n,
  });
  assert.equal(d.trip, true);
});

test('farm state persists pendingOpen + stopReason; resume must reconcile first', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flop-state-'));
  const p = path.join(dir, 'farm-state.json');
  saveFarmState(p, {
    address: '5abc', params: { channels: 20, escrow: 0.55, turns: 25, maxTokens: 16, maxFee: 105, claimEvery: 1, claimTries: 120 },
    channelsDone: 0, claimsDone: 0, status: 'stopped',
    pendingOpen: { txHash: '0x' + 'ab'.repeat(32), miner: '5miner', at: '2026-12-21T00:00:00Z' },
    stopReason: 'unreconciled open',
  });
  const s = loadFarmState(p);
  assert.equal(s.pendingOpen.txHash, '0x' + 'ab'.repeat(32));
  assert.equal(s.stopReason, 'unreconciled open');
  assert.equal(farmResumeGate(s).action, 'reconcile_first');
  assert.equal(farmResumeGate({ status: 'running' }).action, 'run');
  assert.equal(farmResumeGate(null).action, 'run');
});
