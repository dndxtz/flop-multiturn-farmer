#!/usr/bin/env node
// claim_async.mjs — Async auto-retry FLOP Testnet faucet claimer (Node >= 22).
// Safety design:
//   * Passphrase is NEVER passed via CLI args. Resolution order:
//     FLOP_PASSPHRASE_STDIN=1 (one stdin line, used by farm), --passphrase-file,
//     legacy TECHNOCORE_PASS env (manual use only), or hidden prompt.
//   * Claim nonce is persisted to ~/.flop/claim-state.json before the first
//     POST and reused on restart, so same-nonce retries survive process death.
//   * Verifies /chain (network=testnet + pinned genesis) before signing.
//   * Outcome model mirrors the official SDK: only queue:"busy" faucet_busy
//     retries the same nonce; other faucet_busy advances nonce+1; definitive
//     unpaid failures take a fresh nonce; ambiguous outcomes are `unknown`
//     (state + receipt preserved, no blind re-POST).
//   * Async receipt is persisted (0600) and polling resumes after restart.
//   * With a saved receipt, each session first sends ONE identical
//     re-POST (same address+nonce+signature+async:true) to reconcile:
//     the official SDK/llms.txt idempotency contract says repeating the
//     identical POST never pays twice and a fresh nonce is only for
//     after a final outcome. This un-sticks claims whose receipt-status
//     endpoint returns gateway 502s while the claim record itself is
//     still reconcilable (observed 2026-12-22). Never re-POST per poll;
//     only queue:"busy"/signing_held answers repeat the identical
//     re-POST after exact Retry-After within the tries budget.
//   * Stale-receipt escape hatch is DISABLED by default. Official
//     guidance (https://flop.network/llms.txt, @flop-labs/sdk) says a
//     new nonce is used only after a final result, and a 502 without
//     reason "transfer_failed" is not final. Set
//     FLOP_CLAIM_STALE_RECEIPT_ROTATE=1 to re-enable the old rotation
//     (receipt >= 2h old, three HTTP 502 outcomes, no balance increase).
//     While disabled, the 502 evidence is still recorded and logged.
//   * Long-running background mode (--max-duration-sec) keeps one
//     claim session alive through exact Retry-After busy waits and
//     receipt-poll cycles until success, a definitive stop, or the
//     duration budget expires. The budget covers the whole session,
//     including any low_balance wait before the first POST. It never
//     parallelizes claim POSTs.
//   * Stops immediately on Cloudflare 429 / ip_cooldown / agent_spend_missing to avoid throttling.
//   * Displays before/after balance and retry summary.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  claimChainRetryPlan, claimDecision, claimPollDecision, claimPollWaitMs, claimReconcileDecision, claimRetryAfterSec, claimWaitMs, debugLog, expandHome, formatFlop, getConfig, getPassphrase,
  isPinnedTestnetGenesis, isValidClaimReceipt, nextClaimNonce, numArg,
  splitList, staleReceiptDecision, claimStaleReceiptMinAgeMs, nextNonJson502Count, staleReceiptPollExit, toRawBigInt,
} from './lib/common.mjs';
import { clearClaimState, loadClaimState, resolveClaimNonce, saveClaimState } from './lib/state.mjs';

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function b58Encode(buf) {
  let n = BigInt('0x' + (buf.length ? buf.toString('hex') : '0'));
  let out = '';
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  let zeros = 0;
  while (zeros < buf.length && buf[zeros] === 0) zeros++;
  return '1'.repeat(zeros) + out;
}

function blake2b(data, outLen) {
  return crypto.createHash('blake2b512').update(data).digest().subarray(0, outLen);
}

function ss58FromPub32(pub32) {
  const payload = Buffer.concat([Buffer.from([42]), pub32]);
  const checksum = blake2b(Buffer.concat([Buffer.from('SS58PRE'), payload]), 2);
  return b58Encode(Buffer.concat([payload, checksum]));
}

