import { test } from 'node:test';
import assert from 'node:assert/strict';
import { journalDecision } from '../lib/journal.mjs';
import { broadcastSignedOpen, makeOpenEvidence } from '../lib/open-transport.mjs';
import {
  recoverWaitBudgetMs, recoverWaitDecision, waitForRecoverTxProof,
} from '../lib/recover-wait.mjs';
import { parseReaderNonceLookup, scanTxHttps } from '../lib/reconcile.mjs';

// Auto-recover/worker nonce race: recover timed out at 90s,
// released its locks with a mortal-era tx still live in the pool,
// a worker signed an open with the same nonce, and the recover tx
// landed first. The worker journal then stayed fail-closed
// EXIT_UNKNOWN forever. Both sides are fixed: recover holds its
// locks until the tx is proven landed/dead, and a finalized
// same-nonce replacement without a channel proves the open dead.

const J = {
  state: 'prepared', txHash: '0x' + 'ab'.repeat(32),
  accountNonce: '141', eraBirth: '1000', eraPeriod: '256', channelId: null,
};

test('journal: finalized nonce replacement without channel -> dead', () => {
  const d = journalDecision({
    journal: J, txStatus: 'nonce_replaced_finalized', txBlock: 1100,
    txFinalized: true, channelId: null, accountNonceNow: 142,
    finalizedBlock: 1100,
  });
  assert.equal(d.outcome, 'dead');
  assert.match(d.reason, /nonce consumed by different finalized tx/);
  // Finality proven by height alone also counts.
  assert.equal(journalDecision({
    journal: J, txStatus: 'nonce_replaced_finalized', txBlock: 1100,
    channelId: null, accountNonceNow: 142, finalizedBlock: 1200,
  }).outcome, 'dead');
});

test('journal: unfinalized nonce replacement stays unknown', () => {
  assert.equal(journalDecision({
    journal: J, txStatus: 'nonce_replaced_finalized', txBlock: 1100,
    channelId: null, accountNonceNow: 142, finalizedBlock: 1099,
  }).outcome, 'unknown');
  assert.equal(journalDecision({
    journal: J, txStatus: 'nonce_replaced_finalized',
    channelId: null, accountNonceNow: 142, finalizedBlock: 1200,
  }).outcome, 'unknown');
});

test('journal: known channel is never dead from nonce replacement', () => {
  const channelId = '0x' + 'cd'.repeat(32);
  const d = journalDecision({
    journal: J, txStatus: 'nonce_replaced_finalized', txBlock: 1100,
    txFinalized: true, channelId, channelState: 'open',
    accountNonceNow: 142, finalizedBlock: 1100,
  });
  assert.equal(d.outcome, 'resume');
  assert.equal(d.channelId, channelId);
});

const prepared = {
  txHash: '0x' + 'ab'.repeat(32),
  accountNonce: 141n, eraBirth: 1000n, eraPeriod: 256n,
  bytes: new Uint8Array([1, 2, 3]),
};
const replacementHash = '0x' + 'ef'.repeat(32);

function evidenceApi({ finalized, best = 1102, channelEvent = false }) {
  return {
    rpc: { chain: {
      getFinalizedHead: async () => '0xfin',
      getHeader: async (hash) => ({
        number: { toNumber: () => (hash ? finalized : best) },
      }),
      getBlockHash: async (n) => `0xhash${n}`,
      getBlock: async (hash) => ({ block: {
        header: { number: { toNumber: () => 1100 } },
        extrinsics: hash === '0xhash1100'
          ? [{
              hash: { toHex: () => replacementHash },
              isSigned: true,
              signer: { toString: () => '5Agent' },
              nonce: { toNumber: () => 141 },
            }]
          : [{ hash: { toHex: () => '0x' + '00'.repeat(32) } }],
      } }),
    } },
    query: { system: {
      account: async () => ({ nonce: { toNumber: () => 142 } }),
      events: { at: async () => (channelEvent ? [{
        phase: { isApplyExtrinsic: true, asApplyExtrinsic: { toNumber: () => 0 } },
        event: { section: 'computeChannel', method: 'ForceOpenRequested',
          data: Object.assign(
            [{ toHex: () => '0x' + 'cd'.repeat(32) }, { toString: () => '1600' }],
            { names: ['channelId', 'ackDeadline'] }) },
      }] : []) },
    } },
  };
}

