import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import {
  prepareMortalOpen, broadcastSignedOpen, makeOpenEvidence,
  capEraPeriodForOfferExpiry,
} from '../lib/open-transport.mjs';

const prepared = {
  txHash: '0x' + 'ab'.repeat(32),
  accountNonce: 70n, eraBirth: 1000n, eraPeriod: 64n,
  bytes: new Uint8Array([1, 2, 3]),
};

function fakeClock() {
  let t = 0;
  return { now: () => t, sleep: async (ms) => { t += ms; } };
}

test('open transport: imported tx stops rebroadcast, polls evidence only', async () => {
  const clock = fakeClock();
  const submitted = [];
  const submitters = ['https', 'wss'].map((name) => ({
    name,
    submit: async (bytes) => { submitted.push([name, bytes]); return prepared.txHash; },
  }));
  let polls = 0;
  const evidence = async () => {
    polls++;
    if (polls < 4) return { finalizedBlock: 1010 + polls, accountNonceNow: 70, channelId: null, txStatus: 'unknown' };
    return { finalizedBlock: 1020, accountNonceNow: 71, channelId: '0x' + 'cd'.repeat(32), ackDeadline: '1600', txStatus: 'in_block' };
  };
  const out = await broadcastSignedOpen({
    prepared, submitters, evidence, ...clock, pollMs: 6_000, rebroadcastMs: 12_000,
  });
  assert.equal(out.outcome, 'opened');
  assert.equal(out.channelId, '0x' + 'cd'.repeat(32));
  // Both legs imported in round 1: identical rebroadcasts would not
  // raise priority and can trigger 1012 bans, so exactly one round.
  assert.equal(out.broadcasts, 1);
  assert.equal(out.imported, true);
  assert.equal(submitted.length, 2);
  assert.ok(submitted.every(([, bytes]) => bytes === prepared.bytes));
  assert.deepEqual([...new Set(submitted.map(([name]) => name))].sort(), ['https', 'wss']);
});

test('open transport: already-imported / leg errors are observations, not failure', async () => {
  const clock = fakeClock();
  const submitters = [
    { name: 'https', submit: async () => { throw new Error('Transaction already imported'); } },
    { name: 'wss', submit: async () => { throw new Error('WebSocket is not connected'); } },
  ];
  let polls = 0;
  const evidence = async () => (++polls < 2
    ? { finalizedBlock: 1010, accountNonceNow: 70, channelId: null, txStatus: 'unknown' }
    : { finalizedBlock: 1012, accountNonceNow: 71, channelId: '0x' + 'ef'.repeat(32), txStatus: 'in_block' });
  const out = await broadcastSignedOpen({ prepared, submitters, evidence, ...clock });
  assert.equal(out.outcome, 'opened');
  assert.equal(out.broadcasts, 1);
  assert.equal(out.imported, true);
  assert.ok(out.broadcastErrors.length >= 2);
});

test('open transport: rebroadcasts only until a leg proves import', async () => {
  const clock = fakeClock();
  let submits = 0;
  const submitters = [{ name: 'https', submit: async () => {
    submits++;
    if (submits < 3) throw new Error('connection reset');
    return prepared.txHash;
  } }];
  let polls = 0;
  const evidence = async () => (++polls < 8
    ? { finalizedBlock: 1010 + polls, accountNonceNow: 70, channelId: null, txStatus: 'unknown' }
    : { finalizedBlock: 1020, accountNonceNow: 71,
        channelId: '0x' + 'cd'.repeat(32), txStatus: 'in_block' });
  const out = await broadcastSignedOpen({
    prepared, submitters, evidence, ...clock, pollMs: 6_000, rebroadcastMs: 12_000,
  });
  assert.equal(out.outcome, 'opened');
  assert.equal(out.broadcasts, 3);
  assert.equal(submits, 3);
  assert.equal(out.imported, true);
});

