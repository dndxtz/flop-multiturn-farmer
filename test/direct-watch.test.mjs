import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRoomWatch, pushedReservations } from '../lib/direct-watch.mjs';

// Room when fewer than one reservation is still live at `block`.
const minerCapacity = (s) => ({ fits: s.reservations.every((r) => r.lapsesAt <= s.block) });
const planFor = (miner, c) => ({ ok: c.fits, voucherEstimate: miner === 'b' ? 2 : 1 });
const busyUntil = (n) => [{ channelId: '0x1', rateGnPerSec: 5n, lapsesAt: BigInt(n) }];

function fakeFeed() {
  const feed = { stopped: 0 };
  feed.api = {
    isConnected: true,
    query: { computeChannel: { minerCapacityReservations: {
      multi: async (_miners, cb) => { feed.push = cb; return () => feed.stopped++; },
    } } },
    rpc: { chain: { subscribeNewHeads: async (cb) => {
      feed.block = (number) => cb({ number });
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
