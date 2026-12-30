import { test } from 'node:test';
import assert from 'node:assert/strict';
import { journalDecision, EXIT_UNKNOWN } from '../lib/journal.mjs';
import { resumeTurnDecision } from '../lib/resume-turns.mjs';

const J = { state: 'submitted', txHash: '0x' + 'ab'.repeat(32), accountNonce: '7', eraBirth: '100', eraPeriod: '64', channelId: null };

test('exit code unknown is 75', () => assert.equal(EXIT_UNKNOWN, 75));

test('journal: channel open on chain -> resume turns', () => {
  const d = journalDecision({ journal: J, txStatus: 'unknown', channelId: '0xcc', channelState: 'open', accountNonceNow: 8, finalizedBlock: 120 });
  assert.equal(d.outcome, 'resume');
  assert.equal(d.channelId, '0xcc');
});

test('journal: nonce unconsumed and finality past era -> provably dead', () => {
  const d = journalDecision({ journal: J, txStatus: 'not_found', channelId: null, channelState: null, accountNonceNow: 7, finalizedBlock: 200 });
  assert.equal(d.outcome, 'dead');
});

test('journal: future nonce gap and finality past era -> provably dead', () => {
  const d = journalDecision({ journal: J, txStatus: 'not_found', channelId: null, channelState: null, accountNonceNow: 6, finalizedBlock: 200 });
  assert.equal(d.outcome, 'dead');
});

test('journal: nonce unconsumed but era not expired -> unknown', () => {
  const d = journalDecision({ journal: J, txStatus: 'not_found', channelId: null, channelState: null, accountNonceNow: 7, finalizedBlock: 120 });
  assert.equal(d.outcome, 'unknown');
});

test('journal: nonce consumed but no channel found -> unknown, never retry', () => {
  const d = journalDecision({ journal: J, txStatus: 'not_found', channelId: null, channelState: null, accountNonceNow: 8, finalizedBlock: 500 });
  assert.equal(d.outcome, 'unknown');
});

test('journal: tx failed in finalized block -> dead', () => {
  const d = journalDecision({ journal: J, txStatus: 'failed', txBlock: 120, channelId: null, channelState: null, accountNonceNow: 8, finalizedBlock: 120 });
  assert.equal(d.outcome, 'dead');
});

test('journal: missing evidence -> unknown', () => {
  const d = journalDecision({ journal: J, txStatus: 'unknown', channelId: null, channelState: null, accountNonceNow: null, finalizedBlock: null });
  assert.equal(d.outcome, 'unknown');
});

import { resumeCheckpointDecision } from '../lib/journal.mjs';

test('checkpoint resume goes to allowance/close, never session-open', () => {
  const journal = {
    channelId: '0x' + 'ab'.repeat(32),
    checkpoint: {
      stage: 'allowance_close', channelId: '0x' + 'ab'.repeat(32),
      turnsOk: 14, totalGn: '5100000',
      finalRoot: '0x' + 'cd'.repeat(32),
      claimedMeasuredRoot: '0x' + 'ef'.repeat(32),
    },
  };
  const d = resumeCheckpointDecision(journal, journal.channelId);
  assert.equal(d.mode, 'allowance_close');
  assert.equal(d.turnsOk, 14);
  assert.equal(d.totalGn, 5_100_000n);
  assert.equal(resumeCheckpointDecision(journal, '0x' + '00'.repeat(32)).mode, 'turns');
  assert.equal(resumeCheckpointDecision({ channelId: journal.channelId }, journal.channelId).mode, 'turns');
  assert.equal(resumeCheckpointDecision({
    channelId: journal.channelId,
    checkpoint: { ...journal.checkpoint, stage: 'turns' },
  }, journal.channelId).mode, 'turns');
});

import { retiredCap0Decision } from '../lib/journal.mjs';

test('cap0 + session-open 409 retirement + 0 turns -> retired-cap0, slot freed', () => {
  const d = retiredCap0Decision({
    snapshotCap: 0,
    sessionOpenError: 'https://m52.flopmesh.com/session/open → 409 {"error":"channel retirement requires reconciliation"}',
    turnsOk: 0, hasCheckpoint: false,
    channelId: '0x' + '11'.repeat(32), escrow: '0.69', openedAt: 1819302, maxDuration: 3600,
  });
  assert.equal(d.retire, true);
  assert.equal(d.state, 'retired-cap0');
  assert.equal(d.expiryBlock, 1822902);
});

test('cap0 + reservation released 409 + 0 turns -> retired-cap0, slot freed', () => {
  // Live 2026-12-25: delayed open evidence, miner released the
  // capacity reservation, snapshotCap=0, session-open 409 three
  // times. Retrying until expiry only blocks the worker slot.
  const d = retiredCap0Decision({
    snapshotCap: 0,
    sessionOpenError: 'https://miner.example/session/open → 409 {"error":"channel capacity reservation released; open another channel"}',
    turnsOk: 0, hasCheckpoint: false,
    channelId: '0x' + '22'.repeat(32), escrow: '1', openedAt: 1972999, maxDuration: 2400,
  });
  assert.equal(d.retire, true);
  assert.equal(d.state, 'retired-cap0');
  assert.equal(d.expiryBlock, 1975399);
});