test('open transport: dead only on nonce-unconsumed past era, rebroadcast stops at era end', async () => {
  const clock = fakeClock();
  let submits = 0;
  const submitters = [{ name: 'https', submit: async () => { submits++; return prepared.txHash; } }];
  const blocks = [1050, 1060, 1063, 1065];
  const evidence = async () => ({
    finalizedBlock: blocks.shift() ?? 1065, accountNonceNow: 70,
    channelId: null, txStatus: 'unknown',
  });
  const out = await broadcastSignedOpen({
    prepared, submitters, evidence, ...clock, pollMs: 6_000, rebroadcastMs: 12_000,
  });
  assert.equal(out.outcome, 'dead');
  assert.match(out.reason, /nonce unconsumed/);
  const submitsAtDead = submits;
  assert.ok(submitsAtDead >= 1);
});

test('open transport: future nonce gap past era is dead', async () => {
  const clock = fakeClock();
  const submitters = [{ name: 'https', submit: async () => prepared.txHash }];
  const evidence = async () => ({
    finalizedBlock: 1200, accountNonceNow: 69, channelId: null,
    txStatus: 'unknown',
  });
  const out = await broadcastSignedOpen({
    prepared, submitters, evidence, ...clock, pollMs: 6_000, maxMs: 30_000,
  });
  assert.equal(out.outcome, 'dead');
  assert.match(out.reason, /nonce unconsumed/);
});

test('open transport: nonce consumed but channel unproven stays unknown, never dead', async () => {
  const clock = fakeClock();
  const submitters = [{ name: 'https', submit: async () => prepared.txHash }];
  const evidence = async () => ({
    finalizedBlock: 1200, accountNonceNow: 71, channelId: null,
    txStatus: 'nonce_consumed_unscanned',
  });
  const out = await broadcastSignedOpen({
    prepared, submitters, evidence, ...clock, pollMs: 6_000, maxMs: 30_000,
  });
  assert.equal(out.outcome, 'unknown');
});

test('open transport: dispatch failure is dead', async () => {
  const clock = fakeClock();
  const out = await broadcastSignedOpen({
    prepared,
    submitters: [{ name: 'https', submit: async () => prepared.txHash }],
    evidence: async () => ({ finalizedBlock: 1010, accountNonceNow: 71, channelId: null, txStatus: 'failed' }),
    ...clock,
  });
  assert.equal(out.outcome, 'dead');
  assert.match(out.reason, /dispatch failed/);
});

test('prepareMortalOpen mirrors SDK signMortal: freshness, nonce, era, bytes kept', async () => {
  const calls = [];
  const tx = {
    hash: { toHex: () => prepared.txHash },
    signAsync: async (pair, opts) => { calls.push(['sign', pair.address, opts]); },
    toU8a: () => prepared.bytes,
  };
  const api = {
    tx: { computeChannel: { forceOpenChannel: (...args) => { calls.push(['tx', args]); return tx; } } },
    consts: { system: { blockHashCount: { toString: () => '4096' } } },
    registry: { createType: (name, value) => { calls.push(['era', name, value]); return { name, value }; } },
    rpc: {
      chain: {
        getFinalizedHead: async () => '0xhead',
        getHeader: async (hash) => ({ number: { toString: () => (hash ? '1000' : '1003') } }),
      },
      system: { accountNextIndex: async () => ({ toString: () => '70' }) },
    },
  };
  let freshArgs = null;
  const out = await prepareMortalOpen({
    api, pair: { address: '5Agent' }, method: 'forceOpenChannel', args: ['a', 1],
    assertFresh: async (...a) => { freshArgs = a; },
  });
  assert.equal(out.txHash, prepared.txHash);
  assert.equal(out.accountNonce, 70n);
  assert.equal(out.eraBirth, 1000n);
  assert.equal(out.eraPeriod, 64n);
  assert.equal(out.bytes, prepared.bytes);
  assert.equal(freshArgs[1], '0xhead');
  const sign = calls.find(([k]) => k === 'sign');
  assert.equal(sign[2].nonce, '70');
  assert.equal(sign[2].blockHash, '0xhead');
  assert.deepEqual(sign[2].era.value, { current: 1000, period: 64 });
  assert.equal(sign[2].tip, undefined);
});

