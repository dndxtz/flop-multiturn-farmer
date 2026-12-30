import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseSpendArgs, readJsonStrict, recoverDecision, staleReceiptDecision,
} from '../lib/common.mjs';
import {
  mortalEraPeriod, recoverWaitBudgetMs, remainingRecoverProofBudgetMs,
  canStartAnotherRecoverTx, waitForRecoverTxProof, RECOVER_STATUS_WAIT_MS,
  RECOVER_WAIT_CEILING_MS,
} from '../lib/recover-wait.mjs';
import {
  attemptForceSettle, hungLegExhaustedDecision, readForceSettleState,
} from '../lib/force-settle.mjs';
import { acquireNonceLock } from '../lib/nonce-lock.mjs';
import { withFileLockSync } from '../lib/file-lock.mjs';

test('readJsonStrict distinguishes missing, valid, and corrupt JSON files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strict-json-'));
  try {
    const missing = readJsonStrict(path.join(dir, 'absent.json'));
    assert.equal(missing.exists, false);
    assert.equal(missing.corrupt, false);
    assert.equal(missing.data, null);

    const corruptPath = path.join(dir, 'corrupt.json');
    fs.writeFileSync(corruptPath, '{"state":"prepared","txHash":"0xabc');
    const corrupt = readJsonStrict(corruptPath);
    assert.equal(corrupt.exists, true);
    assert.equal(corrupt.corrupt, true);
    assert.equal(corrupt.data, null);

    const validPath = path.join(dir, 'valid.json');
    fs.writeFileSync(validPath, '{"state":"prepared"}');
    const valid = readJsonStrict(validPath);
    assert.equal(valid.exists, true);
    assert.equal(valid.corrupt, false);
    assert.equal(valid.data.state, 'prepared');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseSpendArgs parses --resume-only', () => {
  assert.equal(parseSpendArgs([]).resumeOnly, false);
  assert.equal(parseSpendArgs(['--resume-only']).resumeOnly, true);
});

test('recoverDecision handles PendingAck ackDeadline separately from maxDuration', () => {
  const escrowRaw = 6_000_000_000_000_000_000n;
  const feeRaw = 1_500_000_000_000_000_000n;
  // Past ackDeadline (even when openedAt is null / age is NaN) -> refund
  const expired = recoverDecision({
    isOpen: false, isPendingAck: true, age: NaN, maxDur: 3600,
    blockNow: 2167609, ackDeadline: 2167165, escrowRaw, feeRaw,
  });
  assert.equal(expired.action, 'refund');
  // Before ackDeadline -> skip
  const waiting = recoverDecision({
    isOpen: false, isPendingAck: true, age: NaN, maxDur: 3600,
    blockNow: 2167100, ackDeadline: 2167165, escrowRaw, feeRaw,
  });
  assert.equal(waiting.action, 'skip');
  assert.match(waiting.reason, /65 blocks remaining until ackDeadline/);
  // Missing ackDeadline -> fail-closed
  const missing = recoverDecision({
    isOpen: false, isPendingAck: true, age: NaN, maxDur: 3600,
    blockNow: 2167609, ackDeadline: NaN, escrowRaw, feeRaw,
  });
  assert.equal(missing.action, 'skip');
  assert.equal(missing.failClosed, true);
});

test('recover-wait: power-of-2 era rounding, no double-subtraction, pre-sign guard, and poll timeout', async () => {
  assert.equal(mortalEraPeriod(100), 128);
  assert.equal(mortalEraPeriod(128), 128);
  assert.equal(mortalEraPeriod(200), 256);

  // At t=750s (after 90s status wait), 90s remains until 840s ceiling — NOT 0s!
  const rem = remainingRecoverProofBudgetMs({
    eraPeriod: 256, elapsedSinceStartMs: 750_000,
    statusWaitMs: RECOVER_STATUS_WAIT_MS, ceilingMs: RECOVER_WAIT_CEILING_MS,
  });
  assert.equal(rem, 90_000);

  // Pre-sign guard refuses starting channel #2 when < recoverWaitBudgetMs(256) remains
  assert.equal(canStartAnotherRecoverTx({ eraPeriod: 256, elapsedSinceStartMs: 0 }), true);
  assert.equal(canStartAnotherRecoverTx({ eraPeriod: 256, elapsedSinceStartMs: 660_000 }), false);

  // Hung RPC poll is bounded by pollTimeoutMs instead of hanging forever
  let t = 0;
  const proof = await waitForRecoverTxProof({
    submittedNonce: 10, eraBirth: 100, eraPeriod: 64,
    budgetMs: 50, pollMs: 10, pollTimeoutMs: 15,
    poll: () => new Promise(() => {}),
    sleep: async (ms) => { t += ms; },
    now: () => { t += 20; return t; },
  });
  assert.equal(proof.outcome, 'deadline');
});

