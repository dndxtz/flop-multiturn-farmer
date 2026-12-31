import test from 'node:test';
import assert from 'node:assert/strict';
import { listUnresolvedChannels } from '../lib/recover-channels.mjs';

const quiet = { sleep: async () => {}, log: () => {} };
const row = (n, status) => ({ channelId: `0x${n.toString(16).padStart(64, '0')}`, status });

function reader(rows, { fail = () => false, pagination = true } = {}) {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    if (fail(urls.length, url)) return { json: async () => ({ error: 'busy' }) };
    const q = new URL(url).searchParams;
    const [limit, offset] = [Number(q.get('limit')), Number(q.get('offset'))];
    return { json: async () => ({
      data: rows.slice(offset, offset + limit),
      ...(pagination ? { pagination: { hasMore: offset + limit < rows.length } } : {}),
    }) };
  };
  return { urls, fetchImpl };
}

// 199 channels, newest first: one settling on page 1, 38 open at the end.
const history = Array.from({ length: 199 }, (_, i) =>
  row(i + 1, i === 0 ? 'settling' : i >= 161 ? 'open' : 'settled'));

test('old open channels beyond the first page are listed', async () => {
  for (const pagination of [true, false]) {
    const r = reader(history, { pagination });
    const got = await listUnresolvedChannels('A', ['https://r'], { ...quiet, fetchImpl: r.fetchImpl });
    assert.equal(got.channels.length, 39);
    assert.equal(got.complete, true);
    assert.equal(r.urls.length, 4);
  }
});

test('a failed page is retried on the next reader without losing rows', async () => {
  const r = reader(history, { fail: (n) => n === 2 });
  const got = await listUnresolvedChannels('A', ['https://a', 'https://b'], { ...quiet, fetchImpl: r.fetchImpl });
  assert.equal(got.channels.length, 39);
  assert.ok(r.urls[2].startsWith('https://b') && r.urls[2].endsWith('offset=50'));
});

test('reader failures are bounded and keep what was read', async () => {
  const part = reader(history, { fail: (n, url) => !url.endsWith('offset=0') });
  const got = await listUnresolvedChannels('A', ['https://r'], { ...quiet, fetchImpl: part.fetchImpl });
  assert.deepEqual([got.channels.length, got.pages, got.complete], [1, 1, false]);
  assert.equal(part.urls.length, 6);
  const down = reader(history, { fail: () => true });
  const none = await listUnresolvedChannels('A', ['https://r'], { ...quiet, fetchImpl: down.fetchImpl });
  assert.deepEqual([none.channels.length, none.pages, none.complete], [0, 0, false]);
  assert.equal(down.urls.length, 5);
});

test('a reader that ignores the offset cannot loop forever', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return { json: async () => ({ data: history.slice(0, 50) }) }; };
  const got = await listUnresolvedChannels('A', ['https://r'], { ...quiet, fetchImpl });
  assert.equal(calls, 2);
  assert.equal(got.channels.length, 1);
});