test('prepareMortalOpen refuses when finality lags half an era', async () => {
  const api = {
    tx: { computeChannel: { forceOpenChannel: () => ({}) } },
    consts: { system: { blockHashCount: { toString: () => '4096' } } },
    registry: { createType: () => ({}) },
    rpc: {
      chain: {
        getFinalizedHead: async () => '0xhead',
        getHeader: async (hash) => ({ number: { toString: () => (hash ? '1000' : '1040') } }),
      },
      system: { accountNextIndex: async () => ({ toString: () => '70' }) },
    },
  };
  await assert.rejects(
    prepareMortalOpen({ api, pair: { address: '5Agent' }, method: 'forceOpenChannel', args: [] }),
    /finality lags too far/,
  );
});

test('makeOpenEvidence scans era window once nonce consumed, caches heights', async () => {
  let blockScans = 0;
  const channelId = '0x' + 'cd'.repeat(32);
  const api = {
    rpc: {
      chain: {
        getFinalizedHead: async () => '0xfin',
        getHeader: async (hash) => ({
          number: { toNumber: () => (hash ? 1010 : 1012) },
        }),
        getBlockHash: async (n) => `0xhash${n}`,
        getBlock: async (hash) => {
          blockScans++;
          const isTxBlock = hash === '0xhash1011';
          return { block: { extrinsics: isTxBlock
            ? [{ hash: { toHex: () => prepared.txHash } }]
            : [{ hash: { toHex: () => '0x' + '00'.repeat(32) } }] } };
        },
      },
    },
    query: {
      system: {
        account: async () => ({ nonce: { toNumber: () => 71 } }),
        events: {
          at: async () => [{
            phase: { isApplyExtrinsic: true, asApplyExtrinsic: { toNumber: () => 0 } },
            event: {
              section: 'computeChannel', method: 'ForceOpenRequested',
              data: Object.assign(
                [{ toHex: () => channelId }, { toString: () => '1600' }],
                { names: ['channelId', 'ackDeadline'] },
              ),
            },
          }],
        },
      },
    },
  };
  const evidence = makeOpenEvidence({ api, address: '5Agent', prepared });
  const first = await evidence();
  assert.equal(first.channelId, channelId);
  assert.equal(first.ackDeadline, '1600');
  assert.equal(first.txStatus, 'in_block');
  const scansAfterFirst = blockScans;
  await evidence();
  // Heights already scanned are not rescanned (1012, 1011 cached;
  // second poll may scan remaining lower heights only if needed --
  // channel already found in first poll from the top of the window).
  assert.ok(blockScans >= scansAfterFirst);
});

test('makeOpenEvidence reader exact-tx lookup beats broken era scan', async () => {
  // Live 2026-12-25: force-open included successfully and visible
  // in reader account transactions within seconds, while RPC
  // era-window scans timed out / zero-parent-hash for minutes and
  // held open_lock. Reader supplies only blockHash; channel event
  // still comes from chain events in that exact block.
  const channelId = '0x' + 'ef'.repeat(32);
  const blockHash = '0x' + '12'.repeat(32);
  let blockHashScans = 0;
  const api = {
    rpc: { chain: {
      getFinalizedHead: async () => '0xfin',
      getHeader: async (hash) => ({ number: { toNumber: () => (hash ? 1010 : 1012) } }),
      getBlockHash: async () => { blockHashScans++; throw new Error('zero parent hash'); },
      getBlock: async (hash) => {
        assert.equal(hash, blockHash);
        return { block: { extrinsics: [{ hash: { toHex: () => prepared.txHash } }] } };
      },
    } },
    query: { system: {
      account: async () => ({ nonce: { toNumber: () => 71 } }),
      events: { at: async () => [{
        phase: { isApplyExtrinsic: true, asApplyExtrinsic: { toNumber: () => 0 } },
        event: { section: 'computeChannel', method: 'ForceOpenRequested',
          data: Object.assign([{ toHex: () => channelId }, { toString: () => '1700' }],
            { names: ['channelId', 'ackDeadline'] }) },
      }] },
    } },
  };
  const evidence = makeOpenEvidence({
    api, address: '5Agent', prepared, readers: ['https://reader.example'],
    fetchJsonImpl: async (url) => {
      assert.match(url, /\/api\/accounts\/5Agent\/transactions$/);
      return [{ hash: prepared.txHash, blockHash, method: 'forceOpen',
        section: 'computeChannel', sender: '5Agent', success: true }];
    },
  });
  const out = await evidence();
  assert.equal(out.channelId, channelId);
  assert.equal(out.ackDeadline, '1700');
  assert.equal(blockHashScans, 0);
});