test('attemptForceSettle prices actual forceSettle(claim)+finalize and re-checks channel state inside lock', async () => {
  let pricedForceSettle = 0;
  const claim = {
    channelId: '0x' + '22'.repeat(32), finalRoot: 'r', aggregateGn: 100n,
    claimedMeasuredRoot: 'm', agentReceiptSig: 's', transcriptRef: null, verifiedTurns: [],
  };
  const expensiveApi = {
    query: {
      computeChannel: {
        channels: async () => ({ toJSON: () => ({ state: { open: null }, escrow: '1000000000000000000' }) }),
        channelToplocEvidence: async () => ({ toJSON: () => ({ turnsCommitted: 100 }) }),
      },
    },
    tx: {
      computeChannel: {
        finalize: () => ({ paymentInfo: async () => ({ partialFee: { toString: () => '200000000000000000' } }) }),
        forceSettle: () => ({
          paymentInfo: async () => { pricedForceSettle++; return { partialFee: { toString: () => '1500000000000000000' } }; },
        }),
      },
    },
  };
  const res = await attemptForceSettle({
    api: expensiveApi, chain: null, channelId: claim.channelId, claim, address: '5A',
    pair: { address: '5A' }, env: { FLOP_FORCE_SETTLE_FALLBACK: '1' }, log: () => {},
  });
  assert.equal(pricedForceSettle, 1);
  assert.equal(res.posted, false);
  assert.match(res.reason, /anti-loss/);

  // Re-check inside nonce lock: channel transitions to closed before signing -> zero submitExtrinsic calls
  let calls = 0; let submitted = 0;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-recheck-'));
  try {
    const raceApi = {
      query: {
        computeChannel: {
          channels: async () => {
            calls++;
            return { toJSON: () => (calls === 1 ? { state: { open: null }, escrow: '6000000000000000000' } : { state: { closed: null }, escrow: '6000000000000000000' }) };
          },
          channelToplocEvidence: async () => ({ toJSON: () => ({ turnsCommitted: 10 }) }),
        },
      },
      tx: {
        computeChannel: {
          finalize: () => ({ paymentInfo: async () => ({ partialFee: { toString: () => '200000000000000000' } }) }),
          forceSettle: () => ({
            paymentInfo: async () => ({ partialFee: { toString: () => '500000000000000000' } }),
            signAsync: async () => { submitted++; },
          }),
        },
      },
      rpc: { author: { submitExtrinsic: async () => { submitted++; } } },
    };
    const r2 = await attemptForceSettle({
      api: raceApi, chain: null, channelId: claim.channelId, claim, address: '5A',
      pair: { address: '5A' }, env: { FLOP_FORCE_SETTLE_FALLBACK: '1' },
      nonceLockOpts: { lockPath: path.join(dir, 'nonce.lock'), timeoutMs: 1000, pollMs: 10 },
      log: () => {},
    });
    assert.equal(r2.posted, false);
    assert.equal(submitted, 0);
    assert.match(r2.reason, /no longer Open|not Open/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Falsy non-null primitive TOPLOC evidence must not evaluate truthy
  const falsyEvApi = {
    query: {
      computeChannel: {
        channels: async () => ({ toJSON: () => ({ state: { open: null }, escrow: '1000' }) }),
        channelToplocEvidence: async () => ({ toJSON: () => false }),
      },
    },
  };
  const st = await readForceSettleState(falsyEvApi, '0x01');
  assert.equal(st.evidencePresent, false);
});

test('nonce-lock & file-lock reclaim dead-owner locks safely without moving a live owner lock', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-safe-'));
  try {
    const nLock = path.join(dir, 'nonce.lock');
    fs.writeFileSync(nLock, '99999999 0 dead\n');
    const old = new Date(Date.now() - 10_000);
    fs.utimesSync(nLock, old, old);
    const rel = await acquireNonceLock({ lockPath: nLock, deadOwnerGraceMs: 50, timeoutMs: 1000, pollMs: 10 });
    await assert.rejects(() => acquireNonceLock({ lockPath: nLock, deadOwnerGraceMs: 50, timeoutMs: 80, pollMs: 10 }), /timed out/);
    await rel();

    const fTarget = path.join(dir, 'ledger.json');
    const fLock = `${fTarget}.lock`;
    fs.writeFileSync(fLock, '99999999 0 dead\n');
    fs.utimesSync(fLock, old, old);
    // Dead owner reclaimed within deadOwnerGraceMs (< staleMs 30s)
    const ran = withFileLockSync(fTarget, () => 'ok', { timeoutMs: 1000, staleMs: 30_000, deadOwnerGraceMs: 50 });
    assert.equal(ran, 'ok');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hungLegExhaustedDecision allows terminal override after 1 watchdog leg and staleReceiptDecision ignores small auto-recover refunds', () => {
  assert.equal(hungLegExhaustedDecision({ legsPending: 1, escalationsUsed: 1, maxEscalations: 2, terminal: false }), false);
  assert.equal(hungLegExhaustedDecision({ legsPending: 1, escalationsUsed: 1, maxEscalations: 2, terminal: true }), true);

  const now = Date.now();
  const d = staleReceiptDecision({
    receiptCreatedAt: now - 3 * 3600_000, nonJson502Count: 5, now,
    balanceBeforeRaw: 72_548_800_000_000_000_000n,
    balanceNowRaw:    75_086_700_000_000_000_000n, // +2.54 FLOP auto-recover refund
    minClaimDeltaRaw:  9_000_000_000_000_000_000n,
  });
  assert.equal(d.rotate, true);
  assert.equal(d.balanceIncreased, false);
});
