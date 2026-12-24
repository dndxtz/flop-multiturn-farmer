import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { wrapAckTransport, isTransientAckError } from '../lib/ack-retry.mjs';

const noSleep = async () => {};

test('ack retry: transient 502 twice then success, same ack payload', async () => {
  let calls = 0; const seen = [];
  const transport = { recordAck: async (ack) => {
    calls++; seen.push(ack);
    if (calls < 3) throw new Error('https://miner/session/ack → 502 Bad Gateway');
  } };
  wrapAckTransport(transport, { sleep: noSleep });
  const ack = { turnIndex: 7, leafHash: new Uint8Array([1]) };
  await transport.recordAck(ack);
  assert.equal(calls, 3);
  assert.ok(seen.every((a) => a === ack));
});

test('ack retry: miner decision 409/401 never retries', async () => {
  for (const status of [400, 401, 409]) {
    let calls = 0;
    const transport = { recordAck: async () => { calls++; throw new Error(`https://miner/session/ack → ${status} no`); } };
    wrapAckTransport(transport, { sleep: noSleep });
    await assert.rejects(transport.recordAck({}), new RegExp(String(status)));
    assert.equal(calls, 1);
  }
});

test('ack retry: checkpoint fetch-failed retries, exhaustion throws last', async () => {
  let calls = 0;
  const transport = { recordCheckpoint: async () => { calls++; throw new Error('fetch failed'); } };
  wrapAckTransport(transport, { attempts: 3, sleep: noSleep });
  await assert.rejects(transport.recordCheckpoint({}), /fetch failed/);
  assert.equal(calls, 3);
});

test('ack retry: missing transport methods are left alone', async () => {
  const transport = {};
  assert.equal(wrapAckTransport(transport, { sleep: noSleep }), transport);
  assert.equal(transport.recordAck, undefined);
  assert.equal(isTransientAckError(new Error('x → 503')), true);
  assert.equal(isTransientAckError(new Error('x → 409')), false);
});

test('spend wires ack retry around the session transport', () => {
  const spend = fs.readFileSync(new URL('../spend_multiturn.mjs', import.meta.url), 'utf8');
  assert.match(spend, /wrapAckTransport\(rt\.transport\(channelId, key, remainingBlocks\)/);
});