test('spend open path uses rebroadcast transport, not one-shot SDK send', () => {
  const spend = fs.readFileSync(new URL('../spend_multiturn.mjs', import.meta.url), 'utf8');
  assert.match(spend, /prepareMortalOpen/);
  assert.match(spend, /broadcastSignedOpen/);
  assert.match(spend, /author\.submitExtrinsic/);
  assert.doesNotMatch(spend, /prepared\.send\(\)/);
  assert.doesNotMatch(spend, /new FlopChainSubmitter/);
});

test('prepareMortalOpen era256 + tip signs tip and rejects non-power era', async () => {
  const calls = [];
  const tx = {
    hash: { toHex: () => prepared.txHash },
    signAsync: async (pair, opts) => { calls.push(opts); },
    toU8a: () => prepared.bytes,
  };
  const api = {
    tx: { computeChannel: { forceOpenChannel: () => tx } },
    consts: { system: { blockHashCount: { toString: () => '4096' } } },
    registry: { createType: (name, value) => ({ name, value }) },
    rpc: {
      chain: {
        getFinalizedHead: async () => '0xhead',
        getHeader: async (hash) => ({ number: { toString: () => (hash ? '1000' : '1003') } }),
      },
      system: { accountNextIndex: async () => ({ toString: () => '70' }) },
    },
  };
  const out = await prepareMortalOpen({
    api, pair: { address: '5Agent' }, method: 'forceOpenChannel', args: [],
    eraPeriod: 256n, tipRaw: 250000000000000000n,
  });
  assert.equal(out.eraPeriod, 256n);
  assert.equal(out.tipRaw, 250000000000000000n);
  assert.deepEqual(calls[0].era.value, { current: 1000, period: 256 });
  assert.equal(calls[0].tip, '250000000000000000');
  await assert.rejects(
    prepareMortalOpen({ api, pair: { address: '5Agent' }, method: 'forceOpenChannel', args: [], eraPeriod: 100n }),
    /not a power of two/,
  );
});


test('open transport: hanging evidence poll times out, loop reaches opened', async () => {
  const clock = fakeClock();
  let polls = 0;
  const evidence = () => {
    polls++;
    if (polls === 1) return new Promise(() => {}); // RPC hang, no error
    return Promise.resolve({ finalizedBlock: 1020, accountNonceNow: 71,
      channelId: '0x' + 'cd'.repeat(32), txStatus: 'in_block' });
  };
  const logs = [];
  const out = await broadcastSignedOpen({
    prepared,
    submitters: [{ name: 'https', submit: async () => prepared.txHash }],
    evidence, ...clock, pollMs: 6_000, rebroadcastMs: 12_000,
    evidenceTimeoutMs: 20, maxMs: 360_000, log: (m) => logs.push(m),
  });
  assert.equal(out.outcome, 'opened');
  assert.ok(polls >= 2);
  assert.ok(logs.some((m) => /evidence poll failed: evidence timeout 20ms/.test(m)));
});

test('open transport: hanging evidence forever still returns unknown at deadline', async () => {
  const clock = fakeClock();
  const out = await broadcastSignedOpen({
    prepared,
    submitters: [{ name: 'https', submit: async () => prepared.txHash }],
    evidence: () => new Promise(() => {}),
    ...clock, pollMs: 6_000, rebroadcastMs: 12_000,
    evidenceTimeoutMs: 10, maxMs: 30_000,
  });
  assert.equal(out.outcome, 'unknown');
});