async function httpJson(url, body, timeoutMs = 30_000, extraHeaders = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      redirect: 'error', // never follow redirects with claim/receipt traffic
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined
        ? { accept: 'application/json', 'user-agent': 'technocore-claim-async/1.0', ...extraHeaders }
        : { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'technocore-claim-async/1.0', ...extraHeaders },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json = {};
    let isJson = false;
    try {
      json = text ? JSON.parse(text) : {};
      isJson = text.trim().startsWith('{') || text.trim().startsWith('[');
    } catch (e) { debugLog('claim', e); json = { raw: text.slice(0, 240) }; }
    return { status: res.status, json, headers: res.headers, isJson };
  } catch (e) {
    return { status: 0, json: { error: String(e?.message || e) }, headers: new Headers(), isJson: false };
  } finally {
    clearTimeout(timer);
  }
}

async function rpcBalanceRaw(address, readers) {
  try {
    const r = await readerGet(`/api/accounts/${address}`, readers);
    if (r && r.balance !== undefined) return toRawBigInt(r.balance);
  } catch (e) { debugLog('claim', e); }
  // Unknown, not zero: a reader outage must never read as an empty
  // balance (it fed the stale-receipt escape as "balance did not
  // increase" and could rotate a live receipt).
  return null;
}

async function readerGet(apiPath, readers) {
  for (const base of readers) {
    const r = await httpJson(base.replace(/\/$/, '') + apiPath, undefined, 15_000);
    if (r.status === 200 && !r.json.error) return r.json;
  }
  return null;
}

