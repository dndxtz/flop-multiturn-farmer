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

// `states` maps a miner to its last full capacity state (cap, rate, lease;
// these change rarely and the caller refreshes them).
export function createRoomWatch({ miners, states, minerCapacity }) {
  let best = 0;
  const feeds = new Map();
  return {
    head: () => best,
    async add(feed) {
      const entry = { feed, number: 0, ledgers: new Map(), stops: [] };
      feeds.set(feed, entry);
      const query = feed.api.query.computeChannel;
      const layout = query.minerCapacityLedger ? 'ledger' : 'list';
      const storage = query.minerCapacityLedger || query.minerCapacityReservations;
      entry.stops.push(await storage.multi(miners, (values) => {
        values.forEach((raw, i) => entry.ledgers.set(miners[i], pushedReservations(raw, layout)));
      }));
      entry.stops.push(await feed.api.rpc.chain.subscribeNewHeads((header) => {
        const number = Number(header.number.toString());
        if (number > entry.number) entry.number = number;
        if (number > best) best = number;
      }));
    },
    remove(feed) {
      for (const stop of feeds.get(feed)?.stops || []) { try { stop(); } catch { /* connection gone */ } }
      feeds.delete(feed);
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
