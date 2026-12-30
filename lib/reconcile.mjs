// Network evidence gathering for the preflight gate and open-transaction
// reconciliation. Decisions themselves live in lib/guard.mjs (pure, tested);
// this module only collects facts: WSS health, reader validity, faucet
// health, transaction inclusion via HTTPS RPC block scan, and open channels
// read directly from chain storage.
import { debugLog, getConfig } from './common.mjs';
import {
  connectVerifiedRpc, rpcUrlsForScheme, withRpcFallback,
} from './rpc.mjs';
import { reconcileDecision } from './guard.mjs';
import { findNonceReplacement } from './open-transport.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchJson(url, timeoutMs = 15_000) {
  const r = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': 'technocore-guard/1.0' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

// WSS leg: connect and run a real query. A socket that opens then drops
// (1006) during the query is NOT healthy.
export async function probeRpcLeg(urls, scheme) {
  try {
    await withRpcFallback(
      rpcUrlsForScheme(urls, scheme.replace('://', '')),
      async (api) => { await api.query.system.number(); },
      { timeoutMs: 15_000 });
    return true;
  } catch (e) {
    debugLog('preflight-rpc', e);
    return false;
  }
}

// Reader leg: at least one reader returns a valid compute-channels payload.
// Also returns the open channel ids from the first valid reader.
export async function readerOpenChannels(readers, address) {
  for (const reader of readers) {
    try {
      const j = await fetchJson(`${String(reader).replace(/\/$/, '')}/api/compute-channels?agent=${address}`);
      if (!Array.isArray(j?.data)) continue;
      return {
        ok: true,
        ids: j.data.filter((c) => c.status === 'open').map((c) => String(c.channelId)),
      };
    } catch (e) {
      debugLog('preflight-reader', e);
    }
  }
  return { ok: false, ids: null };
}

export async function faucetReady(faucet) {
  try {
    const j = await fetchJson(`${String(faucet).replace(/\/$/, '')}/health`);
    return j?.ready === true;
  } catch (e) {
    debugLog('preflight-faucet', e);
    return false;
  }
}

// Free balance via HTTPS RPC (WSS reads from this machine are unreliable).
// Returns raw BigInt string, or null when unproven — null never counts as
// sufficient balance in the preflight decision.
export async function httpsBalanceRaw(address, rpcs = getConfig().rpcs) {
  try {
    return await withRpcFallback(
      rpcUrlsForScheme(rpcs, 'https'),
      async (api) => {
        const acct = await api.query.system.account(address);
        return acct.data.free.toString();
      });
  } catch (e) {
    debugLog('preflight-balance', e);
    return null;
  }
}

export async function gatherPreflight({ rpcs, readers, faucet, address }) {
  const urls = rpcs?.length ? [...rpcs] : getConfig().rpcs;
  const [wssOk, httpsOk, reader, ready, balanceRaw, chainIds] = await Promise.all([
    probeRpcLeg(urls, 'wss://'),
    probeRpcLeg(urls, 'https://'),
    readerOpenChannels(readers, address),
    faucetReady(faucet),
    httpsBalanceRaw(address, urls),
    // Chain-storage leg: readers are flaky from this machine, HTTPS RPC
    // is not. A full channels.entries() scan is impractical here (state
    // discarded mid-scan, >100s paged), and pending-unknown proof does
    // not need it: the write-ahead journal gate runs before preflight and
    // stops on any unproven open. This leg proves computeChannel storage
    // is readable at a finalized head over HTTPS.
    chainStorageReadable(urls),
  ]);
  return {
    wssOk, httpsOk, readerOk: reader.ok, chainOk: chainIds === true,
    faucetReady: ready, openIds: reader.ok ? reader.ids : null, balanceRaw,
  };
}