function parseArgs(argv) {
  const opts = {
    key: path.join(os.homedir(), '.technocore', 'identity.pem'),
    passphraseFile: null,
    maxTries: Math.max(1, Math.floor(numArg(process.env.FLOP_TRIES, 40))),
    defaultWaitSec: Math.max(5, Math.floor(numArg(process.env.FLOP_WAIT_SEC, 30))),
    minWait: Math.max(15, Math.floor(numArg(process.env.FLOP_MIN_WAIT, 15))),
    statusOnly: false,
    maxDurationSec: Math.max(0, Math.floor(numArg(
      process.env.FLOP_CLAIM_MAX_DURATION_SEC, 0))),
    nonce: null,
    state: path.join(os.homedir(), '.flop', 'claim-state.json'),
    fresh: false,
    address: null,
    faucet: null,
    readers: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--key' && argv[i + 1]) opts.key = expandHome(argv[++i]);
    else if (a === '--passphrase-file' && argv[i + 1]) opts.passphraseFile = expandHome(argv[++i]);
    else if (a === '--tries' && argv[i + 1]) opts.maxTries = Math.max(1, Math.floor(numArg(argv[++i], opts.maxTries)));
    else if (a === '--nonce' && argv[i + 1]) opts.nonce = String(argv[++i]);
    else if (a === '--min-wait' && argv[i + 1]) opts.minWait = Math.max(15, Math.floor(numArg(argv[++i], opts.minWait)));
    else if (a === '--max-duration-sec' && argv[i + 1]) opts.maxDurationSec = Math.max(0, Math.floor(numArg(argv[++i], opts.maxDurationSec)));
    else if (a === '--status') opts.statusOnly = true;
    else if (a === '--state' && argv[i + 1]) opts.state = expandHome(argv[++i]);
    else if (a === '--fresh') opts.fresh = true;
    else if (a === '--address' && argv[i + 1]) opts.address = String(argv[++i]);
    else if (a === '--faucet' && argv[i + 1]) opts.faucet = String(argv[++i]).replace(/\/$/, '');
    else if (a === '--reader' && argv[i + 1]) opts.readers = splitList(argv[++i]);
    else if (a === '-h' || a === '--help') {
      console.log('Usage: node claim_async.mjs [--key PATH] [--passphrase-file PATH] [--tries N] [--max-duration-sec SEC] [--min-wait SEC] [--nonce N] [--state PATH] [--fresh] [--faucet URL] [--reader URLS] [--status [--address SS58]]');
      process.exit(0);
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  // The duration budget covers the whole session, including any
  // low_balance wait before the first POST (audit M7): computing
  // the deadline after that wait let a non-open faucet hold this
  // process past --max-duration-sec indefinitely.
  const claimDeadline = opts.maxDurationSec > 0
    ? Date.now() + opts.maxDurationSec * 1000 : null;
  const config = getConfig();
  const FAUCET = opts.faucet || config.faucet;
  const READERS = opts.readers || config.readers;

  // Read-only status for a known address needs no identity or passphrase.
  let address = opts.statusOnly ? opts.address : null;
  let priv = null;
  if (!address) {
    if (!fs.existsSync(opts.key)) {
      console.error(`Identity not found: ${opts.key}\nRun init first: node init_did.mjs`);
      process.exit(1);
    }

    let pass = '';
    if (process.env.FLOP_PASSPHRASE_STDIN === '1') {
      pass = await getPassphrase(`Passphrase for ${opts.key}: `);
    } else if (opts.passphraseFile) {
      pass = fs.readFileSync(opts.passphraseFile, 'utf8').replace(/\r?\n$/, '');
    } else {
      pass = await getPassphrase(`Passphrase for ${opts.key}: `);
    }

    try {
      priv = crypto.createPrivateKey({ key: fs.readFileSync(opts.key), passphrase: pass, format: 'pem' });
    } catch (e) {
      console.error(`Failed to decrypt identity (${e.code || e.message}) — check your passphrase.`);
      process.exit(1);
    }

    const spki = crypto.createPublicKey(priv).export({ type: 'spki', format: 'der' });
    const pub32 = spki.subarray(spki.length - 32);
    address = ss58FromPub32(pub32);
  }

  const fetchChainWithRetry = async () => {
    const plan = claimChainRetryPlan({
      maxDurationSec: opts.maxDurationSec,
      statusOnly: opts.statusOnly,
    });
    let last;
    for (let i = 1; i <= plan.attempts; i++) {
      last = await httpJson(`${FAUCET}/chain`);
      if (last.status === 200 || ![0, 502, 503, 504].includes(last.status)) return last;
      if (i < plan.attempts) {
        console.log(`   [/chain ${i}/${plan.attempts}] HTTP ${last.status} — waiting ${plan.waitMs / 1000}s before retry...`);
        await sleep(plan.waitMs);
      }
    }
    return last;
  };
  const [balBefore, chainRes, limRes, spend] = await Promise.all([
    rpcBalanceRaw(address, READERS),
    fetchChainWithRetry(),
    httpJson(`${FAUCET}/limits`),
    readerGet(`/api/accounts/${address}/inference-spend`, READERS),
  ]);

  if (chainRes.status !== 200 || chainRes.json.network !== 'testnet' ||
      !isPinnedTestnetGenesis(chainRes.json.genesisHash)) {
    console.error(`Failed to verify pinned testnet /chain (HTTP ${chainRes.status}, network=${chainRes.json?.network}, genesis=${chainRes.json?.genesisHash ?? '?'}). Aborting for safety.`);
    process.exit(1);
  }

  const genesis = chainRes.json.genesisHash;
  const f = limRes.json?.faucet || {};
  console.log(`SS58 Address   : ${address}`);
  console.log(`Balance before : ${balBefore === null ? 'unknown (reader unreachable)' : `${formatFlop(balBefore)} FLOP`}`);
  console.log(`Faucet         : status=${f.status ?? '?'} · pending=${f.pendingGrants ?? '?'}`);
  if (spend) {
    console.log(`Spend settled  : ${formatFlop(toRawBigInt(spend.totalSpentRaw || 0))} FLOP (${spend.settledChannels}/${spend.channelCount} channel)`);
  }

  if (opts.statusOnly) {
    const saved = loadClaimState(opts.state);
    if (saved && saved.address === address) {
      console.log(`Saved claim    : nonce state present (${saved.attempts} attempts so far, updated ${saved.updatedAt || '?'})`);
    }
    console.log('\n(--status: no claim sent)');
    return;
  }

  // If the faucet is low_balance / not open, poll GET /limits
  // every 60s (safe, no POST spam), but never past the session
  // duration budget: cap each wait at the remaining budget and
  // stop at the deadline with no POST sent and saved state intact.
  let waitLow = 0;
  let curStatus = f.status;
  const exitAtLowBalanceDeadline = () => {
    console.error(`Reached max claim duration ${opts.maxDurationSec}s while faucet status is ${curStatus}; no claim POST was sent in this session and any saved claim state in ${opts.state} was left untouched. Rerunning resumes it automatically.`);
    process.exit(1);
  };
  while (curStatus && curStatus !== 'open') {
    if (claimDeadline && Date.now() >= claimDeadline) {
      exitAtLowBalanceDeadline();
    }
    waitLow++;
    const waitMs = claimDeadline
      ? Math.min(60_000, Math.max(0, claimDeadline - Date.now()))
      : 60_000;
    const nowStr = new Date().toLocaleTimeString('id-ID', { hour12: false });
    console.log(`[${nowStr}] Faucet is ${curStatus} (waiting for refill, check #${waitLow}) — re-checking /limits in ${Math.ceil(waitMs / 1000)}s...`);
    await sleep(waitMs);
    if (claimDeadline && Date.now() >= claimDeadline) {
      exitAtLowBalanceDeadline();
    }
    const l2 = await httpJson(`${FAUCET}/limits`);
    if (l2.status === 429) {
      const ra = claimRetryAfterSec(l2.headers, l2.json);
      console.error(`STOP [429] reason=limits_rate_limited retry_after_seconds=${ra || 0}: do not retry until cooldown expires.`);
      process.exit(1);
    }
    curStatus = l2.json?.faucet?.status || curStatus;
  }
  if (waitLow > 0) console.log('Faucet is OPEN! Starting claim now...');

  const saved = opts.fresh ? null : loadClaimState(opts.state);
  const resolved = resolveClaimNonce({ explicitNonce: opts.nonce, saved, address });
  let nonce = resolved.nonce;
  let totalAttempts = resolved.attempts;
  // A saved receipt belongs to the saved nonce only; resume polling it
  // before any new POST so a queued grant is never submitted twice.
  let receipt = (!opts.fresh && saved && saved.address === address &&
    saved.nonce === nonce && isValidClaimReceipt(saved.receipt))
    ? saved.receipt : null;
  if (resolved.reused) {
    console.log(`Resuming saved claim nonce (${totalAttempts} attempts so far) from ${opts.state}` +
      (receipt ? ' with saved async receipt (one identical re-POST to reconcile, then polling)' : ''));
  }
  // Receipt metadata for the stale-receipt escape hatch. Legacy
  // receipts get their saved updatedAt as the creation evidence and
  // the current balance as balance-before; missing evidence can
  // never rotate on the first upgraded run.
  let receiptCreatedAt = receipt
    ? (saved.receiptCreatedAt || saved.updatedAt || new Date().toISOString())
    : null;
  let balanceBeforeRaw = receipt
    ? (saved.balanceBeforeRaw ||
       (balBefore === null ? null : String(balBefore))) : null;
  let nonJson502Count = receipt ? (saved.nonJson502Count || 0) : 0;
  let lastNonJson502At = receipt ? saved.lastNonJson502At : null;
  let lastClaimOutcome = saved?.lastClaimOutcome || null;
  const persist = () => saveClaimState(opts.state, {
    address, nonce, attempts: totalAttempts, receipt,
    receiptCreatedAt, balanceBeforeRaw, nonJson502Count,
    lastNonJson502At, lastClaimOutcome,
  });
  const noteClaimOutcome = (r) => {
    const reason = String(r.json?.reason || r.json?.error || `http_${r.status}`);
    lastClaimOutcome = `http_${r.status}:${r.isJson ? 'json' : 'non-json'}:${reason}`.slice(0, 80);
    const nextCount = nextNonJson502Count(nonJson502Count, {
      status: r.status, isJson: r.isJson, hasReceipt: Boolean(receipt),
    });
    if (nextCount > nonJson502Count) {
      lastNonJson502At = new Date().toISOString();
    } else if (nextCount === 0 && nonJson502Count > 0) {
      lastNonJson502At = null;
    }
    // JSON 503 faucet_busy / signing_held keeps the streak: only a
    // healthy origin answer (200/202 JSON, final 4xx) resets it.
    nonJson502Count = nextCount;
    persist();
  };
  let staleEscapeUsed = false;
  const maybeRotateStaleReceipt = async () => {
    if (!receipt || staleEscapeUsed) return false;
    const balanceNowRaw = await rpcBalanceRaw(address, READERS);
    const targetRefill = Number(process.env.FLOP_CLAIM_TARGET_REFILL || 10);
    // Ignore small concurrent auto-recover refunds (<90% of a 10 FLOP
    // minimum claim) so recovering stuck escrow cannot block rotation
    // of a provably dead 502 receipt forever.
    const minClaimDeltaRaw = Number.isFinite(targetRefill) && targetRefill >= 10
      ? 9n * 10n ** 18n : 0n;
    const decision = staleReceiptDecision({
      receiptCreatedAt, balanceBeforeRaw,
      balanceNowRaw: balanceNowRaw === null ? null : String(balanceNowRaw),
      nonJson502Count,
      minClaimDeltaRaw,
      minAgeMs: claimStaleReceiptMinAgeMs(),
    });
    if (!decision.rotate) return false;
    if (process.env.FLOP_CLAIM_STALE_RECEIPT_ROTATE !== '1') {
      // Official contract: keep the same nonce/receipt until a final
      // outcome (200 included/finalized, or 502 transfer_failed).
      console.log(`   [claim-stale] receipt age ${(decision.ageMs / 3600000).toFixed(1)}h, ` +
        `${decision.nonJson502Count} HTTP 502 outcomes, balance did not increase; ` +
        'keeping the same nonce/receipt (stale-receipt rotation disabled; ' +
        'set FLOP_CLAIM_STALE_RECEIPT_ROTATE=1 to restore it)');
      return false;
    }
    const archivePath = `${opts.state}.stale-${Date.now()}.json`;
    try {
      const rawState = fs.readFileSync(opts.state, 'utf8');
      fs.writeFileSync(archivePath, rawState, { mode: 0o600 });
      try { fs.chmodSync(archivePath, 0o600); } catch { /* best-effort */ }
    } catch (e) {
      console.error(`Stale receipt evidence met, but archive failed (${e.message}); refusing to rotate without preserved state.`);
      return false;
    }
    console.log(`   [claim-stale] receipt age ${(decision.ageMs / 3600000).toFixed(1)}h, ` +
      `${decision.nonJson502Count} consecutive non-JSON 502 outcomes, balance did not increase; ` +
      `archived old state and rotating to a fresh nonce (values not logged)`);
    nonce = nextClaimNonce(nonce, 'fresh_nonce');
    receipt = null;
    receiptCreatedAt = null;
    balanceBeforeRaw = null;
    nonJson502Count = 0;
    lastNonJson502At = null;
    lastClaimOutcome = 'stale-receipt-escape';
    staleEscapeUsed = true;
    persist();
    return true;
  };
  // Persist before the first POST so a killed process resumes the same nonce.
  persist();
  if (claimDeadline && Date.now() >= claimDeadline) {
    console.error(`Reached max claim duration ${opts.maxDurationSec}s before the first claim attempt. Claim state saved in ${opts.state}; rerunning resumes it automatically.`);
    process.exit(1);
  }

  const useAsync = chainRes.json.asyncClaims === true;
  const buildPayload = (forceAsync = false) => {
    const msg = Buffer.from(`flop-faucet-agent/v1|${genesis}|${address}|${nonce}`, 'utf8');
    const signature = '0x' + crypto.sign(null, msg, priv).toString('hex');
    return { address, nonce, signature, ...((useAsync || forceAsync) ? { async: true } : {}) };
  };

  async function pollReceipt() {
    // Poll the saved receipt for up to 20m in-process. Transient status
    // failures (502/503/504/network/202) continue polling the SAME
    // receipt — no new POST, no fresh nonce. Exiting on the first 502
    // made every supervisor claim die in ~5s (2026-12-22). A 429 ends
    // the session instead (rate_limited, receipt preserved) so the
    // supervisor pauses rather than polling through the rate limit.
    const deadline = Math.min(Date.now() + 20 * 60_000,
      claimDeadline || Number.POSITIVE_INFINITY);
    let waitMs = 0;
    let polls = 0;
    let consecutiveErrors = 0;
    while (Date.now() < deadline) {
      if (waitMs > 0) await sleep(Math.min(waitMs, Math.max(0, deadline - Date.now())));
      if (Date.now() >= deadline) break;
      polls++;
      const r = await httpJson(`${FAUCET}/v1/testnet/agent-claims/status`, undefined, 30_000,
        { authorization: `Bearer ${receipt}` });
      noteClaimOutcome(r);
      // Rotation is opt-in (FLOP_CLAIM_STALE_RECEIPT_ROTATE=1); without
      // it, exiting the poll early would make the main loop re-POST
      // every ~30s and trigger a 429 ban. Keep polling the receipt.
      if (process.env.FLOP_CLAIM_STALE_RECEIPT_ROTATE === '1' && staleReceiptPollExit({
        status: r.status, receiptCreatedAt, nonJson502Count,
        staleEscapeUsed, minAgeMs: claimStaleReceiptMinAgeMs(),
      })) {
        // Stale-receipt evidence is complete: hand back to the main
        // loop now (unknown outcome) so maybeRotateStaleReceipt()
        // runs its fail-closed balance check instead of burning
        // the rest of the 20-minute poll loop.
        console.log('   [claim-poll] stale receipt evidence complete; ' +
          'returning to main loop for stale-receipt check');
        return { r, hadReceipt: true };
      }
      if (r.json.receipt !== undefined && r.json.receipt !== receipt) {
        return { r: { status: 0, json: { error: 'claim status receipt mismatch' }, headers: r.headers }, hadReceipt: true };
      }
      if (claimPollDecision(r.status, r.json) === 'continue') {
        const ra = claimRetryAfterSec(r.headers, r.json);
        consecutiveErrors = (r.status === 0 || r.status === 408 || r.status >= 500)
          ? consecutiveErrors + 1 : 0;
        waitMs = claimPollWaitMs({
          retryAfterSec: ra, status: r.status, consecutiveErrors,
        });
        const reason = String(r.json.reason || r.json.error || `http_${r.status}`);
        console.log(`   [claim-poll ${polls}] HTTP ${r.status} ${reason} — receipt preserved, ` +
          `retrying status in ${(waitMs / 1000).toFixed(1)}s` +
          (ra > 0 && waitMs === ra * 1000
            ? ` (exact Retry-After ${ra}s)`
            : ra > 0 ? ` (Retry-After ${ra}s, error backoff floor)` : '') +
          ' (no new POST)');
        continue;
      }
      return { r, hadReceipt: true };
    }
    return {
      r: { status: 0, json: { error: 'async claim still pending after 20m receipt polling' }, headers: new Headers() },
      hadReceipt: true,
    };
  }

  // One identical re-POST per session when a receipt is saved (see header).
  let reconciled = false;
  async function reconcileReceipt() {
    reconciled = true;
    // Identical payload: same address+nonce, deterministic Ed25519
    // signature, async:true forced so it matches the original submit
    // even if /chain asyncClaims flaps.
    const r = await httpJson(`${FAUCET}/v1/testnet/agent-claims`, buildPayload(true), 45_000);
    noteClaimOutcome(r);
    const decision = claimReconcileDecision(r.status, r.json);
    const reason = String(r.json.reason || r.json.error || `http_${r.status}`);
    const ra = claimRetryAfterSec(r.headers, r.json);
    console.log(`   [claim-reconcile] identical re-POST (same nonce, idempotent) -> HTTP ${r.status} ${reason} (${decision})` +
      (ra > 0 ? ` Retry-After ${ra}s` : ''));
    if (decision === 'pending') {
      if (r.json.receipt !== receipt) {
        // Same nonce, replacement receipt: keep the earliest
        // receiptCreatedAt / balanceBeforeRaw (and 502 evidence)
        // for this nonce, or repeated dead receipts would reset
        // the stale-receipt timer forever.
        receiptCreatedAt = receiptCreatedAt || new Date().toISOString();
        balanceBeforeRaw = balanceBeforeRaw ??
          (balBefore === null ? null : String(balBefore));
      }
      receipt = r.json.receipt;
      persist(); // receipt durable before polling resumes
      console.log('   Claim still pending async (202) — receipt saved, polling status...');
      if (ra > 0) await sleep(claimPollWaitMs({ retryAfterSec: ra, status: r.status }));
      return pollReceipt();
    }
    if (decision === 'poll') {
      // Busy/gateway/unknown: state + receipt untouched, resume polling
      // after exactly Retry-After when the faucet sent one.
      if (ra > 0) await sleep(claimPollWaitMs({ retryAfterSec: ra, status: r.status }));
      return pollReceipt();
    }
    if (decision === 'busy_queue' || decision === 'busy_same') {
      // Attempt not forwarded / nothing reserved: the main loop waits
      // exactly Retry-After and retries; allow the next attempt to
      // re-POST identically again instead of locking into 20m receipt
      // polling (status route gateway-502 while POST answers busy).
      reconciled = false;
      return { r, hadReceipt: true, decisionOverride: decision };
    }
    // success / fresh_nonce / rate_limited are final for this attempt;
    // the main loop applies them (finalized marking, fresh nonce, stop).
    return { r, hadReceipt: true, decisionOverride: decision };
  }

  async function submitClaim() {
    if (receipt && !reconciled) return reconcileReceipt();
    if (receipt) return pollReceipt();
    const r = await httpJson(`${FAUCET}/v1/testnet/agent-claims`, buildPayload(), 45_000);
    noteClaimOutcome(r);
    if (r.status !== 202) return { r, hadReceipt: false };
    if (r.json.status !== 'pending' || r.json.success !== false ||
        !isValidClaimReceipt(r.json.receipt)) {
      // Invalid 202: outcome ambiguous, keep state, do not POST again.
      return {
        r: { status: 202, json: { error: 'invalid async claim receipt' }, headers: r.headers },
        hadReceipt: false,
      };
    }
    receipt = r.json.receipt;
    receiptCreatedAt = new Date().toISOString();
    balanceBeforeRaw = balBefore === null ? null : String(balBefore);
    nonJson502Count = 0;
    lastNonJson502At = null;
    persist(); // receipt durable before polling starts
    console.log('   Claim queued async (202) — receipt saved, polling status...');
    return pollReceipt();
  }

  await maybeRotateStaleReceipt();
  console.log(`\nStarting async claim (max ${opts.maxTries} tries` +
    (opts.maxDurationSec > 0 ? `, max duration ${opts.maxDurationSec}s` : '') +
    '; nonce persisted in claim state, not logged)');
  const startedAt = Date.now();
  let busyCount = 0;

  for (let attempt = 1; attempt <= opts.maxTries; attempt++) {
    const { r, hadReceipt, decisionOverride } = await submitClaim();
    const reason = String(r.json.reason || r.json.error || `http_${r.status}`);
    const decision = decisionOverride || claimDecision(r.status, r.json, { hadReceipt });
    totalAttempts++;

    if (decision === 'success') {
      // Mark finalized instead of deleting: a later run must take a fresh
      // nonce, never reuse one the faucet already paid (SDK nonce is
      // per-claim; same-nonce retry is only for unknown outcomes).
      // Refetch settled spend at payment time (audit H2): the
      // startup figure can be hours stale while workers kept
      // settling during a long background claim, and persisting it
      // as the baseline re-counts already-claimed escrow. Keep the
      // maximum proven figure; a failed refetch falls back to the
      // startup figure rather than guessing.
      let settledSpend = spend ? Number(toRawBigInt(spend.totalSpentRaw || 0)) / 1e18 : null;
      try {
        const freshSpend = await readerGet(`/api/accounts/${address}/inference-spend`, READERS);
        if (freshSpend) {
          const fresh = Number(toRawBigInt(freshSpend.totalSpentRaw || 0)) / 1e18;
          settledSpend = settledSpend === null ? fresh : Math.max(settledSpend, fresh);
        }
      } catch { /* startup figure remains the proven fallback */ }
      saveClaimState(opts.state, { address, nonce, attempts: totalAttempts, finalized: true, amount: Number(r.json.amount) || 0, settledSpend });
      const elapsedMin = ((Date.now() - startedAt) / 60000).toFixed(1);
      console.log(`\nCLAIM SUCCEEDED! +${r.json.amount} FLOP  tx=${r.json.txHash}`);
      await sleep(8000);
      const balAfter = await rpcBalanceRaw(address, READERS).catch((e) => { debugLog('claim', e); return balBefore; });
      console.log('------------------------------------------------');
      console.log(`Balance before : ${balBefore === null ? 'unknown' : `${formatFlop(balBefore)} FLOP`}`);
      console.log(`Balance now    : ${balAfter === null ? 'unknown' : `${formatFlop(balAfter)} FLOP`} (est. +${r.json.amount} FLOP)`);
      console.log(`Attempts       : ${busyCount}x busy in ~${elapsedMin} min (total ${attempt} reqs)`);
      console.log('Nonce          : (persisted in claim state, not logged)');
      console.log('------------------------------------------------');
      return;
    }

    if (decision === 'reject') {
      clearClaimState(opts.state);
      console.error(`REJECTED (HTTP ${r.status}): ${reason}`);
      if (/cooldown/i.test(reason)) console.error('-> Wait 24h (or use another IP). Do not retry.');
      else if (/spend/i.test(reason)) console.error('-> Settle at least 0.50 FLOP of inference first (node spend_multiturn.mjs), then claim again.');
      process.exit(1);
    }

    if (decision === 'unknown') {
      persist(); // nonce + receipt preserved for reconciliation
      if (receipt && await maybeRotateStaleReceipt()) {
        reconciled = false;
        continue;
      }
      if (claimDeadline && Date.now() < claimDeadline && attempt < opts.maxTries) {
        // Never reset reconciled=false here: re-POSTing every 30s
        // causes a Cloudflare 429 storm when a receipt is stuck or
        // rotation declined. Back off exponentially and honor Retry-After.
        const ra = claimRetryAfterSec(r.headers, r.json) || 0;
        const expMs = Math.min(180_000, 30_000 * Math.pow(2, Math.min(3, Math.max(0, attempt - 1))));
        const waitMs = Math.min(Math.max(expMs, ra * 1000), Math.max(0, claimDeadline - Date.now()));
        console.log(`   [claim-long] UNKNOWN outcome (HTTP ${r.status}): ${reason}; ` +
          `same nonce/receipt preserved, continuing in ${(waitMs / 1000).toFixed(1)}s ` +
          `(duration budget remains, no fresh claim)`);
        await sleep(waitMs);
        continue;
      }
      console.error(`UNKNOWN outcome (HTTP ${r.status}): ${reason}. Claim may still pay; ` +
        `state preserved in ${opts.state}. Re-run to reconcile the same nonce` +
        (receipt ? '/receipt' : '') + ' — do not sign a fresh claim.');
      process.exit(1);
    }

    if (decision === 'rate_limited') {
      persist();
      const ra = claimRetryAfterSec(r.headers, r.json);
      console.error(`STOP [429] reason=${reason || 'rate_limited'} retry_after_seconds=${ra || 0}: do not retry until cooldown expires.`);
      process.exit(1);
    }

    // busy_queue / busy_same retry the same nonce; busy_nonce advances +1;
    // fresh_nonce takes a fresh nonce. All persist before waiting.
    busyCount++;
    const oldNonce = nonce;
    nonce = nextClaimNonce(nonce, decision);
    if (nonce !== oldNonce) {
      receipt = null;
      receiptCreatedAt = null;
      balanceBeforeRaw = null;
      nonJson502Count = 0;
      lastNonJson502At = null;
      reconciled = false;
      console.log(`   ${reason}: nonce rotated (${decision}; values in claim state, not logged)`);
    }
    persist();
    const ra = claimRetryAfterSec(r.headers, r.json);
    // Exactly Retry-After, no added jitter/backoff (see claimWaitMs).
    const waitMs = claimWaitMs({ retryAfterSec: ra, defaultWaitSec: opts.defaultWaitSec, minWaitSec: opts.minWait });
    console.log(`[${attempt}/${opts.maxTries}] ${r.status} ${reason} (${decision}) — waiting ${(waitMs / 1000).toFixed(1)}s` +
      (ra > 0 ? ` (Retry-After ${ra}s)` : ' (default)') + ' then retrying...');
    if (attempt < opts.maxTries) {
      if (claimDeadline && Date.now() + waitMs >= claimDeadline) {
        await sleep(Math.max(0, claimDeadline - Date.now()));
        console.error(`Reached max claim duration ${opts.maxDurationSec}s. Claim state saved in ${opts.state}; rerunning resumes it automatically.`);
        process.exit(1);
      }
      await sleep(waitMs);
      continue;
    }
    console.error(`Reached max ${opts.maxTries} attempts. Claim state saved in ${opts.state}; rerunning resumes it automatically.`);
    process.exit(1);
  }

}

main().then(() => process.exit(0)).catch((e) => { console.error('FATAL:', e?.message || e); process.exit(1); });