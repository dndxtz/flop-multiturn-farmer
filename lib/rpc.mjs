// Multi-provider RPC failover for FLOP testnet.
//
// The official endpoint is primary. PublicNode and RubyNodes are
// independent backup providers; every connection is verified against
// the pinned testnet genesis and a bounded finalized lag before it
// can serve reads, reconciliation, or signing. A backup serving a
// different chain is skipped. If the primary itself serves a
// different genesis, stop: that is a configuration/chain incident,
// not a reason to silently trust another provider.
import { connectFlopApi } from '@flop-labs/sdk';

export const TESTNET_GENESIS =
  '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
export const DEFAULT_RPC_URLS = [
  'wss://testnet.flop.network',
  'wss://flop-testnet-rpc.publicnode.com',
  'wss://flop-testnet-rpc.rubynodes.io',
  'https://testnet.flop.network',
  'https://flop-testnet-rpc.publicnode.com',
  'https://flop-testnet-rpc.rubynodes.io',
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function rpcUrlsForScheme(urls, scheme) {
  const prefix = `${scheme}://`;
  const configured = [...new Set((urls || []).map(String).filter(Boolean))];
  const direct = configured.filter((url) => url.startsWith(prefix));
  if (direct.length) return direct;
  // A single wss:// FLOP_RPC_URL must not leave HTTPS legs empty
  // (and vice versa): derive the counterpart scheme on the same
  // host. Genesis/finality verification still gates every use.
  const other = scheme === 'https' ? 'wss://' : 'https://';
  return configured
    .filter((url) => url.startsWith(other))
    .map((url) => `${prefix}${url.slice(other.length)}`);
}

async function disconnect(api) {
  if (!api) return;
  await Promise.race([
    api.disconnect().catch(() => {}),
    sleep(3000),
  ]);
}

function genesisMismatch(url, genesis) {
  const error = new Error(
    `genesis mismatch: ${url} serves ${genesis}, expected ${TESTNET_GENESIS}`);
  error.code = 'GENESIS_MISMATCH';
  return error;
}

export async function verifyRpcApi(api, url, {
  maxFinalizedLag = 64,
  timeoutMs = 20_000,
} = {}) {
  const bounded = (promise) => {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(
            `RPC verification timed out after ${timeoutMs}ms at ${url}`)),
          timeoutMs,
        );
      }),
    ]).finally(() => clearTimeout(timer));
  };
  const [chain, genesisHash, finalizedHash] = await bounded(Promise.all([
    api.rpc.system.chain(),
    api.rpc.chain.getBlockHash(0),
    api.rpc.chain.getFinalizedHead(),
  ]));
  const genesis = String(genesisHash?.toHex?.() || genesisHash).toLowerCase();
  if (genesis !== TESTNET_GENESIS) throw genesisMismatch(url, genesis);
  // Read the best header only after the finalized head is known:
  // fetching both in parallel lets a load-balanced provider answer
  // best from a node one block behind its finalized node, which
  // surfaced as lag=-1 and rejected a healthy provider.
  const [finalizedHeader, bestHeader] = await bounded(Promise.all([
    api.rpc.chain.getHeader(finalizedHash),
    api.rpc.chain.getHeader(),
  ]));
  const best = Number(bestHeader.number.toString());
  const finalized = Number(finalizedHeader.number.toString());
  const rawLag = best - finalized;
  // A small negative lag is the same cross-node race; clamp it to
  // zero. A finalized head far ahead of best means the provider's
  // nodes disagree about the chain, so fail closed like a stale
  // finalized head instead of clamping that away.
  if (!Number.isFinite(rawLag) || rawLag > maxFinalizedLag ||
      rawLag < -maxFinalizedLag) {
    throw new Error(
      `finalized lag ${rawLag} blocks exceeds ${maxFinalizedLag} at ${url}`);
  }
  const lag = Math.max(0, rawLag);
  return {
    url,
    chain: chain.toString(),
    genesis,
    best,
    finalized,
    lag,
  };
}

export async function connectVerifiedRpc(urls, {
  connect = (url, timeoutMs) =>
    connectFlopApi(url, undefined, { timeoutMs }),
  timeoutMs = 20_000,
  maxFinalizedLag = 64,
  log = null,
} = {}) {
  const candidates = [...new Set((urls || []).map(String).filter(Boolean))];
  if (!candidates.length) throw new Error('No RPC URLs configured');
  const errors = [];
  for (const [index, url] of candidates.entries()) {
    let api;
    try {
      api = await connect(url, timeoutMs);
      const proof = await verifyRpcApi(api, url, { maxFinalizedLag, timeoutMs });
      if (index > 0) {
        log?.(
          `[rpc] failover connected ${url} chain=${proof.chain} ` +
          `best=${proof.best} finalized=${proof.finalized} lag=${proof.lag}`);
      }
      return { api, ...proof };
    } catch (error) {
      await disconnect(api);
      if (index === 0 && error?.code === 'GENESIS_MISMATCH') throw error;
      errors.push(`${url}: ${String(error?.message || error).slice(0, 140)}`);
      log?.(`[rpc] ${url} unavailable; trying next provider`);
    }
  }
  throw new Error(`All RPC providers failed: ${errors.join('; ')}`);
}

export async function withRpcFallback(urls, fn, options = {}) {
  const connected = await connectVerifiedRpc(urls, options);
  try {
    return await fn(connected.api, connected);
  } finally {
    await disconnect(connected.api);
  }
}
