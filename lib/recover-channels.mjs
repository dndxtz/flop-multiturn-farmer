// Lists an agent's unresolved compute channels for recover.mjs.
//
// The reader returns channels newest first, one page at a time. Reading
// only the first page hid expired channels older than the newest page,
// so their escrow was never refunded (live 2026-12-31: 38 channels,
// 35.65 FLOP). Every page is read here.
export const ACTIVE_READER_STATUSES = new Set(['open', 'pending_ack', 'pendingack', 'settling']);
export const RECOVER_PAGE_SIZE = 50;
export const RECOVER_MAX_PAGES = 100;
export const RECOVER_MAX_READER_FAILURES = 5;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// `complete` is false when the reader failed (or the page cap was hit)
// before the last page; `channels` then holds what was read so far. The
// failure budget is shared by all pages, so a bad reader cannot stretch
// the sweep. Listing is only a hint: recover.mjs re-reads every channel
// on chain before it signs anything.
export async function listUnresolvedChannels(agent, readers, {
  fetchImpl = fetch, sleep = wait, log = console.log,
  pageSize = RECOVER_PAGE_SIZE, maxPages = RECOVER_MAX_PAGES,
  maxFailures = RECOVER_MAX_READER_FAILURES, retryMs = 5000,
} = {}) {
  const byId = new Map();
  let failures = 0;
  let readerIndex = 0;
  let pages = 0;
  while (pages < maxPages) {
    let rows;
    let pagination;
    try {
      const reader = readers[readerIndex % readers.length];
      const res = await fetchImpl(
        `${reader}/api/compute-channels?agent=${agent}&limit=${pageSize}&offset=${pages * pageSize}`,
        { headers: { 'user-agent': 'flop-recover-standalone/1.0' }, signal: AbortSignal.timeout(20_000) });
      const body = await res.json();
      if (!Array.isArray(body?.data)) throw new Error('unexpected reader response');
      rows = body.data;
      pagination = body.pagination;
    } catch (e) {
      failures++;
      log(`   reader ${failures}/${maxFailures} failed (${String(e?.message || e).slice(0, 60)})...`);
      if (failures >= maxFailures) return { channels: active(byId), pages, complete: false };
      readerIndex++;
      await sleep(retryMs);
      continue;
    }
    pages++;
    const before = byId.size;
    for (const row of rows) {
      const id = String(row?.channelId || '').toLowerCase();
      if (id && !byId.has(id)) byId.set(id, row);
    }
    const more = typeof pagination?.hasMore === 'boolean'
      ? pagination.hasMore : rows.length >= pageSize;
    // A page with nothing new means the reader ignores the offset.
    if (!more || byId.size === before) return { channels: active(byId), pages, complete: true };
  }
  return { channels: active(byId), pages, complete: false };
}

function active(byId) {
  return [...byId.values()]
    .filter((c) => ACTIVE_READER_STATUSES.has(String(c?.status || '').toLowerCase()));
}
