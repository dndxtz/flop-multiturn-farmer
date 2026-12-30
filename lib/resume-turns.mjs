// Resume-turn checkpoint support.
//
// A verified-prefix checkpoint used to resume straight to
// allowance/cooperative close. That protects the prefix, but every
// machine restart truncates the channel: observed 2026-12-24, a
// 40-turn ft4 channel died at turn 5 and settled only that prefix
// instead of continuing at turn 6.
//
// The SDK ChannelSession has no public resume constructor, and the
// Merkle accumulator cannot be rebuilt from finalRoot alone. So each
// verified turn now persists its transcript record in the journal
// checkpoint before the ack is posted. On resume we rebuild the
// accumulator from those records, prove it reproduces finalRoot and
// totalGn, then seed the pinned SDK session internals (exact SDK
// version is enforced by lib/sdk.mjs). Any mismatch falls back to
// the old allowance/close prefix path; resume-turns must never put
// the already-verified prefix at risk.

const HEX32 = /^0x[0-9a-f]{64}$/i;
const ZERO32 = '0x' + '00'.repeat(32);

function hexField(value) {
  if (!value) return null;
  if (typeof value === 'string') return HEX32.test(value) ? value.toLowerCase() : null;
  try {
    const bytes = Uint8Array.from(value);
    if (bytes.length !== 32) return null;
    return '0x' + [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch { return null; }
}

function bigintField(value) {
  try {
    const n = BigInt(String(value ?? ''));
    return n >= 0n ? n : null;
  } catch { return null; }
}

// Serialize one verified receipt (or an SDK session turn record) into
// the JSON-safe journal form. Returns null on any malformed field so
// callers can keep the old checkpoint shape instead of persisting a
// record resume would have to reject.
export function serializeTurnRecord(receipt) {
  if (!receipt) return null;
  const turnIndex = Math.floor(Number(receipt.turnIndex));
  const gN = bigintField(receipt.gN);
  const hIn = hexField(receipt.hIn);
  const hOut = hexField(receipt.hOut);
  const enclaveSig = receipt.enclaveSig
    ? (typeof receipt.enclaveSig === 'string'
      ? (/^0x[0-9a-f]{128}$/i.test(receipt.enclaveSig) ? receipt.enclaveSig.toLowerCase() : null)
      : (() => {
          try {
            const bytes = Uint8Array.from(receipt.enclaveSig);
            return bytes.length === 64
              ? '0x' + [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
              : null;
          } catch { return null; }
        })())
    : null;
  if (!Number.isInteger(turnIndex) || turnIndex < 0 || gN === null || gN <= 0n ||
      !hIn || !hOut || !enclaveSig) return null;
  return {
    leafVersion: receipt.leafVersion ?? null,
    turnIndex,
    hIn,
    hOut,
    gN: String(gN),
    decodePolicyHash: hexField(receipt.decodePolicyHash),
    hIds: hexField(receipt.hIds),
    toplocCommitmentHash: hexField(receipt.toplocCommitmentHash),
    minerRecvMs: receipt.minerRecvMs === undefined || receipt.minerRecvMs === null
      ? null : String(receipt.minerRecvMs),
    minerDoneMs: receipt.minerDoneMs === undefined || receipt.minerDoneMs === null
      ? null : String(receipt.minerDoneMs),
    latencyMs: receipt.latencyMs === undefined || receipt.latencyMs === null
      ? null : String(receipt.latencyMs),
    enclaveSig,
  };
}

// Validate a persisted record list against the checkpoint totals.
// Exact prefix only: indices 0..turnsOk-1 in order, Gn sum equal to
// totalGn. Anything else is not resumable.
export function normalizeTurnRecords(records, turnsOk, totalGn) {
  if (!Array.isArray(records) || records.length !== turnsOk) return null;
  const out = [];
  let sum = 0n;
  for (let i = 0; i < records.length; i++) {
    const rec = serializeTurnRecord(records[i]);
    if (!rec || rec.turnIndex !== i) return null;
    sum += BigInt(rec.gN);
    out.push(rec);
  }
  if (sum !== BigInt(totalGn)) return null;
  return out;
}

// Pure gate for attempting resume-turns. The pre-turn allowance/window
// brake still runs inside the turn loop; this only refuses cases that
// cannot possibly add a turn safely: no records, already at the turn
// ceiling, or remaining window inside the close margin plus a small
// buffer for one turn + close delivery.
export function resumeTurnDecision({
  checkpoint, effectiveMaxTurns, remainingBlocks, closeMarginBlocks,
  minBufferBlocks = 120,
} = {}) {
  if (checkpoint?.turnsDone) {
    return { resume: false, reason: 'checkpoint turns already completed (allowance/close only)' };
  }
  if (!checkpoint?.turnRecords?.length) {
    return { resume: false, reason: 'no persisted turn records (pre-fix checkpoint)' };
  }
  if (checkpoint.turnsOk >= effectiveMaxTurns) {
    return { resume: false, reason: `checkpoint already at turn ceiling ${effectiveMaxTurns}` };
  }
  const remaining = bigintField(remainingBlocks);
  const margin = bigintField(closeMarginBlocks) ?? 0n;
  if (remaining === null || remaining <= margin + BigInt(minBufferBlocks)) {
    return {
      resume: false,
      reason: `remaining window ${remaining} <= close margin ${margin} + buffer ${minBufferBlocks}`,
    };
  }
  return { resume: true, reason: `checkpoint ${checkpoint.turnsOk} turns, remaining ${remaining} blocks` };
}

// Seed a fresh SDK ChannelSession with the verified prefix. deps are
// the pinned SDK transcript internals + hex codecs, injected so this
// stays unit-testable. Throws on any inconsistency; the caller then
// falls back to allowance/close of the untouched prefix claim.
export function seedSessionFromCheckpoint(session, checkpoint, channelId, deps) {
  const { MerkleAccumulator, reconstructLeafVersioned, hexToU8a, u8aToHex } = deps;
  const records = normalizeTurnRecords(
    checkpoint?.turnRecords, checkpoint?.turnsOk, checkpoint?.totalGn);
  if (!records) throw new Error('checkpoint turn records do not match turnsOk/totalGn');
  const agent = session?.agent;
  if (!agent || !('accumulator' in agent) || !('nextTurn' in agent) ||
      !('aggregate' in agent) || !Array.isArray(session.turns)) {
    throw new Error('SDK session internals changed; cannot seed resume-turns');
  }
  const accumulator = new MerkleAccumulator();
  const prefixTurns = [];
  const decoded = records.map((rec) => {
    const turn = {
      leafVersion: rec.leafVersion,
      turnIndex: rec.turnIndex,
      hIn: hexToU8a(rec.hIn),
      hOut: hexToU8a(rec.hOut),
      gN: BigInt(rec.gN),
      decodePolicyHash: rec.decodePolicyHash ? hexToU8a(rec.decodePolicyHash) : undefined,
      hIds: rec.hIds ? hexToU8a(rec.hIds) : undefined,
      toplocCommitmentHash: rec.toplocCommitmentHash
        ? hexToU8a(rec.toplocCommitmentHash) : undefined,
      minerRecvMs: rec.minerRecvMs === null ? undefined : BigInt(rec.minerRecvMs),
      minerDoneMs: rec.minerDoneMs === null ? undefined : BigInt(rec.minerDoneMs),
      latencyMs: rec.latencyMs === null ? undefined : BigInt(rec.latencyMs),
      enclaveSig: hexToU8a(rec.enclaveSig),
    };
    const leaf = reconstructLeafVersioned(
      turn.leafVersion, channelId, turn.turnIndex, turn.hIn, turn.hOut, turn.gN,
      turn.decodePolicyHash ?? hexToU8a(ZERO32),
      turn.hIds ?? hexToU8a(ZERO32),
      turn.toplocCommitmentHash ?? hexToU8a(ZERO32),
      turn.minerRecvMs, turn.minerDoneMs, turn.latencyMs);
    if (!leaf || leaf.length !== 32) {
      throw new Error(`cannot reconstruct leaf for turn ${turn.turnIndex} (leafVersion=${turn.leafVersion})`);
    }
    accumulator.push(leaf);
    const minerRecvMs = turn.minerRecvMs ?? 0n;
    const minerDoneMs = turn.minerDoneMs ?? minerRecvMs;
    prefixTurns.push({
      turnIndex: turn.turnIndex,
      gN: turn.gN,
      leafHash: leaf,
      minerRecvMs,
      minerDoneMs,
      latencyMs: turn.latencyMs ?? (minerDoneMs >= minerRecvMs
        ? minerDoneMs - minerRecvMs : 0n),
    });
    return turn;
  });
  const root = u8aToHex(accumulator.root()).toLowerCase();
  if (root !== String(checkpoint.finalRoot).toLowerCase()) {
    throw new Error(`rebuilt accumulator root ${root} != checkpoint finalRoot ${checkpoint.finalRoot}`);
  }
  agent.accumulator = accumulator;
  agent.nextTurn = records.length;
  agent.aggregate = BigInt(checkpoint.totalGn);
  agent.turnsSinceAck = 0;
  agent.unackedLocal = 0n;
  agent.pendingAcks = [];
  session.turns.length = 0;
  session.turns.push(...decoded);
  session.lastCheckpoint = null;
  if (session.turnsVerified() !== records.length ||
      session.aggregateGn() !== BigInt(checkpoint.totalGn)) {
    throw new Error('seeded session totals do not match checkpoint');
  }
  return { turnsOk: records.length, totalGn: BigInt(checkpoint.totalGn), finalRoot: root, prefixTurns };
}


// Parse the miner host's MaxUnackedGn fence refusal. This is not a
// generic turn failure: the SDK documents that an honest laggy agent
// should re-ack outstanding turns (and a cumulative checkpoint), then
// retry. Live 2026-12-25: a restart after turn 1 checkpointed but
// before its ack reached ambitiouslabs truncated a 12-turn job to the
// 1-turn prefix because resume treated the fence as terminal.
export function maxUnackedFence(error) {
  const m = String(error?.message || error || '').match(
    /MaxUnackedGn fence breached:\s*unacked_gn=(\d+)\s*>\s*maxUnackedGn=(\d+)/i);
  if (!m) return null;
  return { unackedGn: BigInt(m[1]), maxUnackedGn: BigInt(m[2]) };
}

// Re-ack only the seeded suffix that can account for the miner's
// reported unacked Gn. Blindly re-acking every prefix turn on every
// resume is wrong: the miner host rejects a second ack with different
// agent timing as a conflicting ack, so a normal resume whose last ack
// already landed (w2 checkpoint 14 on 2026-12-25) must not re-ack at
// all. This runs only after an actual fence refusal. A conflicting-ack
// reply for a selected turn proves that turn was already acked, so it
// is skipped while older selected turns are still re-acked. The ack
// timing is honestly "now/now": original agent send/recv times are not
// persisted, so observed latency is zero and the SDK timing evaluator
// marks a long miner latency Ambiguous with the miner latency scored,
// rather than inventing original wall-clock times.
//
// The cumulative checkpoint is auxiliary once acks clear the fence:
// if posting it fails, the next verified turn's normal postAcks posts
// a newer cumulative checkpoint. Ack failure itself throws, and the
// caller falls back to settling the verified prefix.
export async function reackSeededPrefix({
  session, transport, channelId, prefixTurns, unackedGn,
  totalGn, payable, nowMs = BigInt(Date.now()), deps, log = () => {},
} = {}) {
  const { turnAckMessage, evaluateReceiptTiming } = deps || {};
  if (!Array.isArray(prefixTurns) || prefixTurns.length === 0) {
    throw new Error('no seeded prefix turns to re-ack');
  }
  const agent = session?.agent;
  if (!agent?.agentKey?.sign || !agent?.signCheckpoint ||
      !agent?.verifiedRoot || typeof transport?.recordAck !== 'function' ||
      typeof turnAckMessage !== 'function' ||
      typeof evaluateReceiptTiming !== 'function') {
    throw new Error('SDK session internals changed; cannot re-ack seeded prefix');
  }
  const target = unackedGn === undefined || unackedGn === null
    ? prefixTurns[prefixTurns.length - 1].gN : BigInt(unackedGn);
  const selected = [];
  let covered = 0n;
  for (let i = prefixTurns.length - 1; i >= 0 && covered < target; i--) {
    selected.unshift(prefixTurns[i]);
    covered += BigInt(prefixTurns[i].gN);
  }
  const acked = [];
  const alreadyAcked = [];
  for (const turn of selected) {
    const timing = evaluateReceiptTiming({
      minerRecvMs: BigInt(turn.minerRecvMs ?? 0n),
      minerDoneMs: BigInt(turn.minerDoneMs ?? turn.minerRecvMs ?? 0n),
      latencyMs: BigInt(turn.latencyMs ?? 0n),
    }, { agentSendMs: nowMs, agentRecvMs: nowMs });
    if (timing.status === 'Invalid') {
      throw new Error(`cannot re-ack turn ${turn.turnIndex}: timing ${timing.reason || 'invalid'}`);
    }
    const ack = {
      turnIndex: turn.turnIndex,
      leafHash: turn.leafHash,
      agentSendMs: nowMs,
      agentRecvMs: nowMs,
      timingStatus: timing.status,
      scoredLatencyMs: timing.scoredLatencyMs,
    };
    ack.agentSig = agent.agentKey.sign(turnAckMessage(
      channelId, ack.turnIndex, ack.leafHash,
      ack.agentSendMs, ack.agentRecvMs));
    try {
      await transport.recordAck(ack);
      acked.push(turn.turnIndex);
    } catch (e) {
      if (!/conflicting ack/i.test(String(e?.message || e))) throw e;
      alreadyAcked.push(turn.turnIndex);
    }
  }
  let checkpointPosted = false;
  if (typeof transport.recordCheckpoint === 'function') {
    try {
      const finalRoot = agent.verifiedRoot();
      const checkpoint = {
        finalRoot,
        aggregateGn: BigInt(totalGn),
        payable: BigInt(payable),
        throughTurn: prefixTurns[prefixTurns.length - 1].turnIndex,
        agentReceiptSig: agent.signCheckpoint(
          finalRoot, BigInt(totalGn), BigInt(payable)),
      };
      await transport.recordCheckpoint(checkpoint);
      session.lastCheckpoint = checkpoint;
      checkpointPosted = true;
    } catch (e) {
      log(`   [checkpoint] re-ack cleared fence but cumulative checkpoint post failed (${String(e?.message || e).slice(0, 120)}); next verified turn will post a newer checkpoint`);
    }
  }
  return { acked, alreadyAcked, checkpointPosted, coveredGn: covered };
}