test('makeOpenEvidence: finalized same-nonce replacement -> nonce_replaced_finalized', async () => {
  const evidence = makeOpenEvidence({
    api: evidenceApi({ finalized: 1100 }), address: '5Agent', prepared,
  });
  const out = await evidence();
  assert.equal(out.txStatus, 'nonce_replaced_finalized');
  assert.equal(out.txBlockHeight, 1100);
  assert.equal(out.txFinalized, true);
  assert.equal(out.replacedByTxHash, replacementHash);
  assert.equal(out.channelId, null);
});

test('makeOpenEvidence: unfinalized replacement stays unknown, finalized later proves dead', async () => {
  let finalized = 1099;
  const api = evidenceApi({ finalized });
  api.rpc.chain.getHeader = async (hash) => ({
    number: { toNumber: () => (hash ? finalized : 1102) },
  });
  const evidence = makeOpenEvidence({ api, address: '5Agent', prepared });
  let out = await evidence();
  assert.equal(out.txStatus, 'unknown');
  assert.equal(out.txFinalized, undefined);
  finalized = 1100;
  out = await evidence();
  assert.equal(out.txStatus, 'nonce_replaced_finalized');
});

test('makeOpenEvidence: replacement that opened a channel stays fail-closed', async () => {
  const evidence = makeOpenEvidence({
    api: evidenceApi({ finalized: 1100, channelEvent: true }),
    address: '5Agent', prepared,
  });
  const out = await evidence();
  assert.equal(out.txStatus, 'nonce_replaced_channel_opened');
  assert.equal(out.channelId, null);
});

test('makeOpenEvidence: reader nonce lookup supplies block, chain verifies', async () => {
  const blockHash = '0x' + '12'.repeat(32);
  const api = evidenceApi({ finalized: 1100 });
  let scans = 0;
  api.rpc.chain.getBlockHash = async () => { scans++; throw new Error('scan must not run'); };
  api.rpc.chain.getBlock = async (hash) => {
    assert.equal(hash, blockHash);
    return { block: {
      header: { number: { toNumber: () => 1100 } },
      extrinsics: [{
        hash: { toHex: () => replacementHash }, isSigned: true,
        signer: { toString: () => '5Agent' }, nonce: { toNumber: () => 141 },
      }],
    } };
  };
  const evidence = makeOpenEvidence({
    api, address: '5Agent', prepared, readers: ['https://reader.example'],
    fetchJsonImpl: async () => [
      { hash: replacementHash, blockHash, sender: '5Agent', nonce: 141 },
    ],
  });
  const out = await evidence();
  assert.equal(out.txStatus, 'nonce_replaced_finalized');
  assert.equal(scans, 0);
});

test('broadcastSignedOpen: finalized nonce replacement -> dead, unfinalized -> unknown', async () => {
  let t = 0;
  const clock = { now: () => t, sleep: async (ms) => { t += ms; } };
  const submitters = [{ name: 'https', submit: async () => prepared.txHash }];
  const dead = await broadcastSignedOpen({
    prepared, submitters, ...clock,
    evidence: async () => ({
      finalizedBlock: 1100, accountNonceNow: 142, channelId: null,
      txStatus: 'nonce_replaced_finalized', txBlockHeight: 1100,
      txFinalized: true, replacedByTxHash: replacementHash,
    }),
  });
  assert.equal(dead.outcome, 'dead');
  assert.match(dead.reason, /nonce consumed by different finalized tx/);

  t = 0;
  const unknown = await broadcastSignedOpen({
    prepared, submitters, ...clock, pollMs: 6_000, maxMs: 30_000,
    evidence: async () => ({
      finalizedBlock: 1099, accountNonceNow: 142, channelId: null,
      txStatus: 'nonce_replaced_finalized', txBlockHeight: 1100,
    }),
  });
  assert.equal(unknown.outcome, 'unknown');

  t = 0;
  const channelOpened = await broadcastSignedOpen({
    prepared, submitters, ...clock, pollMs: 6_000, maxMs: 30_000,
    evidence: async () => ({
      finalizedBlock: 1100, accountNonceNow: 142, channelId: null,
      txStatus: 'nonce_replaced_channel_opened', txBlockHeight: 1100,
    }),
  });
  assert.equal(channelOpened.outcome, 'unknown');
});