// computeChannel storage readable at a finalized head over HTTPS RPC.
export async function chainStorageReadable(rpcs = getConfig().rpcs) {
  try {
    await withRpcFallback(
      rpcUrlsForScheme(rpcs, 'https'),
      async (api) => {
        const at = await api.rpc.chain.getFinalizedHead();
        await api.query.computeChannel.totalEscrowReserved.at(at);
      });
    return true;
  } catch (e) {
    debugLog('preflight-chain', e);
    return false;
  }
}

// Scan recent blocks over HTTPS RPC for an extrinsic hash. Returns
// { status: 'in_block'|'failed'|'not_found'|'unknown', channelId }.
// A ChannelOpened event in the same block proves the channel id; a
// dispatch error for that extrinsic proves failure. Not finding the hash
// in the scanned window proves nothing ('not_found' is not 'failed').
// Block range to scan for a journaled open tx. A mortal-era tx can
// only land inside [eraBirth, eraBirth+eraPeriod], so when the journal
// era is known scan that window (bounded, ~eraPeriod+35 blocks) even
// if head has moved far past it -- a last-90-blocks scan misses older
// opens forever and resume loops 'unknown' (observed 2026-12-22).
export function txScanRange({ headNum, eraBirth = null, eraPeriod = 64, maxBlocks = 90 } = {}) {
  const head = Math.max(0, Math.floor(Number(headNum) || 0));
  const birth = Math.floor(Number(eraBirth) || 0);
  if (birth > 0) {
    // Era periods above 512 are legitimate mortal eras; clamping
    // the scan there made opens in the tail of the era unfindable.
    const period = Math.max(1, Math.min(4096, Math.floor(Number(eraPeriod) || 64)));
    return { from: Math.max(0, birth - 5), to: Math.min(head, birth + period + 30) };
  }
  return { from: Math.max(0, head - maxBlocks + 1), to: head };
}

const HEX32_RE = /^0x[0-9a-f]{64}$/i;
const OPEN_TX_METHODS = new Set([
  'forceopen', 'forceopenchannel', 'openchannel', 'openchannelwithoffer',
  'acceptoffer', 'openwithoffer',
]);

function normalizedHash(v) {
  const s = String(v || '').trim().toLowerCase();
  return HEX32_RE.test(s) ? s : null;
}

function eventValueToString(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'object' && typeof v.toString === 'function') {
    // Polkadot codecs: H256.toString() is the hex channelId and
    // u32.toString() is the decimal ackDeadline, while
    // u32.toHex() would turn the deadline into 0x... and break
    // numeric parsing (live W1 event 2026-12-25).
    try {
      const s = v.toString();
      if (s && s !== '[object Object]') return s;
    } catch { /* fall through */ }
  }
  if (typeof v?.toHex === 'function') {
    try { return v.toHex(); } catch { /* fall through */ }
  }
  return String(v);
}

// Pure parser for reader account-transaction payloads. Proven live
// 2026-12-25: GET /api/accounts/<address>/transactions on flopscan
// returns [{hash, blockHash, method:'forceOpen',
// section:'computeChannel', sender, success}]. Exact hash is the
// identity; sender/section/method are verified when the payload
// provides them, so a same-hash row for another sender/call can
// never attribute a channel to this journal.
export function parseReaderTxLookup(payload, { txHash, address = null } = {}) {
  const want = normalizedHash(txHash);
  if (!want) return null;
  const rows = Array.isArray(payload) ? payload
    : Array.isArray(payload?.data) ? payload.data
    : Array.isArray(payload?.transactions) ? payload.transactions
    : Array.isArray(payload?.items) ? payload.items
    : Array.isArray(payload?.results) ? payload.results
    : [];
  for (const row of rows) {
    const hash = normalizedHash(row?.hash || row?.txHash || row?.extrinsicHash);
    if (hash !== want) continue;
    const sender = row?.sender || row?.from || row?.address || null;
    if (address && sender && String(sender) !== String(address)) continue;
    const section = row?.section || row?.pallet || null;
    if (section && String(section) !== 'computeChannel') continue;
    const method = row?.method || row?.call || row?.callName || null;
    if (method && !OPEN_TX_METHODS.has(String(method).replace(/[^a-z]/gi, '').toLowerCase())) continue;
    const blockHash = normalizedHash(row?.blockHash || row?.block_hash);
    if (!blockHash) continue;
    const blockNumber = Number(row?.blockNumber ?? row?.block ?? row?.blockHeight);
    return {
      txHash: want,
      blockHash,
      blockNumber: Number.isFinite(blockNumber) && blockNumber > 0 ? blockNumber : null,
      success: typeof row?.success === 'boolean' ? row.success : null,
      sender: sender ? String(sender) : null,
      section: section ? String(section) : null,
      method: method ? String(method) : null,
    };
  }
  return null;
}