test('cap0 alone or 409 with turns/checkpoint never retires', () => {
  const base = { snapshotCap: 0, turnsOk: 0, hasCheckpoint: false, openedAt: 100, maxDuration: 3600 };
  assert.equal(retiredCap0Decision({ ...base, sessionOpenError: null }).retire, false);
  assert.equal(retiredCap0Decision({ ...base, snapshotCap: 5244, sessionOpenError: '409 channel retirement' }).retire, false);
  assert.equal(retiredCap0Decision({ ...base, turnsOk: 8, sessionOpenError: '409 channel retirement' }).retire, false);
  assert.equal(retiredCap0Decision({ ...base, hasCheckpoint: true, sessionOpenError: '409 channel retirement' }).retire, false);
  assert.equal(retiredCap0Decision({ ...base, sessionOpenError: '503 service unavailable' }).retire, false);
  // Later snapshot cap0 must not retire a channel whose open cap was positive.
  assert.equal(retiredCap0Decision({ ...base, journalSnapshotCap: '9656', sessionOpenError: '409 channel retirement' }).retire, false);
});

import { isTerminalJournal, terminalJournalRestoreState } from '../lib/journal.mjs';
test('journal: retired-cap0 journal is terminal, never resumes even if channel open', () => {
  const j = { ...J, state: 'retired-cap0', channelId: '0xcc' };
  assert.equal(isTerminalJournal(j), true);
  assert.equal(journalDecision({ journal: j, channelId: '0xcc', channelState: 'open' }).outcome, 'terminal');
});
test('journal: clobbered confirmed state with retired evidence is terminal (2026-12-22 w1)', () => {
  const j = { ...J, state: 'confirmed', channelId: '0xcc', retired: { channelId: '0xcc', snapshotCap: 0 } };
  assert.equal(isTerminalJournal(j), true);
  assert.equal(journalDecision({ journal: j, channelId: '0xcc', channelState: 'open' }).outcome, 'terminal');
});
test('journal: retired evidence for another channel or with checkpoint is not terminal', () => {
  assert.equal(isTerminalJournal({ ...J, state: 'confirmed', channelId: '0xdd', retired: { channelId: '0xcc' } }), false);
  assert.equal(isTerminalJournal({ ...J, state: 'confirmed', channelId: '0xcc', retired: { channelId: '0xcc' }, checkpoint: { stage: 'allowance_close' } }), false);
  assert.equal(isTerminalJournal({ ...J, state: 'confirmed', channelId: '0xcc' }), false);
});

test('journal: retired evidence restores precise cap0 vs session label', () => {
  assert.equal(terminalJournalRestoreState({ state: 'confirmed', channelId: '0xcc', retired: { channelId: '0xcc', snapshotCap: 0 } }), 'retired-cap0');
  assert.equal(terminalJournalRestoreState({ state: 'retired-cap0', channelId: '0xcc', snapshotCap: '6343', retired: { channelId: '0xcc', snapshotCap: '6343' } }), 'retired-session');
  assert.equal(terminalJournalRestoreState({ state: 'confirmed', channelId: '0xdd', retired: { channelId: '0xcc', snapshotCap: 0 } }), null);
  assert.equal(terminalJournalRestoreState({ state: 'settled', channelId: '0xcc', retired: { channelId: '0xcc', snapshotCap: 0 } }), null);
  assert.equal(terminalJournalRestoreState({ state: 'confirmed', channelId: '0xcc', retired: { channelId: '0xcc' } }), null);
  assert.equal(terminalJournalRestoreState({ state: 'confirmed', channelId: '0xcc', retired: { channelId: '0xcc', snapshotCap: '0.5' } }), 'retired-session');
});

import { retiredSessionDecision } from '../lib/journal.mjs';
test('session-open 409 retirement x3 + 0 turns -> retired-session', () => {
  const base = {
    sessionOpenError: 'https://miner.example/session/open → 409 {"error":"channel retirement requires reconciliation"}',
    turnsOk: 0, hasCheckpoint: false,
    channelId: '0x' + '22'.repeat(32), escrow: '1.18', openedAt: 1875109, maxDuration: 2400,
  };
  assert.equal(retiredSessionDecision({ ...base, priorAttempts: 0 }).retire, false);
  assert.equal(retiredSessionDecision({ ...base, priorAttempts: 0 }).attempts, 1);
  assert.equal(retiredSessionDecision({ ...base, priorAttempts: 1 }).retire, false);
  const d = retiredSessionDecision({ ...base, priorAttempts: 2 });
  assert.equal(d.retire, true);
  assert.equal(d.state, 'retired-session');
  assert.equal(d.expiryBlock, 1877509);
  // Verified turns/checkpoint never retire; other errors never count.
  assert.equal(retiredSessionDecision({ ...base, priorAttempts: 2, turnsOk: 1 }).retire, false);
  assert.equal(retiredSessionDecision({ ...base, priorAttempts: 2, hasCheckpoint: true }).retire, false);
  assert.equal(retiredSessionDecision({ ...base, priorAttempts: 2, sessionOpenError: '503 unavailable' }).attempts, 2);
  assert.equal(isTerminalJournal({ state: 'retired-session', channelId: base.channelId }), true);
});


