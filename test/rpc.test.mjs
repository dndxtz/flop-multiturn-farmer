import assert from 'node:assert/strict';
import test from 'node:test';
import {
  connectVerifiedRpc, DEFAULT_RPC_URLS, rpcUrlsForScheme,
  TESTNET_GENESIS, verifyRpcApi,
} from '../lib/rpc.mjs';

function fakeApi({
  genesis = TESTNET_GENESIS, best = 100, finalized = 99,
} = {}) {
  return {
    disconnected: false,
    rpc: {
      system: { chain: async () => ({ toString: () => 'FLOP Testnet' }) },
      chain: {
        getBlockHash: async () => ({ toHex: () => genesis }),
        getFinalizedHead: async () => '0xfinalized',
        getHeader: async (hash) => ({
          number: { toString: () => String(hash ? finalized : best) },
        }),
      },
    },
    async disconnect() { this.disconnected = true; },
  };
}

test('default RPC profile has independent WSS and HTTPS providers', () => {
  assert.deepEqual(rpcUrlsForScheme(DEFAULT_RPC_URLS, 'wss'), [
    'wss://testnet.flop.network',
    'wss://flop-testnet-rpc.publicnode.com',
    'wss://flop-testnet-rpc.rubynodes.io',
  ]);
  assert.deepEqual(rpcUrlsForScheme(DEFAULT_RPC_URLS, 'https'), [
    'https://testnet.flop.network',
    'https://flop-testnet-rpc.publicnode.com',
    'https://flop-testnet-rpc.rubynodes.io',
  ]);
});

test('RPC failover skips down and wrong-chain backups', async () => {
  const calls = [];
  const connected = await connectVerifiedRpc([
    'wss://primary.example',
    'wss://wrong.example',
    'wss://backup.example',
  ], {
    connect: async (url) => {
      calls.push(url);
      if (url.includes('primary')) throw new Error('1006');
      if (url.includes('wrong')) {
        return fakeApi({ genesis: `0x${'01'.repeat(32)}` });
      }
      return fakeApi();
    },
  });
  assert.equal(connected.url, 'wss://backup.example');
  assert.equal(connected.lag, 1);
  assert.deepEqual(calls, [
    'wss://primary.example',
    'wss://wrong.example',
    'wss://backup.example',
  ]);
});

test('primary genesis mismatch stops instead of trusting backups', async () => {
  let calls = 0;
  await assert.rejects(
    connectVerifiedRpc(['wss://primary.example', 'wss://backup.example'], {
      connect: async () => {
        calls++;
        return fakeApi({ genesis: `0x${'02'.repeat(32)}` });
      },
    }),
    /genesis mismatch/);
  assert.equal(calls, 1);
});

test('stale finalized provider is skipped', async () => {
  const connected = await connectVerifiedRpc([
    'https://stale.example',
    'https://fresh.example',
  ], {
    maxFinalizedLag: 64,
    connect: async (url) => url.includes('stale')
      ? fakeApi({ best: 1000, finalized: 900 })
      : fakeApi({ best: 1000, finalized: 999 }),
  });
  assert.equal(connected.url, 'https://fresh.example');
});

test('finalized head one block ahead of best is a race, not stale', async () => {
  // Load-balanced providers can answer best/finalized from nodes
  // one block apart (lag=-1); that must not reject the provider.
  const proof = await verifyRpcApi(
    fakeApi({ best: 100, finalized: 101 }), 'https://lb.example');
  assert.equal(proof.lag, 0);
  assert.equal(proof.best, 100);
  assert.equal(proof.finalized, 101);
  // A finalized head far ahead of best is an inconsistent
  // provider and still fails closed.
  await assert.rejects(
    verifyRpcApi(fakeApi({ best: 100, finalized: 1000 }),
      'https://lb.example'),
    /finalized lag -900 blocks exceeds 64/);
});

test('single wss RPC derives HTTPS counterpart and vice versa', () => {
  assert.deepEqual(
    rpcUrlsForScheme(['wss://only.example'], 'https'),
    ['https://only.example']);
  assert.deepEqual(
    rpcUrlsForScheme(['https://only.example'], 'wss'),
    ['wss://only.example']);
  assert.deepEqual(
    rpcUrlsForScheme(
      ['wss://a.example', 'https://b.example'], 'https'),
    ['https://b.example']);
});
