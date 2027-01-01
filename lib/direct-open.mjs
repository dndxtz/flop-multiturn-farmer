// Direct (bare) compute-channel opens: computeChannel.openChannel.
//
// No miner offer and no forceAck: the runtime opens the channel at once
// if the miner has capacity for its reservation rate, for at most
// maxUnconsentedSessionBlocks. In return the escrow must cover
//   rate x maxDuration x unconsentedReservationTariff
// (same floor as SDK LongSession). Evidence 2026-12-31: of 140 such
// channels over 10,000 blocks, 111 settled, median 4.63 vouchers;
// all 10 of up to 5,000 blocks timed out. maxDuration is in BLOCKS.
import { gnPerTurnEstimate, strictFiniteNumber } from './common.mjs';

const VOUCHER_PER_GN = 2e-8;

export function directOpenConstants(api) {
  const consts = api?.consts?.computeChannel;
  const read = (name) => {
    const value = consts?.[name];
    if (value === undefined || value === null) {
      throw new Error(`runtime has no ${name}; direct open unavailable`);
    }
    return BigInt(value.toString());
  };
  return {
    tariff: read('unconsentedReservationTariff'),
    maxBlocks: read('maxUnconsentedSessionBlocks'),
    maxSettlementTurns: Number(read('maxSettlementTurns')),
  };
}

// Longest window the locked escrow pays for, within the requested and
// runtime limits. Returns { ok, reason?, ...plan }.
export function directOpenPlan({
  capacity, constants, escrowRaw, maxDuration, minDuration, turns,
  closeMarginBlocks = 0, minVoucherEstimate = 0, model = null, promptTokens = 0,
}) {
  const no = (reason) => ({ ok: false, reason });
  if (!capacity?.fits) return no(`capacity ${capacity?.reason || 'unavailable'}`);
  const rate = BigInt(capacity.rate);
  const { tariff, maxBlocks, maxSettlementTurns } = constants;
  if (rate <= 0n || tariff <= 0n) return no('direct-open floor is not positive');
  if (!(escrowRaw > 0n) || !(maxDuration > 0)) return no('no escrow or duration');
  const perBlock = rate * tariff;
  let blocks = escrowRaw / perBlock;
  for (const limit of [BigInt(Math.floor(maxDuration)), maxBlocks]) {
    if (limit < blocks) blocks = limit;
  }
  if (blocks < BigInt(Math.ceil(minDuration || 1))) {
    return no(`escrow covers ${blocks} blocks at rate ${rate}, below minimum ${minDuration}`);
  }
  const maxTurns = Math.min(Math.floor(turns), maxSettlementTurns);
  const allowanceGn = Number(rate) * Math.max(0, Number(blocks) - closeMarginBlocks);
  const turnGn = gnPerTurnEstimate(model, promptTokens) * maxTurns;
  if (!(turnGn > 0)) return no(`no Gn estimate for model ${model}`);
  const voucherEstimate = Math.min(
    Math.min(allowanceGn, turnGn) * VOUCHER_PER_GN, Number(escrowRaw) / 1e18);
  if (voucherEstimate < minVoucherEstimate) {
    return no(`voucher estimate ${voucherEstimate.toFixed(3)} < ${minVoucherEstimate}`);
  }
  return {
    ok: true, blocks: Number(blocks), maxTurns, rate,
    floorRaw: perBlock * blocks, voucherEstimate,
  };
}

// Directory facts that still bind a direct open. Queue and slot counts
// do not: on-chain capacity decides those.
export function directRowGate(row, { selfMiner = null, escrow }) {
  if (!row?.miner) return 'not in directory';
  if (selfMiner && row.miner === selfMiner) return 'own miner';
  if (row.ready !== true) return 'not ready';
  if (row.gasPaused) return 'gasPaused';
  if (row.waiting !== null && row.waiting !== undefined &&
      strictFiniteNumber(row.waiting) !== 0) return `waiting=${row.waiting}`;
  const minEscrow = strictFiniteNumber(row.minEscrowFlop);
  if (!(minEscrow >= 0)) return 'minEscrow unknown';
  if (minEscrow > escrow) return `minEscrow ${minEscrow} > ${escrow}`;
  return null;
}

// A bare open names the enclave key itself, and nothing on-chain checks
// it against the miner. The endpoint's own claim is not enough, so the
// key must also be the one on open channels other agents hold with
// this miner. Throws unless `minAgents` distinct agents agree and none
// of the sampled channels differs.
export async function corroborateEnclaveKey({
  api, miner, enclaveKeyHex, channels, selfAddress = null, minAgents = 2, sample = 8,
}) {
  const wanted = String(enclaveKeyHex).toLowerCase();
  const agents = new Set();
  const seen = new Set();
  const picked = (channels || []).filter((row) => {
    const fresh = row?.status === 'open' && row.miner === miner &&
      row.agent !== selfAddress && !seen.has(row.agent);
    if (fresh) seen.add(row.agent);
    return fresh;
  }).slice(0, sample);
  const read = await Promise.all(picked.map((row) =>
    api.query.computeChannel.channels(row.channelId)));
  read.forEach((raw, i) => {
    if (!raw?.isSome) return;
    const channel = raw.unwrap();
    if (channel.miner.toString() !== miner) return;
    if (channel.enclaveKey.toHex().toLowerCase() !== wanted) {
      throw new Error('enclave key differs from the key on other open channels of this miner');
    }
    agents.add(picked[i].agent);
  });
  if (agents.size < minAgents) {
    throw new Error(`enclave key corroborated by ${agents.size} other agents, need ${minAgents}`);
  }
  return agents.size;
}