// Pure channel-open event extraction from Polkadot event records or
// normalized {section, method, data, phaseIndex} rows. Only events
// in the exact extrinsic phase count; another channel opened in the
// same block must never be attributed to this tx.
export function extractChannelOpenEvent(events, extrinsicIndex) {
  let channelId = null;
  let ackDeadline = null;
  let failed = false;
  for (const record of events || []) {
    const event = record?.event || record;
    const phase = record?.phase;
    const phaseIndex = phase?.isApplyExtrinsic
      ? phase.asApplyExtrinsic?.toNumber?.()
      : record?.phaseIndex ?? event?.phaseIndex;
    if (Number(phaseIndex) !== Number(extrinsicIndex)) continue;
    if (event?.section === 'computeChannel' &&
        (event.method === 'ChannelOpened' || event.method === 'ForceOpenRequested')) {
      const data = event.data;
      const names = data?.names || event.dataNames || [];
      const named = (name) => {
        if (data && !Array.isArray(data) && typeof data === 'object' && name in data) return data[name];
        const at = Array.isArray(names) ? names.indexOf(name) : -1;
        return at >= 0 ? data?.[at] : undefined;
      };
      const rawChannel = named('channelId') ?? data?.[0];
      channelId = normalizedHash(eventValueToString(rawChannel)) || channelId;
      const rawAck = eventValueToString(named('ackDeadline'));
      if (rawAck && /^\d+$/.test(rawAck)) ackDeadline = rawAck;
    }
    if (event?.section === 'system' && event.method === 'ExtrinsicFailed') failed = true;
  }
  return { channelId, ackDeadline, failed };
}

function summarizeScanErrors(errors, checkedBlocks, totalBlocks) {
  if (!errors.length) return null;
  const first = errors[0];
  return `scan incomplete: ${errors.length}/${totalBlocks} blocks failed ` +
    `(checked ${checkedBlocks}); first block ${first.block}: ${first.error}`;
}

// Pure reader lookup for a different tx that consumed the journal
// nonce. Best-effort block-hash hint only; chain inspection of
// that block (signer, nonce, hash, channel events, finality) is
// the proof, never the reader row itself.
export function parseReaderNonceLookup(payload, { txHash, address = null, accountNonce = null } = {}) {
  if (!address || accountNonce === null || accountNonce === undefined) return null;
  const wantNonce = String(BigInt(accountNonce));
  const rows = Array.isArray(payload) ? payload
    : Array.isArray(payload?.data) ? payload.data
    : Array.isArray(payload?.transactions) ? payload.transactions
    : Array.isArray(payload?.items) ? payload.items
    : Array.isArray(payload?.results) ? payload.results : [];
  for (const row of rows) {
    const hash = normalizedHash(row?.hash || row?.txHash || row?.extrinsicHash);
    if (!hash || hash === normalizedHash(txHash)) continue;
    const sender = row?.sender || row?.from || row?.address || null;
    if (!sender || String(sender) !== String(address)) continue;
    const nonce = row?.nonce ?? row?.accountNonce ?? row?.extrinsicNonce;
    if (nonce === null || nonce === undefined || String(nonce) !== wantNonce) continue;
    const blockHash = normalizedHash(row?.blockHash || row?.block_hash);
    if (!blockHash) continue;
    const blockNumber = Number(row?.blockNumber ?? row?.block ?? row?.blockHeight);
    return {
      txHash: hash, blockHash,
      blockNumber: Number.isFinite(blockNumber) && blockNumber > 0 ? blockNumber : null,
    };
  }
  return null;
}

