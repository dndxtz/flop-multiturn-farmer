import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  preflightDecision, extractTxHash, reconcileDecision, circuitBreakerDecision,
  allowanceWaitTimeoutMs, stageRetryDecision, channelAffordable, DEFAULT_MAX_DURATION_SECONDS, spendBalanceGate, pendingChannelDecision, recentOpenChannelCount,
} from '../lib/guard.mjs';
import { getConfig, resolveSessionTimeoutMs } from '../lib/common.mjs';
import { extractChannelOpenEvent, parseReaderTxLookup, scanTxHttps, txScanRange } from '../lib/reconcile.mjs';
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

test('preflight accepts healthy HTTPS RPC when WSS is down', () => {
  const d = preflightDecision({ wssOk: false, httpsOk: true, readerOk: true, faucetReady: true });
  assert.equal(d.ok, true);
  assert.equal(d.rpcVia, 'https');
  assert.equal(preflightDecision({ wssOk: false, httpsOk: false, readerOk: true, faucetReady: true }).ok, false);
});

test('preflight resume of proven-open channel is not blocked by faucet or reader', () => {
  const d = preflightDecision({
    wssOk: false, httpsOk: true, readerOk: false, faucetReady: false, resume: true,
  });
  assert.equal(d.ok, true);
  assert.equal(d.warnings.length, 2);
  // But resume still fail-closed when no RPC leg is proven healthy.
  assert.equal(preflightDecision({
    wssOk: false, httpsOk: false, readerOk: true, faucetReady: true, resume: true,
  }).ok, false);
});

test('preflight faucet is warning when balance covers escrow + fee buffer', () => {
  const d = preflightDecision({
    wssOk: false, httpsOk: true, readerOk: true, faucetReady: false,
    balanceSufficient: true,
  });
  assert.equal(d.ok, true);
  assert.equal(d.warnings.length, 1);
  // Insufficient/unknown balance: faucet still blocks (claim lane needed).
  assert.equal(preflightDecision({
    wssOk: true, readerOk: true, faucetReady: false, balanceSufficient: false,
  }).ok, false);
  // Reader and RPC remain fail-closed even when balance is sufficient.
  assert.equal(preflightDecision({
    wssOk: true, readerOk: false, faucetReady: false, balanceSufficient: true,
  }).ok, false);
  assert.equal(preflightDecision({
    wssOk: false, httpsOk: false, readerOk: true, faucetReady: false, balanceSufficient: true,
  }).ok, false);
});

test('preflight reader down is warning when chain storage proves open channels', () => {
  const d = preflightDecision({
    wssOk: false, httpsOk: true, readerOk: false, chainOk: true,
    faucetReady: false, balanceSufficient: true,
  });
  assert.equal(d.ok, true);
  assert.ok(d.warnings.some((w) => /reader/i.test(w)));
  // Both reader and chain storage down: fail-closed, no escrow blind.
  assert.equal(preflightDecision({
    wssOk: false, httpsOk: true, readerOk: false, chainOk: false,
    faucetReady: true, balanceSufficient: true,
  }).ok, false);
  assert.equal(preflightDecision({
    wssOk: false, httpsOk: true, readerOk: false, chainOk: null,
    faucetReady: true, balanceSufficient: true,
  }).ok, false);
});

test('channelAffordable uses escrow + observed fee buffer', () => {
  const escrow = 55n * F / 100n;
  assert.equal(channelAffordable({ balanceRaw: 18645n * F / 10000n, escrowRaw: escrow }), true);
  assert.equal(channelAffordable({ balanceRaw: F, escrowRaw: escrow }), false);
  assert.equal(channelAffordable({ balanceRaw: null, escrowRaw: escrow }), false);
});

test('spend balance gate does not block journal resume (escrow already locked)', () => {
  const escrow = 55n * F / 100n;
  assert.equal(spendBalanceGate({ balanceRaw: 15n * F / 100n, escrowRaw: escrow, resume: true }).ok, true);
  assert.equal(spendBalanceGate({ balanceRaw: 15n * F / 100n, escrowRaw: escrow, resume: false }).ok, false);
  assert.equal(spendBalanceGate({ balanceRaw: 2n * F, escrowRaw: escrow, resume: false }).ok, true);
});

test('default channel duration leaves room for session-open stalls', () => {
  assert.equal(DEFAULT_MAX_DURATION_SECONDS, 3600);
});

test('default RPC profile has independent providers; env override wins', () => {
  assert.deepEqual(getConfig({}).rpcs, [
    'wss://testnet.flop.network',
    'wss://flop-testnet-rpc.publicnode.com',
    'wss://flop-testnet-rpc.rubynodes.io',
    'https://testnet.flop.network',
    'https://flop-testnet-rpc.publicnode.com',
    'https://flop-testnet-rpc.rubynodes.io',
  ]);
  assert.deepEqual(getConfig({ FLOP_RPC_URLS: 'https://only.example' }).rpcs, ['https://only.example']);
});

