import test from 'node:test';
import assert from 'node:assert/strict';
import { hexToU8a, u8aToHex } from '@polkadot/util';
import {
  maxUnackedFence, normalizeTurnRecords, reackSeededPrefix,
  resumeTurnDecision, seedSessionFromCheckpoint, serializeTurnRecord,
} from '../lib/resume-turns.mjs';
import { resumeCheckpointDecision } from '../lib/journal.mjs';
import { loadSdkInternal } from '../lib/sdk.mjs';

const H = (byte) => '0x' + byte.repeat(32);
const SIG = '0x' + 'cd'.repeat(64);

function receipt(turnIndex, gN = 1145044n) {
  return {
    leafVersion: 'V2',
    turnIndex,
    hIn: hexToU8a(H('11')),
    hOut: hexToU8a(H('22')),
    gN,
    decodePolicyHash: hexToU8a(H('33')),
    hIds: undefined,
    toplocCommitmentHash: undefined,
    minerRecvMs: 1000n + BigInt(turnIndex),
    minerDoneMs: 2000n + BigInt(turnIndex),
    latencyMs: 1000n,
    enclaveSig: hexToU8a(SIG),
  };
}

async function checkpointWithRecords(turns = 5) {
  const cc = await loadSdkInternal();
  const { MerkleAccumulator, reconstructLeafVersioned } = cc.transcript;
  const channelId = hexToU8a(H('aa'));
  const acc = new MerkleAccumulator();
  const records = [];
  let totalGn = 0n;
  for (let i = 0; i < turns; i++) {
    const rec = serializeTurnRecord(receipt(i));
    records.push(rec);
    totalGn += BigInt(rec.gN);
    acc.push(reconstructLeafVersioned(
      rec.leafVersion, channelId, rec.turnIndex, hexToU8a(rec.hIn),
      hexToU8a(rec.hOut), BigInt(rec.gN), hexToU8a(rec.decodePolicyHash),
      hexToU8a(H('00')), hexToU8a(H('00')),
      BigInt(rec.minerRecvMs), BigInt(rec.minerDoneMs), BigInt(rec.latencyMs)));
  }
  return {
    cc, channelId,
    checkpoint: {
      stage: 'allowance_close', channelId: H('aa'), turnsOk: turns,
      totalGn, finalRoot: u8aToHex(acc.root()),
      claimedMeasuredRoot: H('bb'), turnRecords: records,
    },
  };
}

test('serialize + normalize exact prefix only', () => {
  const records = [0, 1, 2].map((i) => serializeTurnRecord(receipt(i, 100n)));
  assert.equal(normalizeTurnRecords(records, 3, 300n).length, 3);
  assert.equal(normalizeTurnRecords(records, 2, 300n), null);
  assert.equal(normalizeTurnRecords(records, 3, 301n), null);
  assert.equal(normalizeTurnRecords([records[1], records[0], records[2]], 3, 300n), null);
  assert.equal(serializeTurnRecord({ turnIndex: 0, gN: 1n }), null);
});

test('journal decision carries valid turnRecords, drops invalid', async () => {
  const { checkpoint } = await checkpointWithRecords(3);
  const journal = { channelId: H('aa'), checkpoint: { ...checkpoint, totalGn: String(checkpoint.totalGn) } };
  const d = resumeCheckpointDecision(journal, H('aa'));
  assert.equal(d.mode, 'allowance_close');
  assert.equal(d.turnRecords.length, 3);
  const bad = resumeCheckpointDecision(
    { channelId: H('aa'), checkpoint: { ...journal.checkpoint, turnRecords: [] } }, H('aa'));
  assert.equal(bad.mode, 'allowance_close');
  assert.equal(bad.turnRecords, null);
});

test('resumeTurnDecision gates records, ceiling, window', async () => {
  const { checkpoint } = await checkpointWithRecords(5);
  assert.equal(resumeTurnDecision({
    checkpoint, effectiveMaxTurns: 40, remainingBlocks: 2187n, closeMarginBlocks: 900,
  }).resume, true);
  assert.equal(resumeTurnDecision({
    checkpoint: { ...checkpoint, turnRecords: null },
    effectiveMaxTurns: 40, remainingBlocks: 2187n, closeMarginBlocks: 900,
  }).resume, false);
  assert.equal(resumeTurnDecision({
    checkpoint, effectiveMaxTurns: 5, remainingBlocks: 2187n, closeMarginBlocks: 900,
  }).resume, false);
  assert.equal(resumeTurnDecision({
    checkpoint, effectiveMaxTurns: 40, remainingBlocks: 1000n, closeMarginBlocks: 900,
  }).resume, false);
});

test('seedSessionFromCheckpoint rebuilds root and totals', async () => {
  const { cc, channelId, checkpoint } = await checkpointWithRecords(5);
  const session = {
    agent: { accumulator: null, nextTurn: 0, aggregate: 0n, turnsSinceAck: 9, unackedLocal: 9n, pendingAcks: [1] },
    turns: [], lastCheckpoint: { stale: true },
    turnsVerified() { return this.agent.nextTurn; },
    aggregateGn() { return this.agent.aggregate; },
  };
  const seeded = seedSessionFromCheckpoint(session, checkpoint, channelId, {
    MerkleAccumulator: cc.transcript.MerkleAccumulator,
    reconstructLeafVersioned: cc.transcript.reconstructLeafVersioned,
    hexToU8a, u8aToHex,
  });
  assert.equal(seeded.turnsOk, 5);
  assert.equal(session.turnsVerified(), 5);
  assert.equal(session.aggregateGn(), 5725220n);
  assert.equal(session.turns.length, 5);
  assert.equal(session.agent.turnsSinceAck, 0);
  assert.equal(session.lastCheckpoint, null);
  assert.equal(seeded.prefixTurns.length, 5);
  assert.equal(seeded.prefixTurns[4].leafHash.length, 32);
  assert.equal(u8aToHex(session.agent.accumulator.root()), checkpoint.finalRoot);
});