test('recover wait: 90s timeout never releases while era still live', () => {
  // Era 128 born at 1000: at finalized 1100 with the nonce still
  // unconsumed the tx can still land, so the decision is wait
  // even though the 90s status wait already elapsed.
  assert.equal(recoverWaitDecision({
    accountNonceNow: 141, submittedNonce: 141,
    finalizedBlock: 1100, eraBirth: 1000, eraPeriod: 128,
    elapsedMs: 90_000,
  }).outcome, 'wait');
  assert.equal(recoverWaitDecision({
    accountNonceNow: 140, submittedNonce: 141,
    finalizedBlock: 1128, eraBirth: 1000, eraPeriod: 128,
    elapsedMs: 90_000,
  }).outcome, 'wait');
});

test('recover wait: nonce consumed or era expired stops immediately', () => {
  assert.equal(recoverWaitDecision({
    accountNonceNow: 142, submittedNonce: 141,
    finalizedBlock: 1100, eraBirth: 1000, eraPeriod: 128,
    elapsedMs: 95_000,
  }).outcome, 'nonce_consumed');
  assert.equal(recoverWaitDecision({
    accountNonceNow: 141, submittedNonce: 141,
    finalizedBlock: 1129, eraBirth: 1000, eraPeriod: 128,
    elapsedMs: 95_000,
  }).outcome, 'era_expired_dead');
});

test('recover wait budget: era-scaled, floored, below the 900s segment timeout', () => {
  assert.equal(recoverWaitBudgetMs(128), 410_000);
  assert.equal(recoverWaitBudgetMs(256), 730_000);
  assert.equal(recoverWaitBudgetMs(4), 120_000);
  assert.ok(recoverWaitBudgetMs(65_536) < 900_000);
  assert.equal(recoverWaitDecision({
    accountNonceNow: 141, submittedNonce: 141,
    finalizedBlock: 1100, eraBirth: 1000, eraPeriod: 128,
    elapsedMs: 410_000,
  }).outcome, 'deadline');
});

test('waitForRecoverTxProof polls past 90s until proof, failed polls wait', async () => {
  let t = 0;
  const proofs = [
    { accountNonceNow: 141, finalizedBlock: 1100 },
    new Error('rpc down'),
    { accountNonceNow: 141, finalizedBlock: 1120 },
    { accountNonceNow: 142, finalizedBlock: 1125 },
  ];
  const out = await waitForRecoverTxProof({
    submittedNonce: 141, eraBirth: 1000, eraPeriod: 128,
    now: () => t, sleep: async (ms) => { t += ms; },
    poll: async () => {
      const next = proofs.shift();
      if (next instanceof Error) throw next;
      return next;
    },
  });
  assert.equal(out.outcome, 'nonce_consumed');
  assert.equal(proofs.length, 0);
});

test('reader nonce lookup: exact sender+nonce, different hash only', () => {
  const blockHash = '0x' + '2'.repeat(64);
  const payload = [
    { hash: J.txHash, blockHash, sender: '5Agent', nonce: 141 },
    { hash: replacementHash, blockHash, sender: '5Other', nonce: 141 },
    { hash: replacementHash, blockHash, sender: '5Agent', nonce: 142 },
    { hash: replacementHash, blockHash, sender: '5Agent', nonce: 141 },
  ];
  assert.deepEqual(parseReaderNonceLookup(payload, {
    txHash: J.txHash, address: '5Agent', accountNonce: '141',
  }), { txHash: replacementHash, blockHash, blockNumber: null });
});

test('scanTxHttps: finalized replacement in era window proves nonce_replaced_finalized', async () => {
  const api = {
    rpc: { chain: {
      getFinalizedHead: async () => '0xfin',
      getHeader: async (hash) => ({
        number: { toNumber: () => (hash ? 1100 : 1102) },
      }),
      getBlockHash: async (n) => `0xhash${n}`,
      getBlock: async (hash) => ({ block: { extrinsics:
        hash === '0xhash1100'
          ? [{
              hash: { toHex: () => replacementHash }, isSigned: true,
              signer: { toString: () => '5Agent' },
              nonce: { toNumber: () => 141 },
            }]
          : [] } }),
    } },
    query: { system: { events: { at: async () => [] } } },
    disconnect: async () => {},
  };
  const out = await scanTxHttps(J.txHash, {
    eraBirth: 1000, eraPeriod: 256, address: '5Agent', accountNonce: '141',
    connectApi: async () => api,
  });
  assert.equal(out.status, 'nonce_replaced_finalized');
  assert.equal(out.txFinalized, true);
  assert.equal(out.replacedByTxHash, replacementHash);
  assert.equal(out.blockNumber, 1100);
});
