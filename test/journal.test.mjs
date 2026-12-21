import { test } from 'node:test';
import assert from 'node:assert/strict';
import { journalDecision, EXIT_UNKNOWN } from '../lib/journal.mjs';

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

test('journal: nonce unconsumed but era not expired -> unknown', () => {
  const d = journalDecision({ journal: J, txStatus: 'not_found', channelId: null, channelState: null, accountNonceNow: 7, finalizedBlock: 120 });
  assert.equal(d.outcome, 'unknown');
});

test('journal: nonce consumed but no channel found -> unknown, never retry', () => {
  const d = journalDecision({ journal: J, txStatus: 'not_found', channelId: null, channelState: null, accountNonceNow: 8, finalizedBlock: 500 });
  assert.equal(d.outcome, 'unknown');
});

test('journal: tx failed on chain -> dead', () => {
  const d = journalDecision({ journal: J, txStatus: 'failed', channelId: null, channelState: null, accountNonceNow: 8, finalizedBlock: 120 });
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
