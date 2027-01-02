import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRoomWatch, pushedReservations } from '../lib/direct-watch.mjs';

// Room when fewer than one reservation is still live at `block`.
const minerCapacity = (s) => ({ fits: s.reservations.every((r) => r.lapsesAt <= s.block) });
const planFor = (miner, c) => ({ ok: c.fits, voucherEstimate: miner === 'b' ? 2 : 1 });
const busyUntil = (n) => [{ channelId: '0x1', rateGnPerSec: 5n, lapsesAt: BigInt(n) }];

const raw = (list) => Object.assign([...list], { toHex: () => list.map((x) => `${x.lapsesAt}`).join() });
const settled = () => new Promise((resolve) => { setTimeout(resolve, 15); });

function fakeFeed() {
  const feed = { stopped: 0, reads: [], answer: null };
  feed.api = {
    isConnected: true,
    at: async (hash) => ({ query: { computeChannel: { minerCapacityReservations: {
      multi: async () => { feed.reads.push(hash); return (await feed.answer()).map(raw); },
    } } } }),
    query: { computeChannel: { minerCapacityReservations: {
      multi: async (_miners, cb) => { feed.push = (lists) => cb(lists.map(raw)); return () => feed.stopped++; },
    } } },
    rpc: { chain: { subscribeNewHeads: async (cb) => {
      feed.block = (number, hash = `h${number}`, parentHash = `h${number - 1}`) => cb({ number, hash, parentHash });
      return () => feed.stopped++;
    } } },
  };
  return feed;
}

test('room shows on the block whose successor frees it, best voucher first', async () => {
  const watch = createRoomWatch({ miners: ['a', 'b'], minerCapacity,
    states: new Map([['a', {}], ['b', {}]]) });
  const feed = fakeFeed();
  await watch.add(feed);
  feed.block(100);
  assert.equal(watch.rooms(planFor), null); // nothing pushed yet
  feed.push([busyUntil(102), busyUntil(102)]);
  assert.equal(watch.rooms(planFor), null);
  feed.block(101); // no new push needed: lapses are counted locally
  const found = watch.rooms(planFor);
  assert.equal(found.number, 101);
  assert.deepEqual(found.room.map((x) => x.miner), ['b', 'a']);
  assert.deepEqual(watch.rooms(planFor, ['a']).room.map((x) => x.miner), ['a']);
  watch.remove(feed);
  assert.equal(feed.stopped, 2);
  assert.equal(watch.rooms(planFor), null);
});

test('a node that is behind or disconnected offers nothing', async () => {
  const watch = createRoomWatch({ miners: ['a'], minerCapacity, states: new Map([['a', {}]]) });
  const [slow, fast] = [fakeFeed(), fakeFeed()];
  await watch.add(slow); await watch.add(fast);
  slow.push([busyUntil(50)]); slow.block(99);
  fast.push([busyUntil(900)]); fast.block(100); // already taken again
  assert.equal(watch.head(), 100);
  assert.equal(watch.rooms(planFor), null);
  fast.push([busyUntil(50)]);
  assert.equal(watch.rooms(planFor).feed, fast);
  fast.api.isConnected = false;
  assert.equal(watch.rooms(planFor), null);
});

test('a replaced block is read anew and its stale pushes stay out', async () => {
  const watch = createRoomWatch({ miners: ['a', 'b'], minerCapacity, states: new Map([['a', {}], ['b', {}]]) });
  const feed = fakeFeed();
  await watch.add(feed);
  feed.push([busyUntil(900), busyUntil(900)]);
  feed.block(100);
  feed.push([busyUntil(102), busyUntil(900)]); // a settle in a block that is then abandoned
  feed.block(101, 'orphan');
  assert.deepEqual(watch.rooms(planFor).room.map((x) => x.miner), ['a']);
  let release;
  feed.answer = () => new Promise((resolve) => { release = () => resolve([busyUntil(900), busyUntil(900)]); });
  feed.block(101, 'h101'); // same height, other block: no push follows
  await settled();
  assert.deepEqual(feed.reads, ['h101']);
  assert.equal(watch.rooms(planFor), null);
  // Pushed during the read: b is news, a is the cached stale value.
  feed.push([busyUntil(102), busyUntil(103)]);
  release();
  await settled();
  feed.block(102);
  assert.deepEqual(watch.rooms(planFor).room.map((x) => x.miner), ['b']);
  assert.equal(feed.reads.length, 1); // a normal block reads nothing
});

test('many miners emptied at once is a bad read, one is room', async () => {
  const miners = ['a', 'b', 'c', 'd'];
  const watch = createRoomWatch({ miners, minerCapacity, retryMs: 1, states: new Map(miners.map((m) => [m, {}])) });
  const feed = fakeFeed();
  await watch.add(feed);
  feed.block(100);
  const busy = miners.map(() => busyUntil(900));
  feed.push(busy);
  const answers = [[[], [], [], []], busy]; // the read can be bad as well
  feed.answer = async () => answers.shift();
  feed.push([[], [], [], []]);
  assert.equal(watch.rooms(planFor), null);
  await settled();
  assert.equal(feed.reads.length, 2);
  assert.equal(watch.rooms(planFor), null);
  feed.push(busy);
  feed.push([[], ...busy.slice(1)]);
  assert.deepEqual(watch.rooms(planFor).room.map((x) => x.miner), ['a']);
});

test('a feed removed while it is being added leaves no subscription', async () => {
  for (const stage of ['storage', 'heads']) {
    const watch = createRoomWatch({ miners: ['a'], minerCapacity, states: new Map([['a', {}]]) });
    const feed = fakeFeed();
    const [owner, name] = stage === 'storage'
      ? [feed.api.query.computeChannel.minerCapacityReservations, 'multi']
      : [feed.api.rpc.chain, 'subscribeNewHeads'];
    const subscribe = owner[name];
    let started = 0;
    let arrive;
    const arrival = new Promise((resolve) => { arrive = resolve; });
    owner[name] = async (...args) => { started++; await arrival; return subscribe(...args); };
    const adding = watch.add(feed);
    await settled();
    assert.equal(started, 1, stage);
    watch.remove(feed);
    arrive();
    await adding;
    // The heads are never subscribed when the storage leg was already late.
    assert.equal(feed.stopped, stage === 'storage' ? 1 : 2, stage);
    assert.equal(feed.block === undefined, stage === 'storage', stage);
  }
});

test('pushedReservations reads both storage layouts', () => {
  const item = { channelId: '0x1', rateGnPerSec: 5, lapsesAt: 9 };
  assert.deepEqual(pushedReservations([item], 'list'), { reservations: busyUntil(9) });
  const ledger = { pendingReleaseBlock: 7, pendingReleaseRate: 3,
    expiries: [{ rateGnPerSec: 5, lapsesAt: 9 }] };
  const out = pushedReservations({ isSome: true, unwrap: () => ledger }, 'ledger');
  assert.equal(out.reservations[0].lapsesAt, 9n);
  assert.deepEqual(out.pendingRelease, { block: 7n, rateGnPerSec: 3n });
  assert.deepEqual(pushedReservations({ isSome: false }, 'ledger').reservations, []);
});
