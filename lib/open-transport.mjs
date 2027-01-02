// Open-transaction transport.
//
// Proof close-900, 2026-12-24: five consecutive force-open extrinsics
// (avocet-h100-1 x3, boarders-h100-11, boarders-h100-15) timed out in
// the SDK watchTransaction path over WSS and were then proven dead
// (account nonce unconsumed, finality past the 64-block mortal era).
// No escrow/fee was lost, but no channel opened either. The SDK
// prepare() API returns only {txHash, accountNonce, eraBirth,
// eraPeriod, send} -- the signed bytes are not exposed, and send()
// broadcasts exactly once through a WSS subscription callback
// (waitForFinality, 120s watch timeout vs a ~115s real era). If that
// one broadcast leg drops (WSS 1006 observed mid-open), nothing
// rebroadcasts the same signed transaction before its era expires.
//
// This module mirrors the SDK 0.19 signMortal semantics (finalized-head
// freshness guard via the SDK's own assertFinalizedHeadFresh, explicit
// account nonce, 64-block mortal era born at the finalized head) but
// keeps the signed bytes, so the IDENTICAL transaction (same hash,
// same nonce, same era) can be rebroadcast over HTTPS
// author_submitExtrinsic and WSS in parallel every few seconds until
// finalized evidence proves one of:
//   opened   ChannelOpened/ForceOpenRequested event for this tx hash
//   dead     dispatch failed, or nonce unconsumed past era expiry
//   unknown  anything else at the deadline -- journal stays prepared,
//            caller stops total, never a second value-moving tx
// Rebroadcasting identical bytes is idempotent: the node returns the
// same hash or an already-imported/nonce observation, never a second
// channel.