async function inspectLoadedBlock(api, {
  blockHash, block, txHash, address = null, accountNonce = null,
  blockNumber = null, finalizedBlock = null,
}) {
  const idx = block.block.extrinsics.findIndex(
    (ex) => ex.hash.toHex().toLowerCase() === txHash.toLowerCase(),
  );
  if (idx < 0) {
    // Same-nonce replacement proof (auto-recover/worker race):
    // only a finalized block whose replacement opened no channel
    // proves the journaled open dead. Unfinalized or
    // channel-opening replacements stay unknown, fail-closed.
    const replacement = findNonceReplacement(block.block.extrinsics, {
      address, accountNonce, txHash,
    });
    if (!replacement) return null;
    const events = await api.query.system.events.at(blockHash);
    const { channelId } = extractChannelOpenEvent(events, replacement.index);
    if (channelId) {
      return { status: 'nonce_replaced_channel_opened', channelId: null,
        ackDeadline: null, replacedByTxHash: replacement.txHash };
    }
    if (blockNumber !== null && finalizedBlock !== null &&
        Number(blockNumber) <= Number(finalizedBlock)) {
      return { status: 'nonce_replaced_finalized', channelId: null,
        ackDeadline: null, replacedByTxHash: replacement.txHash,
        txFinalized: true };
    }
    return { status: 'unknown', channelId: null, ackDeadline: null,
      replacedByTxHash: replacement.txHash,
      error: 'nonce replacement block not finalized' };
  }
  const events = await api.query.system.events.at(blockHash);
  const { channelId, ackDeadline, failed } = extractChannelOpenEvent(events, idx);
  if (channelId) return { status: 'in_block', channelId, ackDeadline };
  return { status: failed ? 'failed' : 'in_block', channelId: null, ackDeadline: null };
}

async function inspectBlockHash(api, blockHash, txHash, opts = {}) {
  const header = await api.rpc.chain.getHeader(blockHash);
  const block = await api.rpc.chain.getBlock(blockHash);
  const found = await inspectLoadedBlock(api, {
    blockHash, block, txHash, ...opts,
    blockNumber: header.number.toNumber(),
  });
  if (!found) {
    return {
      status: 'unknown', channelId: null, ackDeadline: null,
      error: `reader blockHash ${blockHash} does not contain tx ${txHash}`,
      blockNumber: header.number.toNumber(),
    };
  }
  return { ...found, blockNumber: header.number.toNumber() };
}

export async function lookupTxViaReaders({
  txHash, address, readers = [], fetchJsonImpl = fetchJson,
  accountNonce = null,
} = {}) {
  const errors = [];
  if (!normalizedHash(txHash) || !address) return { found: null, errors };
  let nonceFound = null;
  for (const reader of readers || []) {
    const base = String(reader || '').replace(/\/$/, '');
    if (!base) continue;
    try {
      const payload = await fetchJsonImpl(
        `${base}/api/accounts/${encodeURIComponent(address)}/transactions`, 10_000);
      const found = parseReaderTxLookup(payload, { txHash, address });
      if (found) return { found: { ...found, reader: base }, errors };
      if (!nonceFound) {
        const replacement = parseReaderNonceLookup(payload, {
          txHash, address, accountNonce,
        });
        if (replacement) nonceFound = { ...replacement, reader: base };
      }
      errors.push(`${base}: exact tx not in account transactions`);
    } catch (e) {
      errors.push(`${base}: ${String(e?.message || e)}`);
    }
  }
  return { found: null, nonceFound, errors };
}