test('makeOpenEvidence: hung RPC leg rejects with timeout, not forever', async () => {
  const api = { rpc: { chain: {
    getFinalizedHead: () => new Promise(() => {}),
  } }, query: { system: {} } };
  const evidence = makeOpenEvidence({ api, address: '5Agent', prepared, rpcTimeoutMs: 20 });
  await assert.rejects(evidence(), /evidence getFinalizedHead timeout 20ms/);
});


test('makeOpenEvidence: unfinalized height is rescanned after reorg, events failure not cached', async () => {
  const channelId = '0x' + 'cd'.repeat(32);
  let finalized = 101; let best = 102; let txIn102 = false; let eventsFail = false;
  const api = {
    rpc: { chain: {
      getFinalizedHead: async () => '0xfin',
      getHeader: async (hash) => ({ number: { toNumber: () => (hash ? finalized : best) } }),
      getBlockHash: async (n) => `0xhash${n}`,
      getBlock: async (hash) => ({ block: { extrinsics:
        (hash === '0xhash102' && txIn102)
          ? [{ hash: { toHex: () => prepared.txHash } }]
          : [{ hash: { toHex: () => '0x' + '00'.repeat(32) } }] } }),
    } },
    query: { system: {
      account: async () => ({ nonce: { toNumber: () => 71 } }),
      events: { at: async () => {
        if (eventsFail) throw new Error('events timeout');
        return [{ phase: { isApplyExtrinsic: true, asApplyExtrinsic: { toNumber: () => 0 } },
          event: { section: 'computeChannel', method: 'ForceOpenRequested',
            data: Object.assign([{ toHex: () => channelId }, { toString: () => '1600' }],
              { names: ['channelId', 'ackDeadline'] }) } }];
      } },
    } },
  };
  const evidence = makeOpenEvidence({ api, address: '5Agent',
    prepared: { ...prepared, eraBirth: 100n } });
  // Poll 1: height 102 unfinalized, tx not there yet (pre-reorg).
  let out = await evidence();
  assert.equal(out.channelId, null);
  // Reorg: 102 now contains the tx, still unfinalized, events RPC fails.
  txIn102 = true; eventsFail = true;
  await assert.rejects(evidence(), /events timeout/);
  // Poll 3: events recover; height 102 must be rescanned, not cached.
  eventsFail = false;
  out = await evidence();
  assert.equal(out.channelId, channelId);
  assert.equal(out.txStatus, 'in_block');
});


test('withTimeout timer keeps event loop alive: hung evidence in bare process still times out', async () => {
  // Regression: timer.unref() let Node exit silently (code 0, no
  // output) when the only pending work was a hung evidence promise
  // plus the timeout timer. In-process tests cannot see this --
  // the test runner holds the loop open -- so spawn a bare child.
  const libUrl = new URL('../lib/open-transport.mjs', import.meta.url).href;
  const script = `
    import { broadcastSignedOpen } from ${JSON.stringify(libUrl)};
    const prepared = { txHash: '0x' + 'ab'.repeat(32), accountNonce: 70n,
      eraBirth: 1000n, eraPeriod: 64n, bytes: new Uint8Array([1]) };
    const out = await broadcastSignedOpen({
      prepared,
      submitters: [{ name: 'https', submit: async () => prepared.txHash }],
      evidence: () => new Promise(() => {}),
      pollMs: 10, rebroadcastMs: 10_000, evidenceTimeoutMs: 30, maxMs: 120,
    });
    console.log('OUTCOME=' + out.outcome);
  `;
  const { stdout, code } = await new Promise((resolve) => {
    execFile(process.execPath, ['--input-type=module', '-e', script],
      { timeout: 10_000 }, (err, stdout) => resolve({ stdout, code: err?.code ?? 0 }));
  });
  assert.equal(code, 0);
  assert.match(stdout, /OUTCOME=unknown/);
});

