// Miner directory cap enrichment.
//
// 2026-12-23 the flopmesh directory changed schema live: 463 miners,
// cap_gflops removed from every row, many cheap miners (minEscrow
// 0.10-1.18, duration 2400/3600) that the cap gate rejected solely
// because the directory no longer carried the cap. The authoritative
// cap is on-chain hwCalibration.benchmarkBurstCaps (the same source
// minerCalibrated() and channel snapshotCap derive from), so enrich
// only the rows that could pass the gate (escrow/duration/free-slot
// prefilter) instead of querying every miner in the directory.
import { connectFlopApi } from '@flop-labs/sdk';

export function minerCapCandidate(row, { maxEscrow = 1.18, minDuration = 1800 } = {}) {
  if (!row?.miner || row.cap_gflops != null) return false;
  if (!row.ready || row.gasPaused) return false;
  if (Number(row.capacity_free_slots || 0) < 2) return false;
  if (Number(row.waiting || 0) !== 0) return false;
  if (Number(row.maxDurationSeconds || 0) < minDuration) return false;
  const escrow = Number(row.minEscrowFlop);
  return Number.isFinite(escrow) && escrow >= 0 && escrow <= maxEscrow;
}

export async function enrichMinerCaps(rows, api, opts = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const candidates = list.filter((row) => minerCapCandidate(row, opts));
  if (!candidates.length || !api?.query?.hwCalibration?.benchmarkBurstCaps) return list;
  const query = api.query.hwCalibration.benchmarkBurstCaps;
  const addresses = candidates.map((row) => row.miner);
  const [caps, head] = await Promise.all([
    typeof query.multi === 'function'
      ? query.multi(addresses)
      : Promise.all(addresses.map((address) => query(address))),
    api.rpc.chain.getHeader(),
  ]);
  const headBlock = BigInt(head.number.toString());
  const lease = BigInt(api.consts.hwCalibration.calibrationLeaseBlocks.toString());
  const capByMiner = new Map();
  candidates.forEach((row, i) => {
    const accepted = caps[i];
    if (!accepted?.isSome) return;
    const value = accepted.unwrap();
    const acceptedAt = BigInt(value.acceptedAt.toString());
    if (headBlock >= acceptedAt + lease) return; // expired calibration
    const cap = Number(value.capGflopsPerSec.toString());
    if (Number.isFinite(cap) && cap > 0) capByMiner.set(row.miner, cap);
  });
  return list.map((row) => (capByMiner.has(row.miner)
    ? { ...row, cap_gflops: capByMiner.get(row.miner), capSource: 'onchain-benchmarkBurstCaps' }
    : row));
}

// CLI for supervisor.py: stdin {"rows":[...],"maxEscrow":1.18,
// "minDuration":1800} -> stdout enriched rows JSON. Read-only chain
// queries; no passphrase, no transaction.
if (import.meta.url === `file://${process.argv[1]}`) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  const api = await connectFlopApi('https://testnet.flop.network', undefined, { timeoutMs: 12000 });
  try {
    const rows = await enrichMinerCaps(input.rows || [], api, {
      maxEscrow: Number(input.maxEscrow ?? 1.18),
      minDuration: Number(input.minDuration ?? 1800),
    });
    process.stdout.write(JSON.stringify(rows));
  } finally {
    await api.disconnect().catch(() => {});
  }
}