// Direct reader tx->blockHash lookup first (one HTTP call + one
// block/event RPC read), bounded-parallel block scan only as
// fallback. Sequential reverse scan of ~291 blocks returned
// unknown after minutes on 2026-12-25 although both force-open
// txs were included inside the range; manual flopscan lookup +
// RPC events found both channelIds immediately. Scan errors are
// collected: not_found is returned only when every block in the
// range was checked successfully.
export async function scanTxHttps(txHash, {
  maxBlocks = 90, eraBirth = null, eraPeriod = 64,
  address = null, accountNonce = null, readers = [], concurrency = 12,
  fetchJsonImpl = fetchJson,
  rpcs = getConfig().rpcs,
  connectApi = async () => (await connectVerifiedRpc(
    rpcUrlsForScheme(rpcs, 'https'))).api,
} = {}) {
  if (!normalizedHash(txHash)) {
    return { status: 'unknown', channelId: null, ackDeadline: null, error: 'invalid tx hash', checkedBlocks: 0 };
  }
  const direct = await lookupTxViaReaders({
    txHash, address, readers, fetchJsonImpl, accountNonce,
  });
  let api;
  let directError = direct.errors.length ? direct.errors.join('; ') : null;
  try {
    api = await connectApi();
    // Finalized height proves whether a failed tx block can still be
    // reorged away (bugfix 4); unreadable finality stays null.
    let finalizedBlock = null;
    try {
      const finHash = await api.rpc.chain.getFinalizedHead();
      finalizedBlock = (await api.rpc.chain.getHeader(finHash)).number.toNumber();
    } catch (e) { debugLog('reconcile-finalized', e); }
    if (direct.nonceFound && !direct.found) {
      try {
        const inspected = await inspectBlockHash(
          api, direct.nonceFound.blockHash, txHash,
          { address, accountNonce, finalizedBlock });
        if (inspected.status !== 'unknown') {
          return {
            ...inspected, via: 'reader-nonce', reader: direct.nonceFound.reader,
            blockHash: direct.nonceFound.blockHash, checkedBlocks: 1,
            finalizedBlock, error: directError,
          };
        }
        directError = [directError, inspected.error].filter(Boolean).join('; ');
      } catch (e) {
        directError = [directError,
          `reader-nonce block inspect failed: ${String(e?.message || e)}`]
          .filter(Boolean).join('; ');
      }
    }
    if (direct.found) {
      try {
        const inspected = await inspectBlockHash(api, direct.found.blockHash, txHash);
        if (inspected.status !== 'unknown') {
          return {
            ...inspected, via: 'reader-tx', reader: direct.found.reader,
            blockHash: direct.found.blockHash, checkedBlocks: 1, finalizedBlock,
            error: directError,
          };
        }
        directError = [directError, inspected.error].filter(Boolean).join('; ');
      } catch (e) {
        directError = [directError,
          `reader-tx block inspect failed: ${String(e?.message || e)}`]
          .filter(Boolean).join('; ');
      }
    }
    const head = await api.rpc.chain.getHeader();
    const headNum = head.number.toNumber();
    const range = txScanRange({ headNum, eraBirth, eraPeriod, maxBlocks });
    const blocks = [];
    for (let n = range.to; n >= range.from; n--) blocks.push(n);
    const totalBlocks = blocks.length;
    if (totalBlocks === 0) {
      // An empty range (e.g. journal era birth ahead of head)
      // proves nothing; 'not_found' would read as a completed
      // scan that cleared the transaction.
      return {
        status: 'unknown', channelId: null, ackDeadline: null,
        via: 'block-scan', checkedBlocks: 0, totalBlocks: 0,
        error: [directError,
          `empty scan range ${range.from}..${range.to} at head ${headNum}`]
          .filter(Boolean).join('; '),
      };
    }
    const errors = [];
    let checkedBlocks = 0;
    let next = 0;
    let found = null;
    const worker = async () => {
      while (!found && next < blocks.length) {
        const n = blocks[next++];
        try {
          const hash = await api.rpc.chain.getBlockHash(n);
          const block = await api.rpc.chain.getBlock(hash);
          checkedBlocks++;
          const hit = await inspectLoadedBlock(api, {
            blockHash: hash, block, txHash, address, accountNonce,
            blockNumber: n, finalizedBlock,
          });
          if (hit && !found) {
            found = { ...hit, blockNumber: n, blockHash: String(hash) };
          }
        } catch (e) {
          errors.push({ block: n, error: String(e?.message || e) });
        }
      }
    };
    const lanes = Math.max(1, Math.min(12, Math.floor(Number(concurrency) || 12), totalBlocks || 1));
    await Promise.all(Array.from({ length: lanes }, () => worker()));
    if (found) {
      return {
        ...found, via: 'block-scan', checkedBlocks, totalBlocks, finalizedBlock,
        error: [directError, summarizeScanErrors(errors, checkedBlocks, totalBlocks)]
          .filter(Boolean).join('; ') || null,
      };
    }
    if (errors.length) {
      return {
        status: 'unknown', channelId: null, ackDeadline: null,
        via: 'block-scan', checkedBlocks, totalBlocks,
        error: [directError, summarizeScanErrors(errors, checkedBlocks, totalBlocks)]
          .filter(Boolean).join('; '),
      };
    }
    return {
      status: 'not_found', channelId: null, ackDeadline: null,
      via: 'block-scan', checkedBlocks, totalBlocks, error: directError,
    };
  } catch (e) {
    debugLog('reconcile-scan', e);
    return {
      status: 'unknown', channelId: null, ackDeadline: null,
      via: direct.found ? 'reader-tx' : 'block-scan', checkedBlocks: 0,
      error: [directError, String(e?.message || e)].filter(Boolean).join('; '),
    };
  } finally {
    if (api) await Promise.race([api.disconnect().catch(() => {}), sleep(3000)]);
  }
}