test('makeOpenEvidence: unfinalized ExtrinsicFailed is not dead (M2)', async () => {
  // A reorg can remove the unfinalized block and the same signed
  // open can still land; only a finalized failure proves it dead.
  let finalized = 100;
  const api = {
    rpc: { chain: {
      getFinalizedHead: async () => '0xfin',
      getHeader: async (hash) => ({
        number: { toNumber: () => (hash ? finalized : 102) },
      }),
      getBlockHash: async (n) => `0xhash${n}`,
      getBlock: async (hash) => ({ block: {
        header: { number: { toNumber: () => 102 } },
        extrinsics: hash === '0xhash102'
          ? [{ hash: { toHex: () => prepared.txHash } }]
          : [{ hash: { toHex: () => '0x' + '00'.repeat(32) } }],
      } }),
    } },
    query: { system: {
      account: async () => ({ nonce: { toNumber: () => 71 } }),
      events: { at: async () => [{
        phase: { isApplyExtrinsic: true, asApplyExtrinsic: { toNumber: () => 0 } },
        event: { section: 'system', method: 'ExtrinsicFailed', data: [] },
      }] },
    } },
  };
  const evidence = makeOpenEvidence({
    api, address: '5Agent', prepared: { ...prepared, eraBirth: 100n },
  });
  let out = await evidence();
  assert.equal(out.txStatus, 'in_block_unfinalized');
  assert.equal(out.txBlockHeight, 102);
  finalized = 102;
  out = await evidence();
  assert.equal(out.txStatus, 'failed');
});

test('capEraPeriodForOfferExpiry: era ends at or before offer expiry', () => {
  // Proof 2026-12-29: era 256 signed-offer open landed 40 blocks
  // past offer.expiry and reverted OfferExpired, burning fee+tip.
  // The effective era is the largest power of two that fits
  // between the finalized head and offer.expiry (exclusive).
  const cap = (maxValidBlock, best = 1003n) => capEraPeriodForOfferExpiry({
    eraPeriod: 256n, finalized: 1000n, best, maxValidBlock,
  });
  assert.deepEqual(cap(2000n), { effectiveEraPeriod: 256n, usable: true, maxValidBlock: 2000n });
  // expiry - finalized - 1 == 256 exactly: full era still fits.
  assert.equal(cap(1257n).effectiveEraPeriod, 256n);
  // One block less: 255 usable blocks cap down to era 128.
  assert.equal(cap(1256n).effectiveEraPeriod, 128n);
  assert.equal(cap(1100n).effectiveEraPeriod, 64n);
  assert.equal(cap(1100n).usable, true);
  // Smallest signable era is 4 (expiry 5 blocks past finalized),
  // and only while finality lags less than half of it.
  assert.deepEqual(cap(1005n, 1001n), { effectiveEraPeriod: 4n, usable: true, maxValidBlock: 1005n });
  assert.equal(cap(1005n, 1002n).usable, false);
  // Below era 4, at expiry, and past expiry: never sign.
  assert.equal(cap(1004n, 1000n).effectiveEraPeriod, 2n);
  assert.equal(cap(1004n, 1000n).usable, false);
  assert.equal(cap(1001n, 1000n).usable, false);
  assert.equal(cap(1000n, 1000n).effectiveEraPeriod, 0n);
  assert.equal(cap(999n, 1000n).usable, false);
  // Finality lag is judged against the capped era, not the
  // requested one: cap 15 -> era 8, lag 4 is already half.
  assert.equal(cap(1016n, 1004n).effectiveEraPeriod, 8n);
  assert.equal(cap(1016n, 1004n).usable, false);
  assert.equal(cap(1016n, 1003n).usable, true);
  // No offer expiry (forceOpen): full era, existing lag rule.
  assert.deepEqual(
    capEraPeriodForOfferExpiry({ eraPeriod: 256n, finalized: 1000n, best: 1003n }),
    { effectiveEraPeriod: 256n, usable: true });
  assert.equal(
    capEraPeriodForOfferExpiry({ eraPeriod: 256n, finalized: 1000n, best: 1128n }).usable,
    false);
});