test('session timeout budget defaults longer and is configurable/clamped', () => {
  assert.equal(resolveSessionTimeoutMs({}), 300_000);
  assert.equal(resolveSessionTimeoutMs({ FLOP_SESSION_TIMEOUT_MS: '120000' }), 120_000);
  assert.equal(resolveSessionTimeoutMs({ FLOP_SESSION_TIMEOUT_MS: '120000' }, 450_000), 450_000);
  assert.equal(resolveSessionTimeoutMs({ FLOP_SESSION_TIMEOUT_MS: '1' }), 60_000);
  assert.equal(resolveSessionTimeoutMs({ FLOP_SESSION_TIMEOUT_MS: '99999999' }), 900_000);
  assert.equal(resolveSessionTimeoutMs({ FLOP_SESSION_TIMEOUT_MS: 'junk' }), 300_000);
});

test('stage retry only for transient timeout/network within budget', () => {
  const timeout = new Error('The operation was aborted due to timeout');
  assert.equal(stageRetryDecision({ error: timeout, elapsedMs: 61_000, budgetMs: 300_000 }).retry, true);
  assert.equal(stageRetryDecision({ error: timeout, elapsedMs: 300_000, budgetMs: 300_000 }).retry, false);
  assert.equal(stageRetryDecision({ error: new Error('invalid signature'), elapsedMs: 1_000, budgetMs: 300_000 }).retry, false);
  assert.equal(stageRetryDecision({ error: new Error('fetch failed ECONNRESET'), elapsedMs: 1_000, budgetMs: 300_000 }).retry, true);
  const warmup = stageRetryDecision({
    error: new Error('503 miner takes no new session now: its worker started 149 s ago (warm-up 600 s)'),
    elapsedMs: 300_000, budgetMs: 300_000,
  });
  assert.equal(warmup.retry, true);
  assert.equal(warmup.delayMs, 453_000);
  assert.equal(stageRetryDecision({
    error: new Error('worker started 0 s ago (warm-up 1200 s)'),
    elapsedMs: 0, budgetMs: 300_000,
  }).retry, false);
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

test('reconcile: finalized failed tx with no new channel proves not opened', () => {
  const d = reconcileDecision({ txStatus: 'failed', txBlock: 10, finalizedBlock: 10, beforeIds: ['0xaa'], afterIds: ['0xaa'] });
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

import {
  ALLOWANCE_SAFE_BLOCKS, allowanceBudgetBlocks, allowanceCapTargetGn,
  allowanceDecision, closeDeliveryBudget, closeEscalationDecision, closeFailureDecision, closeScanFromBlock, CLOSE_MARGIN_BLOCKS,
  effectiveTurnTarget, estimateCurrentBlock, formatChannelWindow,
  preTurnCapDecision, shouldBanMinerForCloseFailure,
} from '../lib/guard.mjs';

test('close failure bans miner only on explicit miner refusal evidence', () => {
  assert.equal(shouldBanMinerForCloseFailure('miner has no cooperative submitter'), true);
  assert.equal(closeFailureDecision('miner has no cooperative submitter').category, 'miner-refusal');
  // Ambiguous timeout/RPC/SDK reconciliation evidence must not ban:
  // batch slot2 2026-12-24, SDK 0.19 returned RECONCILIATION_UNKNOWN
  // before real expiry after RPC header errors + miner 409 in-progress.
  assert.equal(shouldBanMinerForCloseFailure('cooperative close timeout 600s'), false);
  assert.equal(shouldBanMinerForCloseFailure('cooperative close and reconciliation failed: WebSocket is not connected'), false);
  assert.equal(shouldBanMinerForCloseFailure('API-WS disconnected 1006 Abnormal Closure'), false);
  assert.equal(shouldBanMinerForCloseFailure('cooperative close and reconciliation failed'), false);
  const sdkUnknown = Object.assign(
    new Error('cooperative settlement was not finalized within the channel lifetime and finality grace', {
      cause: new Error('https://m48.example/session/close -> 409 {"error":"channel close is in progress"}'),
    }),
    { code: 'RECONCILIATION_UNKNOWN' },
  );
  assert.equal(closeFailureDecision(sdkUnknown).category, 'in-progress');
  assert.equal(closeFailureDecision(sdkUnknown).banMiner, false);
  assert.equal(closeFailureDecision(sdkUnknown).resubmit, false);
  const rpcUnknown = Object.assign(
    new AggregateError([new Error('Unable to retrieve header 0x0000 and parent 0x0000 from supplied hash')],
      'cooperative close and reconciliation failed'),
    { code: 'RECONCILIATION_UNKNOWN' },
  );
  assert.equal(closeFailureDecision(rpcUnknown).category, 'reconciliation-unknown');
  assert.equal(closeFailureDecision(rpcUnknown).banMiner, false);
});

test('close scan starts at fresh Open snapshot, not old allowance block', () => {
  assert.equal(closeScanFromBlock({ allowanceBlock: 1894679n, freshBlock: 1894833n }), 1894833n);
  assert.equal(closeScanFromBlock({ allowanceBlock: 1894679n, freshBlock: 1894600n }), 1894679n);
  assert.equal(closeScanFromBlock({ allowanceBlock: 1894679n, freshBlock: null }), 1894679n);
});

test('allowance-safe turn target fits cap x 1500 blocks (observed channels)', () => {
  assert.equal(ALLOWANCE_SAFE_BLOCKS, 1500n);
  assert.equal(allowanceCapTargetGn(8390n), 12_585_000n);
  assert.equal(allowanceCapTargetGn(7419n), 11_128_500n);
  // Observed averages: 9,134,131/25 and 8,771,883/24.
  assert.equal(effectiveTurnTarget({ requestedTurns: 25, capGnPerBlock: 8390n, avgGnPerTurn: 365_365n }), 25);
  assert.equal(effectiveTurnTarget({ requestedTurns: 25, capGnPerBlock: 7419n, avgGnPerTurn: 365_495n }), 25);
  assert.equal(effectiveTurnTarget({ requestedTurns: 25, capGnPerBlock: 0n, avgGnPerTurn: 365_365n }), 25);
});

test('pre-turn brake stops before exceeding cap x 1500', () => {
  const stop = preTurnCapDecision({ turnsOk: 34, totalGn: 12_400_000n, snapshotCap: 8390n, currentCap: 9000n });
  assert.equal(stop.stop, true);
  assert.equal(stop.capGnPerBlock, 8390n);
  assert.equal(stop.targetGn, 12_585_000n);
  const go = preTurnCapDecision({ turnsOk: 13, totalGn: 4_700_000n, snapshotCap: 8390n, currentCap: 8390n });
  assert.equal(go.stop, false);
  assert.equal(preTurnCapDecision({ turnsOk: 0, totalGn: 0n, snapshotCap: 8390n }).stop, false);
  assert.equal(preTurnCapDecision({ turnsOk: 3, totalGn: 9_000_000n, snapshotCap: null, currentCap: null }).stop, false);
});

test('allowance decision is pure chain arithmetic with remaining blocks', () => {
  const channel = {
    state: 'Open', openedAt: 1000n, authoredOpenedAt: 1000n, maxDuration: 1800n,
    snapshotCap: 8390n, currentCap: 9000n,
  };
  const wait = allowanceDecision({ block: 1469n, channel, totalGn: 5_453_500n });
  assert.equal(wait.status, 'waiting');
  assert.equal(wait.allowanceGn, 8390n * 469n);
  assert.equal(wait.remainingBlocks, 181n);
  const done = allowanceDecision({ block: 1650n, channel, totalGn: 5_453_500n });
  assert.equal(done.status, 'satisfied');
  const impossible = allowanceDecision({ block: 1200n, channel, totalGn: 8390n * 1801n });
  assert.equal(impossible.status, 'impossible');
  assert.equal(allowanceDecision({ block: 1200n, channel: { ...channel, state: 'Closed' }, totalGn: 1n }).status, 'closed');
});

test('channel window log carries retirement evidence fields', () => {
  const line = formatChannelWindow({
    phase: 'open', block: 1234n, at: '2026-12-21T12:07:11.000Z',
    channel: {
      openedAt: 1200n, authoredOpenedAt: 1201n, maxDuration: 1800n,
      snapshotCap: 8390n, currentCap: 9000n,
    },
  });
  assert.match(line, /phase=open/);
  assert.match(line, /block=1234/);
  assert.match(line, /openedAt=1200/);
  assert.match(line, /authoredOpenedAt=1201/);
  assert.match(line, /maxDuration=1800/);
  assert.match(line, /snapshotCap=8390/);
  assert.match(line, /currentCap=9000/);
  assert.match(line, /2026-12-21T12:07:11/);
});

test('custom safeBlocks scales the brake target (voucher experiment knob)', () => {
  // snapshotCap 5244 observed 2026-12-22: 650 -> ~9 turns, 1000 -> ~14 turns.
  assert.equal(allowanceCapTargetGn(5244n, 1000n), 5_244_000n);
  const go = preTurnCapDecision({ turnsOk: 9, totalGn: 3_228_989n, snapshotCap: 5244n, currentCap: 167818n, safeBlocks: 1000n });
  assert.equal(go.stop, false);
  assert.equal(go.targetGn, 5_244_000n);
  const stop = preTurnCapDecision({ turnsOk: 14, totalGn: 5_100_000n, snapshotCap: 5244n, currentCap: 167818n, safeBlocks: 1000n });
  assert.equal(stop.stop, true);
  assert.equal(effectiveTurnTarget({ requestedTurns: 25, capGnPerBlock: 5244n, avgGnPerTurn: 358_776n, safeBlocks: 1000n }), 14);
});

test('allowance fallback snapshotCap binds when later snapshot reports 0', () => {
  const channel = { state: 'Open', openedAt: 1000n, authoredOpenedAt: 1000n, maxDuration: 2400n, snapshotCap: 0n, currentCap: 167818n };
  // 8.54M Gn at cap 5244 needs 1629 blocks; at elapsed 600 still waiting.
  const wait = allowanceDecision({ block: 1600n, channel, totalGn: 8_540_000n, fallbackSnapshotCap: 5244n });
  assert.equal(wait.status, 'waiting');
  assert.equal(wait.capGnPerBlock, 5244n);
  const done = allowanceDecision({ block: 2630n, channel, totalGn: 8_540_000n, fallbackSnapshotCap: 5244n });
  assert.equal(done.status, 'satisfied');
  const expired = allowanceDecision({ block: 3401n, channel, totalGn: 8_540_000n, fallbackSnapshotCap: 5244n });
  assert.equal(expired.status, 'expired');
  assert.equal(expired.expiryBlock, 3400n);
});

test('pending channel guard allows intended 3 parallel, never blocks resume', () => {
  // Opening the 3rd parallel channel: 2 workers already open (+1 older
  // channel awaiting expiry may still read as open) must not stop it.
  assert.equal(pendingChannelDecision({ recentOpen: 3, maxParallel: 3 }).ok, true);
  // Beyond intended parallelism (reader lag / runaway) stops new escrow.
  assert.equal(pendingChannelDecision({ recentOpen: 4, maxParallel: 3 }).ok, false);
  // Resume of a journal-proven channel is never blocked by the count:
  // its own channel is one of the open rows.
  assert.equal(pendingChannelDecision({ recentOpen: 4, maxParallel: 3, resume: true }).ok, true);
});

test('pending channel count excludes exact terminal journals, counts unknown opens', () => {
  const now = 10_000_000_000;
  const rows = [
    { status: 'open', channelId: '0xRETIRED', updatedAt: now },
    { status: 'open', channelId: '0xw1', updatedAt: now },
    { status: 'open', channelId: '0xw2', updatedAt: now },
    { status: 'open', channelId: '0xolder-locked', updatedAt: now },
    { status: 'open', channelId: '0xstale', updatedAt: now - 3 * 3600 * 1000 },
    { status: 'closed', channelId: '0xclosed', updatedAt: now },
  ];
  assert.equal(recentOpenChannelCount(rows, { nowMs: now, terminalChannelIds: ['0xretired'] }), 3);
  assert.equal(recentOpenChannelCount(rows, { nowMs: now }), 4);
});

test('tx scan range follows journal era, not only last 90 blocks', () => {
  // Open tx prepared at eraBirth 1798532, head already 1798900: a
  // last-90-blocks scan can never find it and resume loops unknown.
  const r = txScanRange({ headNum: 1798900, eraBirth: 1798532, eraPeriod: 64 });
  assert.ok(r.from <= 1798532 && r.to >= 1798532 + 64, JSON.stringify(r));
  assert.ok(r.to - r.from <= 160, 'scan stays bounded');
  const recent = txScanRange({ headNum: 1000 });
  assert.deepEqual(recent, { from: 911, to: 1000 });
  // Era periods above the old 512 clamp are legitimate mortal
  // eras; the scan must cover the whole era (bounded at 4096).
  const era1024 = txScanRange({ headNum: 10000, eraBirth: 1000, eraPeriod: 1024 });
  assert.equal(era1024.to, 1000 + 1024 + 30);
  const era8192 = txScanRange({ headNum: 100000, eraBirth: 1000, eraPeriod: 8192 });
  assert.equal(era8192.to, 1000 + 4096 + 30);
});

test('allowance decision estimates snapshotCap=currentCap/32 when snapshot is 0 and no journal fallback', () => {
  // Resume after unknown open: journal never stored snapshotCap and
  // later snapshots report 0 (observed 2026-12-22, m58/m60). Binding
  // cap observed = cap_gflops/32 (167818 -> 5244). Without estimate,
  // cap=currentCap makes allowance instantly satisfied and the
  // cooperative close hangs on the miner.
  const channel = { state: 'Open', openedAt: 1000n, authoredOpenedAt: 1000n, maxDuration: 2400n, snapshotCap: 0n, currentCap: 167818n };
  const wait = allowanceDecision({ block: 1600n, channel, totalGn: 8_671_664n });
  assert.equal(wait.capGnPerBlock, 5244n);
  assert.equal(wait.status, 'waiting');
  const done = allowanceDecision({ block: 2700n, channel, totalGn: 8_671_664n });
  assert.equal(done.status, 'satisfied');
});

test('adaptive turns: fast miner cap 11002 window 3600 allows 16th turn', () => {
  const avg = 1_083_958n;
  const d = preTurnCapDecision({
    turnsOk: 15, totalGn: avg * 15n, snapshotCap: 11002n, currentCap: 660175n,
    safeBlocks: 1750n, openedAt: 1000n, authoredOpenedAt: 1000n,
    maxDuration: 3600n, currentBlock: 1100n, closeMarginBlocks: 650n,
  });
  assert.equal(d.stop, false);
  assert.equal(d.capGnPerBlock, 11002n);
});

test('adaptive turns: slow miner cap 5244 window 2400 brakes at ~8 turns', () => {
  const avg = 1_083_958n;
  const base = {
    snapshotCap: 5244n, currentCap: 167818n, safeBlocks: 1750n,
    openedAt: 1000n, authoredOpenedAt: 1000n, maxDuration: 2400n,
    currentBlock: 1100n, closeMarginBlocks: 650n,
  };
  // 8th turn (7 done) still fits: allowance 1654 + margin 650 <= 2400.
  assert.equal(preTurnCapDecision({ ...base, turnsOk: 7, totalGn: avg * 7n }).stop, false);
  // 9th turn does not: allowance 1861 + margin 650 > 2400.
  const stop = preTurnCapDecision({ ...base, turnsOk: 8, totalGn: avg * 8n });
  assert.equal(stop.stop, true);
});

test('adaptive turns: old channel age brakes earlier', () => {
  const avg = 1_083_958n;
  const d = preTurnCapDecision({
    turnsOk: 8, totalGn: avg * 8n, snapshotCap: 11002n, currentCap: 660175n,
    safeBlocks: 1750n, openedAt: 1000n, authoredOpenedAt: 1000n,
    maxDuration: 2400n, currentBlock: 3000n, closeMarginBlocks: 650n,
  });
  // Remaining window 400 blocks < close margin 650: no more turns.
  assert.equal(d.stop, true);
  assert.equal(d.stopReason, 'window');
});

test('adaptive turns: snapshotCap 0 healthy channel falls back to currentCap/32', () => {
  const avg = 1_083_958n;
  const d = preTurnCapDecision({
    turnsOk: 8, totalGn: avg * 8n, snapshotCap: 0n, currentCap: 167818n,
    safeBlocks: 1750n, openedAt: 1000n, authoredOpenedAt: 1000n,
    maxDuration: 2400n, currentBlock: 1100n, closeMarginBlocks: 650n,
  });
  assert.equal(d.capGnPerBlock, 5244n);
  assert.equal(d.stop, true);
});

test('dynamic allowance brake: proof channel fits 8 turns, not 5', () => {
  // amb-m11 proof 2026-12-23: snapshotCap 1376, duration 3600,
  // Gn/turn 455,018. Fixed safe-blocks 1750 stopped at 5 turns;
  // window budget 3600-650=2950 blocks fits 8 turns
  // (3,640,144 Gn, allowance 2646 blocks) with margin to spare.
  const avg = 455_018n;
  const base = {
    snapshotCap: 1376n, currentCap: 44054n, safeBlocks: 1750n,
    openedAt: 1880335n, authoredOpenedAt: 1880340n,
    maxDuration: 3600n, currentBlock: 1880400n, closeMarginBlocks: 650n,
  };
  assert.deepEqual(allowanceBudgetBlocks(base),
    { budgetBlocks: 2950n, budgetSource: 'window' });
  for (const done of [5, 6, 7]) {
    const d = preTurnCapDecision({ ...base, turnsOk: done, totalGn: avg * BigInt(done) });
    assert.equal(d.stop, false, `turn ${done + 1} must be allowed`);
    assert.equal(d.budgetBlocks, 2950n);
  }
  // 9th turn: allowance 2977 blocks + 650 margin exceeds window.
  const stop = preTurnCapDecision({ ...base, turnsOk: 8, totalGn: avg * 8n });
  assert.equal(stop.stop, true);
  assert.equal(effectiveTurnTarget({
    requestedTurns: 12, capGnPerBlock: 1376n, avgGnPerTurn: avg,
    budgetBlocks: 2950n,
  }), 8);
});

test('dynamic allowance brake: unknown age falls back to safe-blocks', () => {
  assert.deepEqual(allowanceBudgetBlocks({ safeBlocks: 1750n }),
    { budgetBlocks: 1750n, budgetSource: 'safe-blocks' });
  assert.deepEqual(allowanceBudgetBlocks({
    safeBlocks: 1750n, openedAt: 1000n, maxDuration: 3600n,
  }), { budgetBlocks: 1750n, budgetSource: 'safe-blocks' });
  // No window data: old fixed bound still brakes (fail closed).
  const avg = 455_018n;
  const d = preTurnCapDecision({
    turnsOk: 5, totalGn: avg * 5n, snapshotCap: 1376n,
    currentCap: 44054n, safeBlocks: 1750n,
  });
  assert.equal(d.stop, true);
  assert.equal(d.stopReason, 'safe-blocks');
  assert.equal(d.budgetBlocks, 1750n);
});

test('dynamic allowance brake: near-expiry and short window brake earlier', () => {
  const avg = 455_018n;
  const base = {
    snapshotCap: 1376n, currentCap: 44054n, safeBlocks: 1750n,
    openedAt: 1880335n, authoredOpenedAt: 1880340n,
    maxDuration: 3600n, closeMarginBlocks: 650n,
  };
  // Age 3065/3600: remaining 535 < close margin, no more turns
  // even though total budget (2950) still looks roomy.
  const old = preTurnCapDecision({
    ...base, turnsOk: 5, totalGn: avg * 5n, currentBlock: 1883400n,
  });
  assert.equal(old.stop, true);
  assert.equal(old.stopReason, 'window');
  // Short window is stricter than safe-blocks: 1800-650=1150.
  assert.deepEqual(allowanceBudgetBlocks({
    safeBlocks: 1750n, openedAt: 1000n, maxDuration: 1800n,
    currentBlock: 1100n, closeMarginBlocks: 650n,
  }), { budgetBlocks: 1150n, budgetSource: 'window' });
});


test('adaptive brake: W2 actual remaining window does not stop at 21 turns', () => {
  // Live 2026-12-26: plan 32 turns, escrow 1.0, cap 40071,
  // duration 2400, close margin 1200. After 21 turns total Gn was
  // 24,045,924; allowance was satisfied at block 2011231 with
  // openedAt 2010625 and expiry 2013025 (1794 blocks remaining).
  // The old 1 block/sec age estimate stopped here anyway.
  const base = {
    turnsOk: 21, totalGn: 24_045_924n,
    snapshotCap: 40071n, currentCap: 641150n,
    safeBlocks: 1500n, openedAt: 2010625n,
    authoredOpenedAt: 2010630n, maxDuration: 2400n,
    closeMarginBlocks: 1200n, expectedTurnBlocks: 48n,
  };
  const go = preTurnCapDecision({
    ...base, currentBlock: 2011231n, currentBlockSource: 'best-head',
  });
  assert.equal(go.stop, false);
  assert.equal(go.currentBlockSource, 'best-head');
  assert.equal(go.remainingBlocks, 1794n);
  assert.equal(go.closeMarginBlocks, 1200n);
  assert.equal(go.occupancyBlocks, 48n);
  assert.ok(go.requiredBlocks <= go.remainingBlocks);
  assert.equal(go.targetGn, 48_085_200n);

  // Near expiry still stops: 1100 blocks remain, less than the
  // 1200-block close margin plus next-turn occupancy.
  const nearExpiry = preTurnCapDecision({
    ...base, currentBlock: 2011925n, currentBlockSource: 'best-head',
  });
  assert.equal(nearExpiry.stop, true);
  assert.equal(nearExpiry.stopReason, 'window');
  assert.equal(nearExpiry.remainingBlocks, 1100n);

  // Allowance cap brake is preserved even with window to spare:
  // projected Gn beyond cap x (duration - margin) stops.
  const allowanceStop = preTurnCapDecision({
    ...base, turnsOk: 42, totalGn: 48_091_848n,
    currentBlock: 2011231n, currentBlockSource: 'best-head',
  });
  assert.equal(allowanceStop.stop, true);
  assert.ok(allowanceStop.projectedGn > allowanceStop.targetGn);
});

test('adaptive brake: fallback block estimate is anchored and calibrated', () => {
  // Twenty minutes after the Open snapshot: 1200s / 1.2s-per-block
  // = 1000 blocks plus the 30-block safety pad, not 1200 blocks.
  assert.equal(estimateCurrentBlock({
    anchorBlock: 2010630n, anchorAtMs: 1_000_000,
    nowMs: 1_000_000 + 20 * 60_000,
  }), 2011660n);
  assert.equal(estimateCurrentBlock({ anchorBlock: 0n, anchorAtMs: 1 }), 0n);
});

test('safe defaults: close margin 1200, close delivery budget by remaining lifetime', () => {
  assert.equal(CLOSE_MARGIN_BLOCKS, 1200n);
  assert.equal(closeDeliveryBudget(2102n), 8); // boarders13p2 margin: absorbs session/close 502 resubmits
  assert.equal(closeDeliveryBudget(301n), 8);
  assert.equal(closeDeliveryBudget(300n), 5);
  assert.equal(closeDeliveryBudget(146n), 5); // near-expiry: poll, do not spam close
  assert.equal(closeDeliveryBudget(null), 5);
});


test('close escalation: in-progress critical window resubmits bounded, near expiry polls', () => {
  assert.equal(closeEscalationDecision({
    category: 'in-progress', remainingBlocks: 600n, escalations: 0,
  }).action, 'brief-poll-resubmit');
  assert.equal(closeEscalationDecision({
    category: 'in-progress', remainingBlocks: 121n, escalations: 1,
  }).countEscalation, true);
  assert.equal(closeEscalationDecision({
    category: 'in-progress', remainingBlocks: 120n, escalations: 0,
  }).action, 'poll-expiry');
  assert.equal(closeEscalationDecision({
    category: 'in-progress', remainingBlocks: 600n, escalations: 2,
  }).action, 'poll-expiry');
  assert.equal(closeEscalationDecision({
    category: 'in-progress', remainingBlocks: 601n, escalations: 0,
  }).action, 'poll-to-critical');
  assert.equal(closeEscalationDecision({
    category: 'in-progress', remainingBlocks: 1000n, escalations: 2,
  }).action, 'poll-expiry');
  assert.equal(closeEscalationDecision({
    category: 'reconciliation-unknown', remainingBlocks: 1000n,
    closeAttempt: 7, deliveryBudget: 8,
  }).action, 'brief-poll-resubmit');
  assert.equal(closeEscalationDecision({
    category: 'reconciliation-unknown', remainingBlocks: 1000n,
    closeAttempt: 8, deliveryBudget: 8,
  }).action, 'poll-expiry');
  const watchdog = Object.assign(
    new Error('close delivery watchdog timeout after 180s; channel still Open'),
    { code: 'CLOSE_DELIVERY_TIMEOUT' });
  assert.equal(closeFailureDecision(watchdog).category, 'reconciliation-unknown');
  assert.equal(closeFailureDecision(watchdog).banMiner, false);
});

test('reader tx lookup: exact hash + sender/method verification', () => {
  const txHash = '0x' + '1'.repeat(64);
  const blockHash = '0x' + '2'.repeat(64);
  const payload = [
    { hash: '0x' + '3'.repeat(64), blockHash, method: 'forceOpen',
      section: 'computeChannel', sender: '5Agent', success: true },
    { hash: txHash, blockHash, method: 'forceOpen',
      section: 'computeChannel', sender: '5Agent', success: true },
  ];
  assert.deepEqual(parseReaderTxLookup(payload, { txHash, address: '5Agent' }), {
    txHash, blockHash, blockNumber: null, success: true,
    sender: '5Agent', section: 'computeChannel', method: 'forceOpen',
  });
  assert.equal(parseReaderTxLookup(payload, { txHash, address: '5Other' }), null);
  assert.equal(parseReaderTxLookup(
    [{ ...payload[1], method: 'closeChannel' }], { txHash, address: '5Agent' }), null);
  assert.equal(parseReaderTxLookup(
    [{ ...payload[1], section: 'balances' }], { txHash, address: '5Agent' }), null);
});

test('channel open event extraction only counts exact extrinsic phase', () => {
  const channelId = '0x' + 'a'.repeat(64);
  const other = '0x' + 'b'.repeat(64);
  const data = Object.assign([channelId, {
      // Polkadot u32 codec shape: toHex is hex, toString decimal.
      toHex: () => '0x001d6f3c', toString: () => '1929420',
    }],
    { names: ['channelId', 'ackDeadline'] });
  const events = [
    { phaseIndex: 4, section: 'computeChannel', method: 'ForceOpenRequested',
      data: Object.assign([other, '1'], { names: ['channelId', 'ackDeadline'] }) },
    { phaseIndex: 5, section: 'computeChannel', method: 'ForceOpenRequested', data },
  ];
  assert.deepEqual(extractChannelOpenEvent(events, 5),
    { channelId, ackDeadline: '1929420', failed: false });
  assert.equal(extractChannelOpenEvent(events, 6).channelId, null);
});

test('scanTxHttps direct reader lookup finds channel without block scan', async () => {
  const txHash = '0x' + '1'.repeat(64);
  const blockHash = '0x' + '2'.repeat(64);
  const channelId = '0x' + 'a'.repeat(64);
  let blockHashCalls = 0;
  const api = {
    rpc: { chain: {
      getHeader: async () => ({ number: { toNumber: () => 1928823 } }),
      getBlockHash: async () => { blockHashCalls++; throw new Error('scan must not run'); },
      getBlock: async () => ({ block: { extrinsics: [
        { hash: { toHex: () => txHash } },
      ] } }),
    } },
    query: { system: { events: { at: async () => [{
      phase: { isApplyExtrinsic: true, asApplyExtrinsic: { toNumber: () => 0 } },
      event: { section: 'computeChannel', method: 'ForceOpenRequested',
        data: Object.assign([channelId, '1929420'],
          { names: ['channelId', 'ackDeadline'] }) },
    }] } } },
    disconnect: async () => {},
  };
  const out = await scanTxHttps(txHash, {
    address: '5Agent', readers: ['https://reader.example'],
    fetchJsonImpl: async (url) => {
      assert.match(url, /\/api\/accounts\/5Agent\/transactions$/);
      return [{ hash: txHash, blockHash, method: 'forceOpen',
        section: 'computeChannel', sender: '5Agent', success: true }];
    },
    connectApi: async () => api,
  });
  assert.equal(out.status, 'in_block');
  assert.equal(out.channelId, channelId);
  assert.equal(out.ackDeadline, '1929420');
  assert.equal(out.via, 'reader-tx');
  assert.equal(out.checkedBlocks, 1);
  assert.equal(blockHashCalls, 0);
});

test('scanTxHttps parallel fallback: errors make unknown, all checked makes not_found', async () => {
  const txHash = '0x' + '1'.repeat(64);
  const makeApi = (failBlocks) => ({
    rpc: { chain: {
      getHeader: async () => ({ number: { toNumber: () => 100 } }),
      getBlockHash: async (n) => {
        if (failBlocks.has(n)) throw new Error(`RPC boom ${n}`);
        return '0x' + String(n).padStart(64, '0');
      },
      getBlock: async () => ({ block: { extrinsics: [] } }),
    } },
    query: { system: { events: { at: async () => [] } } },
    disconnect: async () => {},
  });
  const incomplete = await scanTxHttps(txHash, {
    eraBirth: 90, eraPeriod: 10, concurrency: 4,
    connectApi: async () => makeApi(new Set([99, 95])),
  });
  assert.equal(incomplete.status, 'unknown');
  assert.equal(incomplete.totalBlocks, 16);
  assert.ok(incomplete.checkedBlocks < incomplete.totalBlocks);
  assert.match(incomplete.error, /scan incomplete: 2\/16 blocks failed/);

  const complete = await scanTxHttps(txHash, {
    eraBirth: 90, eraPeriod: 10, concurrency: 4,
    connectApi: async () => makeApi(new Set()),
  });
  assert.equal(complete.status, 'not_found');
  assert.equal(complete.checkedBlocks, 16);
  assert.equal(complete.totalBlocks, 16);

  // An empty scan range (journal era birth ahead of head) proves
  // nothing: unknown, never a completed-scan not_found.
  const empty = await scanTxHttps(txHash, {
    eraBirth: 1000, eraPeriod: 64,
    connectApi: async () => makeApi(new Set()),
  });
  assert.equal(empty.status, 'unknown');
  assert.equal(empty.totalBlocks, 0);
  assert.equal(empty.checkedBlocks, 0);
  assert.match(empty.error, /empty scan range/);
});


test('allowanceWaitTimeoutMs scales with maxDuration at 2.5s/block + 10m grace', () => {
  const MIN = 60 * 1000;
  assert.equal(allowanceWaitTimeoutMs({ maxDuration: 3600n }), 160 * MIN);
  assert.equal(allowanceWaitTimeoutMs({ maxDuration: 2400 }), 110 * MIN);
  assert.equal(allowanceWaitTimeoutMs({ maxDuration: 600 }), 60 * MIN);
  assert.equal(allowanceWaitTimeoutMs({ maxDuration: 0 }), 60 * MIN);
  assert.equal(allowanceWaitTimeoutMs({}), 60 * MIN);
  assert.equal(allowanceWaitTimeoutMs({ maxDuration: 14400 }), 610 * MIN);
  assert.equal(allowanceWaitTimeoutMs({ maxDuration: 100000 }), 660 * MIN);

  const spendSrc = fs.readFileSync(
    path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'spend_multiturn.mjs'),
    'utf8',
  );
  assert.equal(spendSrc.includes('allowanceStart > 60 * 60 * 1000'), false);
  assert.equal(spendSrc.includes('allowanceWaitTimeoutMs({ maxDuration: opened.maxDuration })'), true);
});