// Open channels for an agent read directly from chain storage, bypassing
// the reader. Returns null when storage shape/agent field cannot be
// proven — null means "unknown", never "none".
export async function chainOpenChannels(address, rpcs = getConfig().rpcs) {
  let api;
  try {
    api = (await connectVerifiedRpc(rpcUrlsForScheme(rpcs, 'https'))).api;
    // Full entries() scan dies on this machine: state discarded mid-scan
    // (UnknownBlock) after ~3.5 min and ~1 GB RSS. Page at a fixed
    // finalized head instead so every page reads the same state.
    const at = await api.rpc.chain.getFinalizedHead();
    const entries = [];
    let startKey;
    for (;;) {
      const page = await api.query.computeChannel.channels.entriesPaged({
        args: [], pageSize: 200, at, ...(startKey ? { startKey } : {}),
      });
      if (!page.length) break;
      entries.push(...page);
      if (page.length < 200) break;
      startKey = page[page.length - 1][0];
    }
    const mine = [];
    let sawAgentField = false;
    for (const [key, value] of entries) {
      const ch = value.toJSON();
      if (!ch) continue;
      const agent = ch.agent || ch.agentAddress || ch.owner || null;
      if (agent) sawAgentField = true;
      const isOpen = Boolean(ch.state && Object.prototype.hasOwnProperty.call(ch.state, 'open'));
      if (isOpen && agent === address) {
        mine.push(String(key.args[0].toHex ? key.args[0].toHex() : key.args[0]));
      }
    }
    return sawAgentField ? mine : null;
  } catch (e) {
    debugLog('reconcile-chain', e);
    return null;
  } finally {
    if (api) await Promise.race([api.disconnect().catch(() => {}), sleep(3000)]);
  }
}

