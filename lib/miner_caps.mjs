// Miner calibration verification (pre-sign, read-only).
//
// Announcement is not capacity (user rule 2026-12-23): a directory
// row / signed offer claiming a cap does not prove calibration is
// ACTIVE on-chain. Every serving-gate candidate is therefore checked
// against hwCalibration.benchmarkBurstCaps and its lease
// (acceptedAt + calibrationLeaseBlocks > head) before escrow can be
// signed, whether or not the directory carried cap_gflops. The
// on-chain cap overwrites the directory announcement; miners with
// no entry or an expired lease are marked calibrationActive=false
// and cap_gflops=null so every downstream gate rejects them.
// (History: 2026-12-23 the directory dropped cap_gflops entirely,
// which is how this enrichment started; verifying only missing caps
// left announced-but-inactive calibration unchecked.)
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { connectFlopApi } from '@flop-labs/sdk';
import { getConfig, SERVING_GATE, strictFiniteNumber } from './common.mjs';
import { connectVerifiedRpc } from './rpc.mjs';

export function minerCapCandidate(row, {
  maxEscrow = 1.18, minDuration = 1800, selfMiner = null,
  maxQueue = SERVING_GATE.maxQueue,
} = {}) {
  if (!row?.miner) return false;
  // Third-party only: our own agent address is never a candidate.
  if (selfMiner && String(row.miner) === String(selfMiner)) return false;
  if (!row.ready || row.gasPaused) return false;
  if (row.calibrationBlocked || row.calibration_blocked) return false;
  // Serving queue must be low enough to finish. The ceiling is
  // FLOP_SERVING_MAX_QUEUE via SERVING_GATE (default 12), kept in
  // sync with supervisor.py and minerServingGate so enrichment
  // cannot admit a miner the pre-sign gate then rejects (or the
  // reverse). waiting == 0, free >= 3 and utilisation <= 75% are
  // not loosened by the knob.
  if (!Number.isInteger(maxQueue) || maxQueue < 1 || maxQueue > 128) {
    return false;
  }
  const waiting = strictFiniteNumber(row.waiting);
  const inProgress = strictFiniteNumber(row.in_progress);
  const free = strictFiniteNumber(row.capacity_free_slots);
  if (!Number.isFinite(waiting) || !Number.isFinite(inProgress) ||
      !Number.isFinite(free) ||
      waiting < 0 || inProgress < 0 || free < 0) return false;
  if (waiting !== 0 || waiting + inProgress > maxQueue) return false;
  if (free < 3) return false;
  if (inProgress / Math.max(1, inProgress + free) > 0.75) return false;
  if (Number(row.maxDurationSeconds || 0) < minDuration) return false;
  const escrow = strictFiniteNumber(row.minEscrowFlop);
  return Number.isFinite(escrow) && escrow >= 0 && escrow <= maxEscrow;
}

// Stage trace on stderr (stdout carries the rows JSON). supervisor.py
// logs the tail when the child times out, so the last line names the
// step that hung. Hosts only: a custom RPC URL may embed an API key.
export function stageLogger(write = (line) => process.stderr.write(line)) {
  const started = Date.now();
  return (message) => write(`[stage +${Date.now() - started}ms] ${
    String(message).replace(/\b((?:wss?|https?):\/\/)[^\s;,]+/g, (url, scheme) => {
      try { return scheme + new URL(url).host; } catch { return `${scheme}?`; }
    })}\n`);
}

export async function enrichMinerCaps(rows, api, opts = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const candidates = list.filter((row) => minerCapCandidate(row, opts));
  if (!candidates.length || !api?.query?.hwCalibration?.benchmarkBurstCaps) return list;
  const query = api.query.hwCalibration.benchmarkBurstCaps;
  const addresses = candidates.map((row) => row.miner);
  const stage = opts.stage || (() => {});
  const done = (label) => (value) => { stage(`${label} ok`); return value; };
  stage(`query caps+head start candidates=${addresses.length}`);
  const [caps, head] = await Promise.all([
    (typeof query.multi === 'function'
      ? query.multi(addresses)
      : Promise.all(addresses.map((address) => query(address)))
    ).then(done('query caps')),
    api.rpc.chain.getHeader().then(done('query head')),
  ]);
  const headBlock = BigInt(head.number.toString());
  const lease = BigInt(api.consts.hwCalibration.calibrationLeaseBlocks.toString());
  const proofByMiner = new Map();
  candidates.forEach((row, i) => {
    const accepted = caps[i];
    if (!accepted?.isSome) {
      proofByMiner.set(row.miner, { calibrationActive: false });
      return;
    }
    const value = accepted.unwrap();
    const acceptedAt = BigInt(value.acceptedAt.toString());
    const leaseLeft = acceptedAt + lease - headBlock;
    const cap = Number(value.capGflopsPerSec.toString());
    if (leaseLeft <= 0n || !Number.isFinite(cap) || cap <= 0) {
      // Offered/announced but not active: expired lease or cap=0.
      proofByMiner.set(row.miner, {
        calibrationActive: false,
        calibrationLeaseLeftBlocks: Number(leaseLeft),
      });
      return;
    }
    proofByMiner.set(row.miner, {
      calibrationActive: true,
      calibrationLeaseLeftBlocks: Number(leaseLeft),
      cap_gflops: cap,
      capSource: 'onchain-benchmarkBurstCaps',
    });
  });
  return list.map((row) => {
    const proof = proofByMiner.get(row.miner);
    if (!proof) return row;
    // Inactive calibration must not keep an announced cap that a
    // downstream allowance gate could still pass on.
    return proof.calibrationActive
      ? { ...row, ...proof }
      : { ...row, ...proof, cap_gflops: null };
  });
}

// CLI for supervisor.py: stdin {"rows":[...],"maxEscrow":1.18,
// "minDuration":1800} -> stdout enriched rows JSON. Read-only chain
// queries; no passphrase, no transaction.
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const stage = stageLogger();
  stage('stdin read start');
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  const { api } = await connectVerifiedRpc(getConfig().rpcs, {
    timeoutMs: 12000,
    log: stage,
    // Same call as the connectVerifiedRpc default, plus the trace.
    connect: async (url, timeoutMs) => {
      stage(`connect start ${url}`);
      const connected = await connectFlopApi(url, undefined, { timeoutMs });
      stage(`connect ok, verify start ${url}`);
      return connected;
    },
  });
  stage('verify ok');
  try {
    const rows = await enrichMinerCaps(input.rows || [], api, {
      maxEscrow: Number(input.maxEscrow ?? 1.18),
      minDuration: Number(input.minDuration ?? 1800),
      selfMiner: input.selfMiner || null,
      stage,
      // Explicit payload wins so the supervisor's parsed value and
      // this filter stay identical even if the child env differs.
      ...(input.maxQueue === undefined ? {} : { maxQueue: input.maxQueue }),
    });
    process.stdout.write(JSON.stringify(rows));
    stage('stdout written');
  } finally {
    stage('disconnect start');
    await api.disconnect().catch(() => {});
    stage('disconnect ok, waiting for process exit');
  }
}