const sleepDefault = (ms) => new Promise((r) => setTimeout(r, ms));

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, rej) => {
      // No timer.unref(): if the awaited promise hangs with no
      // other active handle (dead RPC socket, never-resolving
      // promise), an unref'd timer lets the event loop drain and
      // the process exits silently before the timeout fires --
      // journal prepared, outcome unknown, no error. The finally
      // clearTimeout below already prevents any process hang on
      // normal completion.
      timer = setTimeout(() => rej(new Error(`${label} timeout ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

// Cap a mortal era so a signed-offer open can never stay valid in
// the pool past the offer's own expiry block. Proof 2026-12-29:
// tx 0xba391fdb... (openChannelWithProfiledOffer, era 256) was
// included at block 2145339 while offer.expiry was 2145299, so the
// dispatch reverted OfferExpired and burned the fee+tip (1.2316
// FLOP) with no channel opened. A longer era only helps a
// forceOpen, which has no offer expiry; for a signed offer the era
// must end at or before offer.expiry, i.e. the effective period is
// the largest power of two <= min(eraPeriod, expiry - finalized - 1).
// When that leaves < 4 blocks, or finality already lags at least
// half the effective era, the offer is too close to expiry to sign
// at all: the caller must fall back (force mode) or skip the miner
// instead of signing a transaction that can only revert or die.
export function capEraPeriodForOfferExpiry({ eraPeriod, finalized, best, maxValidBlock = null }) {
  eraPeriod = BigInt(eraPeriod);
  finalized = BigInt(finalized);
  best = BigInt(best);
  if (maxValidBlock === null || maxValidBlock === undefined) {
    return { effectiveEraPeriod: eraPeriod, usable: best - finalized < eraPeriod / 2n };
  }
  maxValidBlock = BigInt(maxValidBlock);
  const cap = eraPeriod < maxValidBlock - finalized - 1n
    ? eraPeriod : maxValidBlock - finalized - 1n;
  let effectiveEraPeriod = 0n;
  for (let p = 1n; p <= cap; p <<= 1n) effectiveEraPeriod = p;
  const usable = effectiveEraPeriod >= 4n &&
    best - finalized < effectiveEraPeriod / 2n;
  return { effectiveEraPeriod, usable, maxValidBlock };
}

// Sign a mortal-era open extrinsic exactly like SDK 0.19 signMortal,
// but return the signed bytes for idempotent rebroadcast. When
// maxValidBlock is set (signed-offer opens pass offer.expiry), the
// era is capped by capEraPeriodForOfferExpiry and an offer too
// close to expiry is refused before signing with code
// OFFER_EXPIRY_TOO_CLOSE, so no fee can burn on an OfferExpired
// revert and the caller can fall back to forceOpen in force mode.
// The chain reads a signature needs. None depends on the newest block, so
// a caller racing for room can read them ahead and pass them as `context`.
export async function readSigningContext(api, address) {
  const head = await api.rpc.chain.getFinalizedHead();
  const [finalized, best, nonce] = await Promise.all([
    api.rpc.chain.getHeader(head), api.rpc.chain.getHeader(),
    api.rpc.system.accountNextIndex(address),
  ]);
  return {
    head, finalized: BigInt(finalized.number.toString()),
    best: BigInt(best.number.toString()), nonce: BigInt(nonce.toString()),
  };
}

// `context` must be recent and already checked with assertFresh.
export async function prepareMortalOpen({ api, pair, method, args, assertFresh, eraPeriod = 64n, tipRaw = 0n, maxValidBlock = null, context = null }) {
  eraPeriod = BigInt(eraPeriod);
  tipRaw = BigInt(tipRaw);
  // Mortal era period must be a power of two. Era 64 (~115s real) died
  // unincluded in a 5k+ pending pool on 2026-12-24 even though both
  // broadcast legs imported the tx; era 256 + a tip is the explicit
  // operator option for congested pools. Tip is paid only on inclusion.
  if (eraPeriod < 4n || eraPeriod > 4096n || (eraPeriod & (eraPeriod - 1n)) !== 0n) {
    throw new Error(`open era period ${eraPeriod} is not a power of two in [4,4096]; refusing to sign`);
  }
  if (tipRaw < 0n) throw new Error('open tip cannot be negative; refusing to sign');
  const tx = api.tx.computeChannel?.[method]?.(...args);
  if (!tx) throw new Error(`extrinsic computeChannel.${method} not available on chain`);
  const { head, finalized, best, nonce: accountNonce } =
    context || await readSigningContext(api, pair.address);
  const { effectiveEraPeriod, usable } = capEraPeriodForOfferExpiry({
    eraPeriod, finalized, best, maxValidBlock,
  });
  if (maxValidBlock !== null && maxValidBlock !== undefined && !usable) {
    const err = new Error(
      `signed offer expiry ${BigInt(maxValidBlock)} too close to finalized ${finalized} ` +
      `(best ${best}, effective era ${effectiveEraPeriod}); refusing to sign an offer ` +
      'that would revert OfferExpired or die in the pool');
    err.code = 'OFFER_EXPIRY_TOO_CLOSE';
    err.channelOpened = false;
    throw err;
  }
  if (assertFresh && !context) await assertFresh(api, head, Date.now(), effectiveEraPeriod);
  const hashCount = api.consts.system?.blockHashCount;
  if (hashCount == null || BigInt(hashCount.toString()) < effectiveEraPeriod) {
    throw new Error('system.blockHashCount is unreadable or below the spend era; refusing to sign');
  }
  if (!usable) {
    throw new Error('finality lags too far behind the best block to sign a spend');
  }
  const era = api.registry.createType('ExtrinsicEra', {
    current: Number(finalized), period: Number(effectiveEraPeriod),
  });
  await tx.signAsync(pair, { nonce: accountNonce.toString(), blockHash: head, era, ...(tipRaw > 0n ? { tip: tipRaw.toString() } : {}) });
  return {
    txHash: tx.hash.toHex(),
    accountNonce,
    eraBirth: finalized,
    eraPeriod: effectiveEraPeriod,
    requestedEraPeriod: eraPeriod,
    ...(maxValidBlock !== null && maxValidBlock !== undefined
      ? { maxValidBlock: BigInt(maxValidBlock) } : {}),
    tipRaw,
    bytes: tx.toU8a(),
  };
}

// Finalized-evidence poller for one prepared open. Cheap polls read
// finalized height + account nonce; the era-window block scan for the
// channel id runs only once the nonce is consumed, and each height is
// scanned at most once.
async function fetchReaderJson(url, timeoutMs) {
  const r = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': 'technocore-open-evidence/1.0' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

// Signer/nonce extraction for a signed extrinsic, tolerant of
// Polkadot codec objects and plain test doubles. Returns nulls
// when either cannot be proven; callers must fail closed then.
export function extrinsicSignerNonce(ex) {
  if (!ex || ex.isSigned === false) return { signer: null, nonce: null };
  let signer = null;
  try {
    const raw = ex.signer?.toString?.() ?? ex.signer;
    if (raw && raw !== '[object Object]') signer = String(raw);
  } catch { signer = null; }
  let nonce = null;
  try {
    const raw = ex.nonce?.toNumber?.() ?? ex.nonce?.toString?.() ?? ex.nonce;
    if (raw !== null && raw !== undefined && /^\d+$/.test(String(raw))) {
      nonce = BigInt(String(raw));
    }
  } catch { nonce = null; }
  return { signer, nonce };
}

// Find a different signed extrinsic from the same account that
// consumed the prepared nonce (the auto-recover/worker nonce
// race). Hash identity alone cannot prove this: signer and nonce
// must both match exactly, and the hash must differ.
export function findNonceReplacement(extrinsics, { address, accountNonce, txHash }) {
  const wantNonce = accountNonce === null || accountNonce === undefined
    ? null : BigInt(accountNonce);
  if (!address || wantNonce === null) return null;
  const list = extrinsics || [];
  for (let i = 0; i < list.length; i++) {
    const ex = list[i];
    let hash = null;
    try { hash = ex.hash?.toHex?.() || String(ex.hash || ''); } catch { hash = null; }
    if (!hash || hash.toLowerCase() === String(txHash).toLowerCase()) continue;
    const { signer, nonce } = extrinsicSignerNonce(ex);
    if (signer === String(address) && nonce !== null && nonce === wantNonce) {
      return { index: i, txHash: hash.toLowerCase() };
    }
  }
  return null;
}

function readerRows(payload) {
  return Array.isArray(payload) ? payload
    : Array.isArray(payload?.data) ? payload.data
    : Array.isArray(payload?.transactions) ? payload.transactions
    : Array.isArray(payload?.items) ? payload.items
    : Array.isArray(payload?.results) ? payload.results : [];
}

// Best-effort reader lookup for the block that consumed our nonce
// with a different tx. The reader only supplies a block hash;
// replacement proof still comes from inspecting that block on
// chain (signer, nonce, hash, channel events, finality).
function readerNonceBlockHash(payload, { txHash, address, accountNonce }) {
  if (accountNonce === null || accountNonce === undefined) return null;
  const wantNonce = String(BigInt(accountNonce));
  for (const row of readerRows(payload)) {
    const hash = String(row?.hash || row?.txHash || row?.extrinsicHash || '').toLowerCase();
    if (!hash || hash === String(txHash).toLowerCase()) continue;
    const sender = row?.sender || row?.from || row?.address || null;
    if (!sender || String(sender) !== String(address)) continue;
    const nonce = row?.nonce ?? row?.accountNonce ?? row?.extrinsicNonce;
    if (nonce === null || nonce === undefined || String(nonce) !== wantNonce) continue;
    const blockHash = String(row?.blockHash || row?.block_hash || '');
    if (/^0x[0-9a-f]{64}$/i.test(blockHash)) return blockHash;
  }
  return null;
}

function readerTxBlockHash(payload, { txHash, address }) {
  const rows = Array.isArray(payload) ? payload
    : Array.isArray(payload?.data) ? payload.data
    : Array.isArray(payload?.transactions) ? payload.transactions
    : Array.isArray(payload?.items) ? payload.items
    : Array.isArray(payload?.results) ? payload.results : [];
  const want = String(txHash).toLowerCase();
  for (const row of rows) {
    const hash = String(row?.hash || row?.txHash || row?.extrinsicHash || '').toLowerCase();
    if (hash !== want) continue;
    if (row?.sender && String(row.sender) !== String(address)) continue;
    if (row?.section && String(row.section) !== 'computeChannel') continue;
    const method = String(row?.method || row?.call || row?.callName || '')
      .replace(/[^a-z]/gi, '').toLowerCase();
    if (method && !['forceopen', 'forceopenchannel', 'openchannel', 'acceptoffer'].includes(method)) continue;
    const blockHash = String(row?.blockHash || row?.block_hash || '');
    if (/^0x[0-9a-f]{64}$/i.test(blockHash)) return blockHash;
  }
  return null;
}

export function makeOpenEvidence({
  api, address, prepared, rpcTimeoutMs = 10_000,
  readers = [], fetchJsonImpl = fetchReaderJson,
  readerTimeoutMs = 3_000,
}) {
  // Every RPC leg is timeout-bounded: a hung HTTPS/WSS connection
  // with no error must never wedge the broadcast loop (observed
  // 2026-12-24 local PC: w1 silent 6+ min after broadcast round 27
  // holding supervisor open_lock, w0 queued behind it).
  const rpc = (promise, label) => withTimeout(promise, rpcTimeoutMs, label);
  const scanned = new Set();
  const eraBirth = Number(prepared.eraBirth);
  const eraEnd = eraBirth + Number(prepared.eraPeriod);
  return async function openEvidence() {
    const finHash = await rpc(api.rpc.chain.getFinalizedHead(), 'evidence getFinalizedHead');
    const [finHeader, bestHeader, acct] = await Promise.all([
      rpc(api.rpc.chain.getHeader(finHash), 'evidence getHeader(finalized)'),
      rpc(api.rpc.chain.getHeader(), 'evidence getHeader(best)'),
      rpc(api.query.system.account(address), 'evidence account'),
    ]);
    const finalizedBlock = finHeader.number.toNumber();
    const bestBlock = bestHeader.number.toNumber();
    const accountNonceNow = acct.nonce.toNumber();
    const out = {
      finalizedBlock, bestBlock, accountNonceNow,
      channelId: null, ackDeadline: null, txStatus: 'unknown',
    };
    if (BigInt(accountNonceNow) <= BigInt(prepared.accountNonce)) return out;
    // Nonce consumed: this tx (or a same-nonce replacement, which our
    // journal invariant forbids) landed. Reader exact-tx lookup is
    // first: live 2026-12-25 a force-open tx was included and
    // successful in the reader within seconds, while sequential
    // era-window RPC block scans kept timing out / returning a zero
    // parent hash for five minutes, holding open_lock and starving
    // the other slots. The reader only supplies the block hash;
    // channelId/ackDeadline still come from chain events in that
    // exact block, never from reader params.
    const inspectBlock = async (hash, height = null) => {
      const block = await rpc(api.rpc.chain.getBlock(hash), 'evidence getBlock');
      const extrinsics = block.block.extrinsics;
      let idx = extrinsics.findIndex(
        (ex) => ex.hash.toHex().toLowerCase() === String(prepared.txHash).toLowerCase(),
      );
      // Block height from the scan position or the block header
      // itself (reader fast-path). Finality of this height decides
      // whether a dispatch failure is proven (audit M2).
      let txHeight = height;
      if (txHeight === null || txHeight === undefined) {
        const headerNumber = block.block.header?.number;
        const parsed = headerNumber?.toNumber?.() ??
          (headerNumber !== undefined ? Number(headerNumber.toString()) : NaN);
        txHeight = Number.isFinite(parsed) ? parsed : null;
      }
      if (idx < 0) {
        // Our tx is not here. A different signed tx from this
        // account with the same nonce proves the journaled open
        // can never land -- but only once its block is finalized
        // and it opened no channel. Unfinalized stays unknown
        // (reorg could revive our tx); a channel-opening
        // replacement is an orphan-channel risk and also stays
        // fail-closed, never dead.
        const replacement = findNonceReplacement(extrinsics, {
          address, accountNonce: prepared.accountNonce, txHash: prepared.txHash,
        });
        if (!replacement) return false;
        const events = await rpc(api.query.system.events.at(hash), 'evidence events');
        const openedChannel = events.some(({ event, phase }) =>
          phase.isApplyExtrinsic &&
          phase.asApplyExtrinsic.toNumber() === replacement.index &&
          event.section === 'computeChannel' &&
          (event.method === 'ChannelOpened' || event.method === 'ForceOpenRequested'));
        out.txBlockHeight = txHeight;
        out.replacedByTxHash = replacement.txHash;
        if (openedChannel) {
          out.txStatus = 'nonce_replaced_channel_opened';
        } else if (txHeight !== null && txHeight <= finalizedBlock) {
          out.txStatus = 'nonce_replaced_finalized';
          out.txFinalized = true;
          if (height !== null) scanned.add(height);
        } else {
          out.txStatus = 'unknown';
        }
        return true;
      }
      const events = await rpc(api.query.system.events.at(hash), 'evidence events');
      out.txBlockHeight = txHeight;
      if (height !== null && height <= finalizedBlock) scanned.add(height);
      for (const { event, phase } of events) {
        if (!phase.isApplyExtrinsic || phase.asApplyExtrinsic.toNumber() !== idx) continue;
        if (event.section === 'computeChannel' &&
            (event.method === 'ChannelOpened' || event.method === 'ForceOpenRequested')) {
          const names = event.data.names || [];
          const at = names.indexOf('channelId');
          out.channelId = (at >= 0 ? event.data[at] : event.data[0])?.toHex?.() || null;
          const ackAt = names.indexOf('ackDeadline');
          if (ackAt >= 0) out.ackDeadline = event.data[ackAt]?.toString?.() || null;
        }
        if (event.section === 'system' && event.method === 'ExtrinsicFailed') {
          // Only a finalized failure proves the open dead. An
          // unfinalized block can be reorged away and the same
          // signed transaction can still land; calling it dead
          // here would free the journal for a second escrow open
          // (audit M2).
          out.txStatus = txHeight !== null && txHeight <= finalizedBlock
            ? 'failed' : 'in_block_unfinalized';
        }
      }
      if (out.channelId) out.txStatus = 'in_block';
      else if (!['failed', 'in_block_unfinalized'].includes(out.txStatus)) {
        out.txStatus = 'in_block_no_channel';
      }
      return true;
    };
    if (readers?.length) {
      const lookups = await Promise.allSettled(readers.map(async (base) => {
        const payload = await fetchJsonImpl(
          `${String(base).replace(/\/$/, '')}/api/accounts/${encodeURIComponent(address)}/transactions`,
          readerTimeoutMs);
        return {
          exact: readerTxBlockHash(payload, { txHash: prepared.txHash, address }),
          nonce: readerNonceBlockHash(payload, {
            txHash: prepared.txHash, address, accountNonce: prepared.accountNonce,
          }),
        };
      }));
      const exactHash = lookups.find((r) => r.status === 'fulfilled' && r.value?.exact)?.value?.exact;
      if (exactHash && await inspectBlock(exactHash)) return out;
      const nonceHash = lookups.find((r) => r.status === 'fulfilled' && r.value?.nonce)?.value?.nonce;
      if (nonceHash && nonceHash !== exactHash && await inspectBlock(nonceHash)) return out;
    }
    // A same-nonce replacement (auto-recover) can land after our
    // era window, so scan up to the best block, newest first.
    // Finalized heights are cached in `scanned`, and each poll
    // inspects a bounded number of new heights so a long-unknown
    // journal cannot wedge one evidence call forever.
    const to = bestBlock;
    let firstScanError = null;
    let inspected = 0;
    for (let n = to; n >= Math.max(0, eraBirth - 2); n--) {
      if (inspected >= 600) break;
      if (scanned.has(n)) continue;
      let hash;
      try {
        inspected++;
        hash = await rpc(api.rpc.chain.getBlockHash(n), 'evidence getBlockHash');
        if (await inspectBlock(hash, n)) return out;
      } catch (e) {
        // One bad height must not abort the whole poll: do not mark
        // it scanned, remember the first error, and keep scanning
        // lower heights where the channel event may live.
        firstScanError ||= e;
        continue;
      }
      if (n <= finalizedBlock) scanned.add(n);
      continue;
    }
    if (firstScanError && !out.channelId) throw firstScanError;
    out.txStatus = 'nonce_consumed_unscanned';
    return out;
  };
}

// Broadcast identical signed bytes over every submitter leg and poll
// finalized evidence. Rebroadcast only while no leg has proven pool
// import: once a leg returns the hash or the pool answers already-
// imported/temporarily-banned, identical rebroadcasts every 12s do
// not raise priority and can trigger 1012 bans (proof open
// 2026-12-24: 25 rounds of 1013). Imported txs get a slow 120s rescue
// rebroadcast in case the pool dropped them, plus one near era end.
// until opened / dead / unknown at the deadline. Submitters are
// {name, submit(bytes) -> hash}; evidence() is makeOpenEvidence-shaped.
export async function broadcastSignedOpen({
  prepared, submitters, evidence,
  sleep = sleepDefault, now = Date.now, log = () => {},
  pollMs = 6_000, rebroadcastMs = 12_000, submitTimeoutMs = 10_000,
  evidenceTimeoutMs = 25_000,
  maxMs = 360_000,
}) {
  const eraEnd = BigInt(prepared.eraBirth) + BigInt(prepared.eraPeriod);
  const started = now();
  let broadcasts = 0;
  let lastBroadcastAt = null;
  let lastEvidence = null;
  let imported = false;
  const broadcastErrors = [];

  const broadcastRound = async () => {
    broadcasts++;
    lastBroadcastAt = now();
    const results = await Promise.allSettled((submitters || []).map(async (s) => {
      const hash = await withTimeout(s.submit(prepared.bytes), submitTimeoutMs, s.name);
      const hex = typeof hash === 'string' ? hash : hash?.toHex?.();
      if (hex && hex.toLowerCase() !== String(prepared.txHash).toLowerCase()) {
        throw new Error(`${s.name} returned different hash ${hex}`);
      }
      return s.name;
    }));
    const ok = [];
    let roundImported = false;
    results.forEach((r, i) => {
      const name = submitters[i]?.name || `leg${i}`;
      if (r.status === 'fulfilled') {
        ok.push(name);
        roundImported = true;
      } else {
        const msg = String(r.reason?.message || r.reason).slice(0, 160);
        broadcastErrors.push(`${name}: ${msg}`);
        // Pool already knows this exact tx: imported, not failed.
        if (/already imported|temporarily banned|\b101[23]\b/i.test(msg)) {
          roundImported = true;
        }
        log(`   [open-transport] broadcast round ${broadcasts} ${name} error: ${msg}`);
      }
    });
    log(`   [open-transport] broadcast round ${broadcasts} tx=${prepared.txHash} legs-ok=${ok.join(',') || 'none'} imported=${roundImported}`);
    return { ok, imported: roundImported };
  };

  imported = (await broadcastRound()).imported;
  if (imported) {
    log('   [open-transport] tx imported in pool; rebroadcast paused (120s rescue / era-end only), polling evidence');
  }
  for (;;) {
    let ev = null;
    try {
      // Timeout-bounded like submit: evidence() RPC hanging with
      // no error previously wedged this loop forever past maxMs,
      // holding the supervisor open_lock and starving other
      // workers (local PC w1, broadcast round 27, 2026-12-24).
      // A timeout is just a failed poll; deadline logic below
      // still returns unknown at maxMs, journal stays prepared.
      ev = await withTimeout(evidence(), evidenceTimeoutMs, 'evidence');
      lastEvidence = ev;
    } catch (e) {
      log(`   [open-transport] evidence poll failed: ${String(e?.message || e).slice(0, 120)}`);
    }
    if (ev?.channelId) {
      return { outcome: 'opened', channelId: ev.channelId, ackDeadline: ev.ackDeadline || null,
        txHash: prepared.txHash, broadcasts, broadcastErrors, imported, evidence: ev };
    }
    if (ev?.txStatus === 'nonce_replaced_finalized' && !ev?.channelId &&
        (ev.txFinalized === true ||
         (ev.txBlockHeight !== null && ev.txBlockHeight !== undefined &&
          ev.finalizedBlock !== null && ev.finalizedBlock !== undefined &&
          Number(ev.txBlockHeight) <= Number(ev.finalizedBlock)))) {
      // A different finalized tx consumed our nonce without
      // opening a channel: this open can never land. Anything
      // short of finalized proof stays unknown below.
      return { outcome: 'dead', reason: 'nonce consumed by different finalized tx',
        txHash: prepared.txHash, broadcasts, broadcastErrors, imported, evidence: ev };
    }
    if (ev?.txStatus === 'failed' &&
        (ev.txBlockHeight === null || ev.txBlockHeight === undefined ||
         ev.finalizedBlock === null || ev.finalizedBlock === undefined ||
         Number(ev.txBlockHeight) <= Number(ev.finalizedBlock))) {
      return { outcome: 'dead', reason: 'tx dispatch failed on chain',
        txHash: prepared.txHash, broadcasts, broadcastErrors, imported, evidence: ev };
    }
    if (ev && ev.finalizedBlock !== null && ev.finalizedBlock !== undefined &&
        ev.accountNonceNow !== null && ev.accountNonceNow !== undefined &&
        BigInt(ev.accountNonceNow) <= BigInt(prepared.accountNonce) &&
        BigInt(ev.finalizedBlock) > eraEnd) {
      return { outcome: 'dead', reason: 'nonce unconsumed and finality past mortal era',
        txHash: prepared.txHash, broadcasts, broadcastErrors, imported, evidence: ev };
    }
    if (now() - started >= maxMs) {
      return { outcome: 'unknown', reason: `open outcome unproven after ${maxMs}ms`,
        txHash: prepared.txHash, broadcasts, broadcastErrors, imported, evidence: lastEvidence };
    }
    const eraUsable = !ev || ev.finalizedBlock === null || ev.finalizedBlock === undefined ||
      BigInt(ev.finalizedBlock) <= eraEnd - 2n;
    const nearEraEnd = ev?.finalizedBlock !== null && ev?.finalizedBlock !== undefined &&
      BigInt(ev.finalizedBlock) >= eraEnd - 16n;
    const sinceBroadcast = lastBroadcastAt === null ? Infinity : now() - lastBroadcastAt;
    const shouldRebroadcast = eraUsable && (
      (!imported && sinceBroadcast >= rebroadcastMs) ||
      (imported && nearEraEnd && sinceBroadcast >= rebroadcastMs) ||
      (imported && sinceBroadcast >= 120_000));
    if (shouldRebroadcast) {
      imported = (await broadcastRound()).imported || imported;
      continue;
    }
    await sleep(pollMs);
  }
}