// Poll evidence until the open outcome is proven or attempts run out.
// Never returns 'not_opened' without proof (see guard.reconcileDecision).
export async function reconcileOpen({ txHash, beforeIds = null, address, readers, rpcs = getConfig().rpcs, attempts = 8, delayMs = 15_000, log = () => {} }) {
  let last = { outcome: 'unknown', via: 'no-evidence-yet' };
  for (let i = 1; i <= attempts; i++) {
    const [tx, reader, chainIds] = await Promise.all([
      scanTxHttps(txHash, { address, readers, rpcs }),
      readerOpenChannels(readers, address),
      chainOpenChannels(address, rpcs),
    ]);
    const chainFresh = Array.isArray(chainIds) && Array.isArray(beforeIds)
      ? chainIds.filter((id) => !beforeIds.includes(id))
      : null;
    last = reconcileDecision({
      txStatus: tx.status, txBlock: tx.blockNumber ?? null,
      finalizedBlock: tx.finalizedBlock ?? null,
      beforeIds,
      afterIds: reader.ok ? reader.ids : chainIds,
      chainChannel: tx.channelId
        ? { channelId: tx.channelId, state: 'open' }
        : (chainFresh?.length ? { channelId: chainFresh[0], state: 'open' } : null),
    });
    log(`   [reconcile ${i}/${attempts}] tx=${tx.status} reader=${reader.ok ? 'ok' : 'down'} chain=${Array.isArray(chainIds) ? chainIds.length + ' open' : 'unknown'} -> ${last.outcome}`);
    if (last.outcome !== 'unknown') return { ...last, txHash };
    if (i < attempts) await sleep(delayMs);
  }
  return { ...last, txHash };
}

// Evidence for a journaled open: tx scan + channel state by id + account
// nonce + finalized height, all over HTTPS RPC / chain storage.
export async function gatherJournalEvidence(
  journal, address, readers, rpcs = getConfig().rpcs) {
  const tx = await scanTxHttps(journal?.txHash, {
    eraBirth: journal?.eraBirth, eraPeriod: journal?.eraPeriod,
    address, accountNonce: journal?.accountNonce ?? null, readers, rpcs,
  });
  const channelId = tx.channelId || journal?.channelId || null;
  let channelState = null;
  let accountNonceNow = null;
  let finalizedBlock = null;
  let api;
  try {
    api = (await connectVerifiedRpc(rpcUrlsForScheme(rpcs, 'https'))).api;
    if (channelId) {
      const ch = (await api.query.computeChannel.channels(channelId)).toJSON();
      if (ch) {
        const st = ch.state || {};
        channelState = Object.prototype.hasOwnProperty.call(st, 'open') ? 'open'
          : Object.prototype.hasOwnProperty.call(st, 'pendingAck') ? 'pendingAck' : 'closed';
      }
    }
    const acct = await api.query.system.account(address);
    accountNonceNow = acct.nonce.toNumber();
    const finHash = await api.rpc.chain.getFinalizedHead();
    const finHeader = await api.rpc.chain.getHeader(finHash);
    finalizedBlock = finHeader.number.toNumber();
  } catch (e) {
    debugLog('journal-evidence', e);
  } finally {
    if (api) await Promise.race([api.disconnect().catch(() => {}), sleep(3000)]);
  }
  if (!channelId) {
    const reader = await readerOpenChannels(readers, address);
    if (reader.ok && reader.ids.length) {
      // Reader alone cannot prove this journal's channel; leave unknown
      // unless chain evidence above identified it.
      debugLog('journal-evidence', `reader shows ${reader.ids.length} open channel(s), unattributed`);
    }
  }
  return {
    txStatus: tx.status, txBlock: tx.blockNumber ?? null,
    txFinalized: tx.txFinalized === true,
    replacedByTxHash: tx.replacedByTxHash || null,
    channelId, channelState, accountNonceNow, finalizedBlock: finalizedBlock ?? tx.finalizedBlock ?? null,
    ackDeadline: tx.ackDeadline || null, txVia: tx.via || null,
    txError: tx.error || null, txCheckedBlocks: tx.checkedBlocks ?? null,
  };
}