test('seed rejects root mismatch without mutating session', async () => {
  const { cc, channelId, checkpoint } = await checkpointWithRecords(2);
  const session = {
    agent: { accumulator: 'orig', nextTurn: 0, aggregate: 0n },
    turns: [],
    turnsVerified() { return this.agent.nextTurn; },
    aggregateGn() { return this.agent.aggregate; },
  };
  assert.throws(() => seedSessionFromCheckpoint(
    session, { ...checkpoint, finalRoot: H('ff') }, channelId, {
      MerkleAccumulator: cc.transcript.MerkleAccumulator,
      reconstructLeafVersioned: cc.transcript.reconstructLeafVersioned,
      hexToU8a, u8aToHex,
    }), /rebuilt accumulator root/);
  assert.equal(session.agent.accumulator, 'orig');
  assert.equal(session.agent.nextTurn, 0);
});


test('maxUnackedFence parses only the miner fence refusal', () => {
  assert.deepEqual(
    maxUnackedFence(new Error(
      'MaxUnackedGn fence breached: unacked_gn=455018 > maxUnackedGn=0')),
    { unackedGn: 455018n, maxUnackedGn: 0n });
  assert.equal(maxUnackedFence(new Error('fetch failed')), null);
});

test('reackSeededPrefix re-acks only the unacked suffix and checkpoint', async () => {
  const cc = await loadSdkInternal();
  const ackCalls = [];
  const checkpointCalls = [];
  const prefixTurns = [0, 1, 2].map((turnIndex) => ({
    turnIndex, gN: 100n, leafHash: hexToU8a(H('44')),
    minerRecvMs: 1000n, minerDoneMs: 2000n, latencyMs: 1000n,
  }));
  const session = {
    lastCheckpoint: null,
    agent: {
      agentKey: { sign: () => new Uint8Array(64).fill(7) },
      signCheckpoint: () => new Uint8Array(64).fill(8),
      verifiedRoot: () => hexToU8a(H('55')),
    },
  };
  const transport = {
    async recordAck(ack) {
      ackCalls.push(ack);
      if (ack.turnIndex === 1) throw new Error('conflicting ack for turn');
    },
    async recordCheckpoint(checkpoint) { checkpointCalls.push(checkpoint); },
  };
  const result = await reackSeededPrefix({
    session, transport, channelId: hexToU8a(H('aa')), prefixTurns,
    unackedGn: 150n, totalGn: 300n, payable: 123n, nowMs: 9999n,
    deps: {
      turnAckMessage: cc.transcript.turnAckMessage,
      evaluateReceiptTiming: cc.protocol.evaluateReceiptTiming,
    },
  });
  assert.deepEqual(ackCalls.map((a) => a.turnIndex), [1, 2]);
  assert.deepEqual(result.acked, [2]);
  assert.deepEqual(result.alreadyAcked, [1]);
  assert.equal(result.coveredGn, 200n);
  assert.equal(result.checkpointPosted, true);
  assert.equal(checkpointCalls.length, 1);
  assert.equal(checkpointCalls[0].throughTurn, 2);
  assert.equal(session.lastCheckpoint, checkpointCalls[0]);
  assert.equal(ackCalls[0].agentSendMs, 9999n);
  assert.equal(ackCalls[0].agentRecvMs, 9999n);
  assert.equal(ackCalls[0].timingStatus, 'Ambiguous');
});

test('reackSeededPrefix continues when only checkpoint post fails', async () => {
  const cc = await loadSdkInternal();
  const logs = [];
  const session = {
    lastCheckpoint: null,
    agent: {
      agentKey: { sign: () => new Uint8Array(64) },
      signCheckpoint: () => new Uint8Array(64),
      verifiedRoot: () => hexToU8a(H('55')),
    },
  };
  const result = await reackSeededPrefix({
    session,
    transport: {
      async recordAck() {},
      async recordCheckpoint() { throw new Error('gateway 502'); },
    },
    channelId: hexToU8a(H('aa')),
    prefixTurns: [{
      turnIndex: 0, gN: 455018n, leafHash: hexToU8a(H('44')),
      minerRecvMs: 1000n, minerDoneMs: 2000n, latencyMs: 1000n,
    }],
    unackedGn: 455018n, totalGn: 455018n, payable: 1n, nowMs: 9999n,
    deps: {
      turnAckMessage: cc.transcript.turnAckMessage,
      evaluateReceiptTiming: cc.protocol.evaluateReceiptTiming,
    },
    log: (m) => logs.push(m),
  });
  assert.deepEqual(result.acked, [0]);
  assert.equal(result.checkpointPosted, false);
  assert.match(logs.join('\n'), /next verified turn/);
});
