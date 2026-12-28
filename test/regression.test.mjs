import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { journalDecision } from '../lib/journal.mjs';
import { reconcileDecision } from '../lib/guard.mjs';
import { verifySignedOffers } from '../lib/offer-verify.mjs';
import { guardedCloseSubmit, requireSettledClose } from '../lib/close-delivery.mjs';

const spend = fs.readFileSync(new URL('../spend_multiturn.mjs', import.meta.url), 'utf8');

test('bug2: ack timeout recorded once (outcomeRecorded guard)', () => {
  assert.match(spend, /ackErr\.outcomeRecorded = true/);
  assert.match(spend, /!e\?\.outcomeRecorded/);
});

test('bug3: dry-run never resumes; clear-pending flow retained', () => {
  assert.match(spend, /\[dry-run\] Open journal present; resume skipped/);
  assert.match(spend, /Resume suppressed/);
  assert.match(spend, /opts\.clearPending && journal\?\.txHash/);
});

test('bug4: failed tx dead only when failure block finalized', () => {
  const j = { state: 'prepared' };
  assert.equal(journalDecision({ journal: j, txStatus: 'failed', txBlock: 99, finalizedBlock: 10 }).outcome, 'unknown');
  assert.equal(journalDecision({ journal: j, txStatus: 'failed', txBlock: 99, finalizedBlock: 99 }).outcome, 'dead');
  assert.equal(journalDecision({ journal: j, txStatus: 'failed' }).outcome, 'unknown');
  assert.equal(reconcileDecision({ txStatus: 'failed', beforeIds: [], afterIds: [], txBlock: 99, finalizedBlock: 10 }).outcome, 'unknown');
  assert.equal(reconcileDecision({ txStatus: 'failed', beforeIds: [], afterIds: [], txBlock: 99, finalizedBlock: 100 }).outcome, 'not_opened');
});

test('bug5: forged offer rows dropped, valid kept', () => {
  const rows = [
    { offer: { miner: 'good' }, minerSignature: 'sig-good' },
    { offer: { miner: 'bad' }, minerSignature: 'forged' },
    { offer: { miner: 'none' } },
  ];
  const kept = verifySignedOffers(rows, {
    genesisHash: new Uint8Array(32),
    sessionOfferMessage: (g, offer) => offer.miner,
    verify: (key, msg, sig) => sig === `sig-${msg}`,
    decodeAddress: (m) => m,
  });
  assert.deepEqual(kept.map((r) => r.offer.miner), ['good']);
  assert.match(spend, /verifySignedOffers\(indexerGroups\.flat\(\)/);
  assert.match(spend, /verifySignedOffers\(directOffers/);
});

test('bug6: empty close reply errors, never implicit forceSettle', async () => {
  assert.throws(() => requireSettledClose(null), /no settled result/);
  await assert.rejects(() => guardedCloseSubmit(async () => null)(), /forceSettle/);
  assert.deepEqual(await guardedCloseSubmit(async () => ({ txHash: '0x1' }))(), { txHash: '0x1' });
  assert.match(spend, /guardedCloseSubmit/);
});

const claim = fs.readFileSync(new URL('../claim_async.mjs', import.meta.url), 'utf8');
const recover = fs.readFileSync(new URL('../recover.mjs', import.meta.url), 'utf8');

test('audit1: stale-receipt poll exit gated on rotation opt-in', () => {
  assert.match(claim, /FLOP_CLAIM_STALE_RECEIPT_ROTATE === '1' && staleReceiptPollExit\(/);
});

test('audit2: confirmed journal persists channel window strings', () => {
  assert.match(spend, /openedAt: String\(opened\.openedAt\)/);
  assert.match(spend, /maxDuration: String\(opened\.maxDuration\)/);
  assert.match(spend, /expiryBlock: String\(BigInt\(opened\.openedAt\) \+ BigInt\(opened\.maxDuration\)\)/);
});

test('audit3: hung-leg exhausted path may force-settle, chain Open rechecked', async () => {
  assert.match(spend, /hungLegExhausted: true/);
  assert.match(spend, /closeInFlight: hungLegExhausted \? false/);
  const { forceSettleDecision } = await import('../lib/force-settle.mjs');
  const base = { enabled: true, hasClaim: true, evidencePresent: true, escrowRaw: 100n, feeRaw: 1n };
  assert.equal(forceSettleDecision({ ...base, stateName: 'open', closeInFlight: false }).action, 'force-settle');
  assert.equal(forceSettleDecision({ ...base, stateName: 'settling', closeInFlight: false }).action, 'skip');
  assert.equal(forceSettleDecision({ ...base, stateName: 'open', closeInFlight: true }).action, 'skip');
});

test('audit4: finalize skips cleanly when free balance cannot cover fee', () => {
  assert.match(recover, /freeBal <= fFee/);
  assert.match(recover, /too low for finalize fee\+tip/);
});

test('audit5: direct offer log shows verified/total', () => {
  assert.match(spend, /direct=\$\{verifiedDirect\.length\}\/\$\{directOffers\.length\}/);
});