test('journal: close-unknown and expired-open are terminal for automated resume', () => {
  for (const state of ['close-unknown', 'expired-open']) {
    const j = { ...J, state, channelId: '0x' + 'cd'.repeat(32) };
    assert.equal(isTerminalJournal(j), true);
    assert.equal(journalDecision({ journal: j, channelId: j.channelId, channelState: 'open' }).outcome, 'terminal');
  }
});

test('journal: resume carries ackDeadline from evidence, journal fallback', () => {
  // Resume PendingAck with ackDeadline=unknown polled past the
  // deadline on 2026-12-24 because the decision dropped it.
  const d = journalDecision({ journal: J, channelId: '0xcc',
    channelState: 'pendingAck', ackDeadline: '1919370' });
  assert.equal(d.outcome, 'resume');
  assert.equal(d.ackDeadline, '1919370');
  const fallback = journalDecision({
    journal: { ...J, ackDeadline: '1919105' }, channelId: '0xcc',
    channelState: 'pendingAck' });
  assert.equal(fallback.ackDeadline, '1919105');
  const none = journalDecision({ journal: J, channelId: '0xcc',
    channelState: 'open' });
  assert.equal(none.ackDeadline, null);
});

test('journal: confirmed/prepared on a closed channel -> closed-unverified (M1)', () => {
  // Process died after the on-chain close, before writing a
  // terminal journal state: unknown looped the slot forever.
  for (const state of ['confirmed', 'prepared', 'close-unverified']) {
    const d = journalDecision({
      journal: { state, channelId: '0xcc' },
      channelId: '0xcc', channelState: 'closed',
    });
    assert.equal(d.outcome, 'closed-unverified', state);
    assert.equal(d.channelId, '0xcc');
  }
  // No proven channel id, or a mismatched one, stays unknown.
  assert.equal(journalDecision({
    journal: { state: 'confirmed', channelId: null },
    channelId: null, channelState: 'closed',
  }).outcome, 'unknown');
  assert.equal(journalDecision({
    journal: { state: 'confirmed', channelId: '0xaa' },
    channelId: '0xcc', channelState: 'closed',
  }).outcome, 'unknown');
});


test('resumeCheckpointDecision preserves turnsDone and resumeTurnDecision skips when turnsDone is true', () => {
  const chId = '0x' + '11'.repeat(32);
  const root = '0x' + '22'.repeat(32);
  const sig = '0x' + 'cd'.repeat(64);
  const records = Array.from({ length: 10 }, (_, idx) => ({
    leafVersion: 'V2',
    turnIndex: idx,
    hIn: '0x' + '11'.repeat(32),
    hOut: '0x' + '22'.repeat(32),
    gN: '1000000',
    decodePolicyHash: '0x' + '33'.repeat(32),
    minerRecvMs: String(1000 + idx),
    minerDoneMs: String(2000 + idx),
    latencyMs: '1000',
    enclaveSig: sig,
  }));
  const mkJournal = (turnsDone) => ({
    state: 'confirmed',
    channelId: chId,
    checkpoint: {
      stage: 'allowance_close',
      channelId: chId,
      turnsOk: 10,
      totalGn: '10000000',
      finalRoot: root,
      claimedMeasuredRoot: root,
      turnRecords: records,
      ...(turnsDone !== undefined ? { turnsDone } : {}),
    },
  });

  const doneCp = resumeCheckpointDecision(mkJournal(true), chId);
  assert.equal(doneCp.mode, 'allowance_close');
  assert.equal(doneCp.turnsDone, true);
  assert.equal(doneCp.turnRecords?.length, 10);
  const skipDec = resumeTurnDecision({
    checkpoint: doneCp,
    effectiveMaxTurns: 120,
    remainingBlocks: 2000n,
    closeMarginBlocks: 800n,
  });
  assert.equal(skipDec.resume, false);
  assert.match(skipDec.reason, /turns already completed/);

  const notDoneCp = resumeCheckpointDecision(mkJournal(false), chId);
  assert.equal(notDoneCp.mode, 'allowance_close');
  assert.equal(notDoneCp.turnsDone, false);
  assert.equal(notDoneCp.turnRecords?.length, 10);
  const resumeDec = resumeTurnDecision({
    checkpoint: notDoneCp,
    effectiveMaxTurns: 120,
    remainingBlocks: 2000n,
    closeMarginBlocks: 800n,
  });
  assert.equal(resumeDec.resume, true);
});
