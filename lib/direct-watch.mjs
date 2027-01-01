// Watching miners for room without asking a node about every block.
//
// Room appears when another channel settles in block N, and someone takes
// it in block N+1: five of five rooms on 2027-01-01. Reading capacity
// after each new block cost 0.2-0.5 s, so our opens landed in N+2 or
// later and lost at any tip. Here every node pushes the miners'
// reservations as they change, and room is computed locally on each new block.

// A pushed capacity value in the shape the SDK's minerCapacity() takes.
// The runtime stores either a plain reservation list or a ledger.
export function pushedReservations(raw, layout) {
  const big = (value) => BigInt(value.toString());
  const entry = (item) => ({
    channelId: item.channelId ? item.channelId.toString() : `0x${'00'.repeat(32)}`,
    rateGnPerSec: big(item.rateGnPerSec), lapsesAt: big(item.lapsesAt),
  });
  if (layout !== 'ledger') return { reservations: [...raw].map(entry) };
  if (!raw.isSome) return { reservations: [], pendingRelease: undefined };
  const ledger = raw.unwrap();
  const pendingRate = big(ledger.pendingReleaseRate);
  return {
    reservations: [...ledger.expiries].map(entry),
    pendingRelease: pendingRate > 0n
      ? { block: big(ledger.pendingReleaseBlock), rateGnPerSec: pendingRate } : undefined,
  };
}

// A settle frees one reservation. More miners than this losing all of theirs
// at once is a bad read, not room.
const MAX_EMPTIED = 2;

// `states` maps a miner to its last full capacity state (cap, rate, lease;
// these change rarely and the caller refreshes them).
export function createRoomWatch({ miners, states, minerCapacity, retryMs = 250 }) {
  let best = 0;
  const feeds = new Map();
  const isLedger = (query) => !!query.minerCapacityLedger;
  const storageOf = (query) => query.minerCapacityLedger || query.minerCapacityReservations;
  const emptiedCount = (next, before) => [...next].filter(([miner, ledger]) =>
    !ledger.reservations.length && before.get(miner)?.reservations?.length).length;

  // A node pushes what a new block changed, never what an abandoned block
  // had changed: after a reorg the old value stays, in the client library's
  // cache too, and shows room nobody has. 14 of 24 lost opens on 2027-01-01
  // were sent for such room. So read the values anew at the block that
  // replaced it. Until they arrive the node offers nothing.
  async function reread(entry) {
    const turn = entry.turn = (entry.turn || 0) + 1;
    const current = () => entry.turn === turn && feeds.get(entry.feed) === entry;
    entry.ledgers = new Map();
    entry.changed = new Map(); // pushed while the read is under way
    while (current()) {
      try {
        const at = await entry.feed.api.at(entry.hash);
        const query = at.query.computeChannel;
        const values = await storageOf(query).multi(miners);
        if (!current()) return;
        const next = new Map(values.map((raw, i) =>
          [miners[i], pushedReservations(raw, isLedger(query) ? 'ledger' : 'list')]));
        if (emptiedCount(next, entry.good || states) <= MAX_EMPTIED) {
          for (const [miner, ledger] of entry.changed) next.set(miner, ledger);
          entry.changed = null;
          entry.ledgers = entry.good = next;
          return;
        }
      } catch { /* node busy or gone; try again */ }
      await new Promise((resolve) => { setTimeout(resolve, retryMs); });
    }
  }

  function takePush(entry, values, layout) {
    // Only what differs from the previous push is news; the rest can be
    // the cached values of an abandoned block.
    const next = new Map();
    values.forEach((raw, i) => {
      const hex = raw.toHex();
      if (entry.pushed[i] !== hex) next.set(miners[i], pushedReservations(raw, layout));
      entry.pushed[i] = hex;
    });
    if (emptiedCount(next, entry.good || states) > MAX_EMPTIED) {
      if (entry.hash) reread(entry); else entry.pushed = [];
      return;
    }
    const target = entry.changed || entry.ledgers;
    for (const [miner, ledger] of next) target.set(miner, ledger);
    if (!entry.changed && entry.ledgers.size === miners.length) entry.good = new Map(entry.ledgers);
  }

  return {
    head: () => best,
    async add(feed) {
      const entry = { feed, number: 0, hash: null, ledgers: new Map(), changed: null, good: null, pushed: [], stops: [] };
      feeds.set(feed, entry);
      const query = feed.api.query.computeChannel;
      const layout = isLedger(query) ? 'ledger' : 'list';
      // remove() can run while a subscription is being set up. It cannot stop
      // what it does not have yet, so that one is stopped here on arrival.
      const removed = () => feeds.get(feed) !== entry;
      const stopStorage = await storageOf(query).multi(miners, (values) => takePush(entry, values, layout));
      if (removed()) { try { stopStorage(); } catch { /* connection gone */ } return; }
      entry.stops.push(stopStorage);
      const stopHeads = await feed.api.rpc.chain.subscribeNewHeads((header) => {
        const number = Number(header.number.toString());
        const hash = header.hash.toString();
        if (hash === entry.hash) return;
        const replaced = entry.hash !== null
          && (number !== entry.number + 1 || header.parentHash.toString() !== entry.hash);
        entry.number = number;
        entry.hash = hash;
        if (number > best) best = number;
        if (replaced) reread(entry);
      });
      if (removed()) { try { stopHeads(); } catch { /* connection gone */ } return; }
      entry.stops.push(stopHeads);
    },
    remove(feed) {
      const entry = feeds.get(feed);
      feeds.delete(feed);
      for (const stop of entry?.stops || []) {
        try { stop(); } catch { /* connection gone */ }
      }
    },
    // Miners with room in the next block, by a node that has the newest
    // one. A node that is behind would offer room already taken.
    rooms(planFor, among = miners) {
      for (const { feed, number, ledgers } of feeds.values()) {
        if (!best || number < best || !feed.api.isConnected) continue;
        const room = [];
        for (const miner of among) {
          const state = states.get(miner);
          const ledger = ledgers.get(miner);
          if (!state || !ledger) continue;
          const plan = planFor(miner, minerCapacity({ ...state, ...ledger, block: BigInt(number) + 1n }));
          if (plan.ok) room.push({ miner, plan });
        }
        if (room.length) {
          room.sort((a, b) => b.plan.voucherEstimate - a.plan.voucherEstimate);
          return { feed, number, room };
        }
      }
      return null;
    },
  };
}