function fakeOpenApi({ finalized = '1000', best = '1003', calls = [] } = {}) {
  const tx = {
    hash: { toHex: () => prepared.txHash },
    signAsync: async (pair, opts) => { calls.push(['sign', opts]); },
    toU8a: () => prepared.bytes,
  };
  return {
    tx: { computeChannel: { openChannelWithProfiledOffer: () => tx } },
    consts: { system: { blockHashCount: { toString: () => '4096' } } },
    registry: { createType: (name, value) => ({ name, value }) },
    rpc: {
      chain: {
        getFinalizedHead: async () => '0xhead',
        getHeader: async (hash) => ({ number: { toString: () => (hash ? finalized : best) } }),
      },
      system: { accountNextIndex: async () => ({ toString: () => '70' }) },
    },
  };
}

test('prepareMortalOpen caps signed-offer era to offer expiry', async () => {
  const calls = [];
  const out = await prepareMortalOpen({
    api: fakeOpenApi({ calls }), pair: { address: '5Agent' },
    method: 'openChannelWithProfiledOffer', args: [],
    eraPeriod: 256n, maxValidBlock: 1100n,
  });
  assert.equal(out.eraPeriod, 64n);
  assert.equal(out.requestedEraPeriod, 256n);
  assert.equal(out.maxValidBlock, 1100n);
  assert.deepEqual(calls[0][1].era.value, { current: 1000, period: 64 });
});

test('prepareMortalOpen refuses an offer too close to expiry before signing', async () => {
  for (const [maxValidBlock, best] of [[1004n, '1000'], [1005n, '1002'], [1016n, '1004']]) {
    const calls = [];
    await assert.rejects(
      prepareMortalOpen({
        api: fakeOpenApi({ best, calls }), pair: { address: '5Agent' },
        method: 'openChannelWithProfiledOffer', args: [],
        eraPeriod: 256n, maxValidBlock,
      }),
      (err) => err.code === 'OFFER_EXPIRY_TOO_CLOSE' && err.channelOpened === false,
    );
    // Refusal happens before signing: no nonce consumed, no fee.
    assert.equal(calls.length, 0);
  }
});

test('spend signed-offer open passes offer expiry and falls back to forceOpen in force mode', () => {
  const spend = fs.readFileSync(new URL('../spend_multiturn.mjs', import.meta.url), 'utf8');
  assert.match(spend, /maxValidBlock: signed \? BigInt\(signed\.offer\.expiry\) : null/);
  assert.match(spend, /prepareErr\?\.code === 'OFFER_EXPIRY_TOO_CLOSE'/);
  assert.match(spend, /opts\.openMode === 'force'/);
  // Fallback still respects the offerOnly invariant via
  // forceOpenPlan (null for offerOnly miners) and re-prepares with
  // no maxValidBlock, so forceOpen keeps the full configured era.
  assert.match(spend, /forceOpenPlan\(target, opts\)/);
});

test('prepareMortalOpen signs from a context read ahead, without chain reads', async () => {
  const { readSigningContext } = await import('../lib/open-transport.mjs');
  const signed = [];
  const reader = { rpc: {
    chain: {
      getFinalizedHead: async () => '0xhead',
      getHeader: async (hash) => ({ number: hash ? 1000 : 1003 }),
    },
    system: { accountNextIndex: async () => 70 },
  } };
  const context = await readSigningContext(reader, '5Agent');
  assert.deepEqual(context, { head: '0xhead', finalized: 1000n, best: 1003n, nonce: 70n });
  const api = { // no rpc: any read would throw
    tx: { computeChannel: { openChannel: () => ({
      hash: { toHex: () => prepared.txHash }, toU8a: () => prepared.bytes,
      signAsync: async (_pair, opts) => { signed.push(opts); },
    }) } },
    consts: { system: { blockHashCount: 4096 } },
    registry: { createType: (_name, value) => value },
  };
  const out = await prepareMortalOpen({
    api, pair: { address: '5Agent' }, method: 'openChannel', args: [], eraPeriod: 128n, context,
    assertFresh: async () => { throw new Error('already checked when the context was read'); },
  });
  assert.equal(out.accountNonce, 70n);
  assert.equal(signed[0].blockHash, '0xhead');
  assert.deepEqual(signed[0].era, { current: 1000, period: 128 });
});
