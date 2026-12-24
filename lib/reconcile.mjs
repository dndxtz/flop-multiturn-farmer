// Network evidence gathering for the preflight gate and open-transaction
// reconciliation. Decisions themselves live in lib/guard.mjs (pure, tested);
// this module only collects facts: WSS health, reader validity, faucet
// health, transaction inclusion via HTTPS RPC block scan, and open channels
// read directly from chain storage.
import { connectFlopApi } from '@flop-labs/sdk';
import { debugLog } from './common.mjs';
import { reconcileDecision } from './guard.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const HTTPS_RPC = 'https://testnet.flop.network';
export const WSS_RPC = 'wss://testnet.flop.network';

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
  for (const url of urls.filter((u) => String(u).startsWith(scheme))) {
    let api;
    try {
      api = await connectFlopApi(url, undefined, { timeoutMs: 15_000 });
      await api.query.system.number();
      return true;
    } catch (e) {
      debugLog('preflight-rpc', e);
    } finally {
      if (api) await Promise.race([api.disconnect().catch(() => {}), sleep(3000)]);
    }
  }
  return false;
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
export async function httpsBalanceRaw(address) {
  let api;
  try {
    api = await connectFlopApi(HTTPS_RPC, undefined, { timeoutMs: 20_000 });
    const acct = await api.query.system.account(address);
    return acct.data.free.toString();
  } catch (e) {
    debugLog('preflight-balance', e);
    return null;
  } finally {
    if (api) await Promise.race([api.disconnect().catch(() => {}), sleep(3000)]);
  }
}

export async function gatherPreflight({ rpcs, readers, faucet, address }) {
  const urls = rpcs?.length ? [...rpcs] : [WSS_RPC];
  // HTTPS fallback is always probed: on this machine WSS disconnects
  // (1006) while HTTPS RPC answers, so it is part of the profile.
  if (!urls.some((u) => String(u).startsWith('https://'))) urls.push(HTTPS_RPC);
  const [wssOk, httpsOk, reader, ready, balanceRaw, chainIds] = await Promise.all([
    probeRpcLeg(urls, 'wss://'),
    probeRpcLeg(urls, 'https://'),
    readerOpenChannels(readers, address),
    faucetReady(faucet),
    httpsBalanceRaw(address),
    // Chain-storage leg: readers are flaky from this machine, HTTPS RPC
    // is not. A full channels.entries() scan is impractical here (state
    // discarded mid-scan, >100s paged), and pending-unknown proof does
    // not need it: the write-ahead journal gate runs before preflight and
    // stops on any unproven open. This leg proves computeChannel storage
    // is readable at a finalized head over HTTPS.
    chainStorageReadable(),
  ]);
  return {
    wssOk, httpsOk, readerOk: reader.ok, chainOk: chainIds === true,
    faucetReady: ready, openIds: reader.ok ? reader.ids : null, balanceRaw,
  };
}

// computeChannel storage readable at a finalized head over HTTPS RPC.
export async function chainStorageReadable() {
  let api;
  try {
    api = await connectFlopApi(HTTPS_RPC, undefined, { timeoutMs: 20_000 });
    const at = await api.rpc.chain.getFinalizedHead();
    await api.query.computeChannel.totalEscrowReserved.at(at);
    return true;
  } catch (e) {
    debugLog('preflight-chain', e);
    return false;
  } finally {
    if (api) await Promise.race([api.disconnect().catch(() => {}), sleep(3000)]);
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
    const period = Math.max(1, Math.min(512, Math.floor(Number(eraPeriod) || 64)));
    return { from: Math.max(0, birth - 5), to: Math.min(head, birth + period + 30) };
  }
  return { from: Math.max(0, head - maxBlocks + 1), to: head };
}

export async function scanTxHttps(txHash, { maxBlocks = 90, eraBirth = null, eraPeriod = 64 } = {}) {
  if (!txHash) return { status: 'unknown', channelId: null };
  let api;
  try {
    api = await connectFlopApi(HTTPS_RPC, undefined, { timeoutMs: 20_000 });
    const head = await api.rpc.chain.getHeader();
    const headNum = head.number.toNumber();
    const range = txScanRange({ headNum, eraBirth, eraPeriod, maxBlocks });
    for (let n = range.to; n >= range.from; n--) {
      const hash = await api.rpc.chain.getBlockHash(n);
      const block = await api.rpc.chain.getBlock(hash);
      const idx = block.block.extrinsics.findIndex(
        (ex) => ex.hash.toHex().toLowerCase() === txHash.toLowerCase(),
      );
      if (idx < 0) continue;
      const events = await api.query.system.events.at(hash);
      let channelId = null;
      let ackDeadline = null;
      let failed = false;
      for (const { event, phase } of events) {
        if (!phase.isApplyExtrinsic || phase.asApplyExtrinsic.toNumber() !== idx) continue;
        if (event.section === 'computeChannel' &&
            (event.method === 'ChannelOpened' || event.method === 'ForceOpenRequested')) {
          const names = event.data.names || [];
          const at = names.indexOf('channelId');
          channelId = (at >= 0 ? event.data[at] : event.data[0])?.toHex?.() || null;
          const ackAt = names.indexOf('ackDeadline');
          if (ackAt >= 0) ackDeadline = event.data[ackAt]?.toString?.() || null;
        }
        if (event.section === 'system' && event.method === 'ExtrinsicFailed') failed = true;
      }
      if (channelId) return { status: 'in_block', channelId, ackDeadline };
      return { status: failed ? 'failed' : 'in_block', channelId: null };
    }
    return { status: 'not_found', channelId: null };
  } catch (e) {
    debugLog('reconcile-scan', e);
    return { status: 'unknown', channelId: null };
  } finally {
    if (api) await Promise.race([api.disconnect().catch(() => {}), sleep(3000)]);
  }
}

// Open channels for an agent read directly from chain storage, bypassing
// the reader. Returns null when storage shape/agent field cannot be
// proven — null means "unknown", never "none".
export async function chainOpenChannels(address) {
  let api;
  try {
    api = await connectFlopApi(HTTPS_RPC, undefined, { timeoutMs: 20_000 });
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
export async function reconcileOpen({ txHash, beforeIds = null, address, readers, attempts = 8, delayMs = 15_000, log = () => {} }) {
  let last = { outcome: 'unknown', via: 'no-evidence-yet' };
  for (let i = 1; i <= attempts; i++) {
    const [tx, reader, chainIds] = await Promise.all([
      scanTxHttps(txHash),
      readerOpenChannels(readers, address),
      chainOpenChannels(address),
    ]);
    const chainFresh = Array.isArray(chainIds) && Array.isArray(beforeIds)
      ? chainIds.filter((id) => !beforeIds.includes(id))
      : null;
    last = reconcileDecision({
      txStatus: tx.status,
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
export async function gatherJournalEvidence(journal, address, readers) {
  const tx = await scanTxHttps(journal?.txHash, { eraBirth: journal?.eraBirth, eraPeriod: journal?.eraPeriod });
  const channelId = tx.channelId || journal?.channelId || null;
  let channelState = null;
  let accountNonceNow = null;
  let finalizedBlock = null;
  let api;
  try {
    api = await connectFlopApi(HTTPS_RPC, undefined, { timeoutMs: 20_000 });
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
  return { txStatus: tx.status, channelId, channelState, accountNonceNow, finalizedBlock, ackDeadline: tx.ackDeadline || null };
}