// What the SDK proof check must hold the endpoint to. The names in the
// identity come from the signed proof itself; everything that decides
// what we pay for must equal the registry identity we resolved.
export function directProofExpectation({
  proof, identity, genesisHash, account, minerAddress, hexToU8a, u8aEq,
}) {
  const bytes = (value, name) => {
    const hex = String(value || '').replace(/^0x/, '');
    if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error(`info proof has no valid ${name}`);
    return hexToU8a(`0x${hex}`);
  };
  const wire = proof?.model_identity || {};
  const modelIdentity = {
    requestedSlug: wire.requested_slug, registryModel: wire.registry_model,
    registryVersion: wire.registry_version, backendModelName: wire.backend_model_name,
    precision: wire.precision,
    modelHash: bytes(wire.model_hash, 'model hash'),
    decodePolicyHash: bytes(wire.decode_policy_hash, 'decode policy'),
    measuredRoot: bytes(wire.measured_root, 'measured root'),
  };
  if (modelIdentity.precision !== identity.precision ||
      ['modelHash', 'decodePolicyHash', 'measuredRoot'].some(
        (name) => !u8aEq(modelIdentity[name], identity[name]))) {
    throw new Error('info proof model identity differs from the registry identity');
  }
  return {
    genesisHash, account, minerAddress, modelIdentity,
    enclaveKey: bytes(proof.enclave_key, 'enclave key'),
  };
}

// Read-only view of `api` pinned to `block` that folds single-key
// storage reads made in the same tick into one .multi() query. The SDK
// reads about five keys per miner; hundreds of miners one by one hit
// the public RPC's rate limit (-32999, live 2026-12-31), which the
// farmer's own transactions share.
export function batchedStorageApi(api, block) {
  const entry = (storage) => {
    let pending = null;
    return (key) => new Promise((resolve, reject) => {
      if (!pending) {
        const batch = pending = [];
        setTimeout(() => {
          pending = null;
          Promise.resolve().then(() => storage.multi(batch.map((item) => item.key)))
            .then((values) => batch.forEach((item, i) => item.resolve(values[i])))
            .catch((error) => batch.forEach((item) => item.reject(error)));
        }, 0);
      }
      pending.push({ key, resolve, reject });
    });
  };
  const lazy = (target, wrap) => {
    const seen = new Map();
    return new Proxy({}, { get: (_, name) => {
      if (!seen.has(name)) seen.set(name, target?.[name] === undefined ? undefined : wrap(target[name]));
      return seen.get(name);
    } });
  };
  let at;
  let header;
  return {
    query: api.query,
    consts: api.consts,
    rpc: { chain: {
      getFinalizedHead: async () => block, // the SDK's default read block
      getHeader: () => (header ??= api.rpc.chain.getHeader(block)),
    } },
    at: () => (at ??= api.at(block).then((pinned) => ({
      consts: pinned.consts,
      query: lazy(pinned.query, (pallet) => lazy(pallet, entry)),
    }))),
  };
}

// Capacity as the NEXT block will see it, the earliest one an open signed
// now can land in: reservations that lapse there already count as free.
export function nextBlockCapacity(state, minerCapacity) {
  return state && minerCapacity({ ...state, block: state.block + 1n });
}

// Plans that could open right after block `head`. Reads every miner in
// one batch; an unreadable miner is simply not offered this round.
export async function findRoom({ api, head, miners, readCapacity, planFor }) {
  const pinned = batchedStorageApi(api, head);
  const plans = await Promise.all(miners.map(async (miner) => {
    try { return { miner, plan: planFor(miner, await readCapacity(pinned, miner)) }; }
    catch (e) { return { miner, plan: { ok: false, reason: `read failed: ${String(e?.message || e).slice(0, 80)}` } }; }
  }));
  return {
    room: plans.filter((x) => x.plan.ok).sort((x, y) => y.plan.voucherEstimate - x.plan.voucherEstimate),
    rejected: plans.filter((x) => !x.plan.ok),
  };
}

// Tips (FLOP) on openChannel calls in the last few blocks.
export async function recentDirectTips(api, blocks = 12) {
  const tips = [];
  let hash = await api.rpc.chain.getBlockHash();
  for (let i = 0; i < blocks; i++) {
    const { block } = await api.rpc.chain.getBlock(hash);
    for (const ex of block.extrinsics) {
      if (ex.isSigned && ex.method.section === 'computeChannel' && ex.method.method === 'openChannel') {
        tips.push(Number(ex.tip.toString()) / 1e18);
      }
    }
    hash = block.header.parentHash;
  }
  return tips;
}

// When two opens for the same room land in one block, the higher tip runs
// first (live 2027-01-01: 1.5 beat our 0.34 at index 4 vs 89). Bid just
// above the common top bid (90th percentile, so one outlier does not set
// the price), never above maxTip. Too few samples: keep the base tip.
export function outbidTip({ rivals, baseTip, maxTip, step = 0.1 }) {
  const seen = (rivals || []).filter((x) => Number.isFinite(x) && x >= 0).sort((a, b) => a - b);
  if (seen.length < 5) return baseTip;
  const bid = Math.round((seen[Math.floor((seen.length - 1) * 0.9)] + step) * 1e4) / 1e4;
  return Math.max(baseTip, Math.min(maxTip, bid));
}
