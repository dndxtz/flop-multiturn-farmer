import './strategy-fixture.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import {
  applyHiddenInputChunk, atomicWriteJson, buildChildEnv, allowanceCapEstimate, allowanceRatioEstimate, candidateOrder, canonicalJobPlan, backgroundClaimDecision, claimDecision, claimPollDecision, claimPollWaitMs, claimReconcileDecision,
  createLineReader, effectiveChannelDuration, endpointHostBlocked, filterAndRankMiners, forceOpenPlan, formatFlop, getConfig, getFlagValue, hasSessionChallenge, isMinerSessionFailure, isSafeEndpoint, minerFinishTier, minerHistoryFactor, minerServingGate,
  adaptiveTurnPlan, dedupeSignedOffers, mergeSignedOffersBySource, isPinnedTestnetGenesis, parseOfferIndexerUrls, signedOfferMatches, validateSessionInfoProof, isValidClaimReceipt, minerAllowanceGate, nextClaimNonce, recipeTargetGn, numArg, offerSupportsTurns,
  adaptiveOutcomeProbability, cycleSustainabilityFactor, estimatedTurnsToTarget, gnPerTurnEstimate, jobEfficiencyScore, jobSizedEscrow, MIN_VOUCHER_ESTIMATE, liveOfferDecision, minerOutcomeRiskFactor, missingSpendOptions, normalizeHostname, parseFlopToRaw, parseSpendArgs, readJsonSafe, resolveOpenMode, resolveSpendOpenMode, recoverDecision, refillClaimDecision, refillEstimate, resolveChannelEscrowRaw, channelSettleOutcome, settlementVerification, servingJobPlan, servingRiskFactor, shouldClearClaimState, staleReceiptDecision, claimStaleReceiptMinAgeMs, nextNonJson502Count, staleReceiptPollExit, CLAIM_STALE_RECEIPT_MIN_AGE_MS, TESTNET_GENESIS_HASH, MAX_TURNS_LIMIT, parseServingMaxQueueEnv, SERVING_GATE, DEFAULT_SERVING_MAX_QUEUE,
} from '../lib/common.mjs';
import {
  farmStateResumable, loadClaimState, resolveClaimNonce, saveClaimState,
} from '../lib/state.mjs';
import { INITIAL_CONTEXT, PROMPTS, buildNaturalPrompt, estimateNaturalPromptTokens } from '../lib/dossier.mjs';
import { enrichMinerCaps, minerCapCandidate, stageLogger } from '../lib/miner_caps.mjs';

test('dispatch-dead miner is banned in spend; offer log names source', () => {
  const spend = fs.readFileSync(new URL('../spend_multiturn.mjs', import.meta.url), 'utf8');
  // Exact dispatch-failed miner banned 30m inside the dead branch,
  // before the candidate loop can move on to another miner.
  const deadAt = spend.indexOf("if (result.outcome === 'dead')");
  const banAt = spend.indexOf('banMiner(target.miner, 30)', deadAt);
  const throwAt = spend.indexOf('open tx provably dead', deadAt);
  assert.ok(deadAt >= 0 && banAt > deadAt && throwAt > banAt);
  assert.match(spend.slice(deadAt, throwAt),
    /result\.reason === 'tx dispatch failed on chain'/);
  assert.match(spend,
    /\[offers\] live signed offer miner=\$\{target\.miner\} source=\$\{signed\.source \|\| '\?'\}/);
});

test('parseFlopToRaw / formatFlop are exact', () => {
  assert.equal(parseFlopToRaw('0.55'), 550000000000000000n);
  assert.equal(parseFlopToRaw(0.55), 550000000000000000n);
  assert.equal(parseFlopToRaw('105'), 105n * 10n ** 18n);
  assert.equal(parseFlopToRaw('0.000000000000000001'), 1n);
  assert.throws(() => parseFlopToRaw('1.0000000000000000001'));
  assert.throws(() => parseFlopToRaw('abc'));
  assert.equal(formatFlop(550000000000000000n), '0.5500');
  assert.equal(formatFlop(1234567890123456789n), '1.2345'); // truncates
  assert.equal(formatFlop(-1500000000000000000n, 2), '-1.50');
  assert.equal(formatFlop('46375755000000000000000000', 0), '46375755');
});

test('numArg and config defaults/overrides', () => {
  assert.equal(numArg('42', 1), 42);
  assert.equal(numArg('', 7), 7);
  assert.equal(numArg('nope', 7), 7);
  const d = getConfig({});
  assert.equal(d.rpc, 'wss://testnet.flop.network');
  assert.equal(d.faucet, 'https://faucet.flop.network');
  assert.equal(getFlagValue(['--rpc', 'wss://x', '--dry-run'], '--rpc'), 'wss://x');
  assert.equal(getFlagValue(['--dry-run'], '--rpc'), null);
  assert.equal(getFlagValue(['--rpc', '--dry-run'], '--rpc'), null);
  const c = getConfig({
    FLOP_RPC_URLS: 'wss://a.example,wss://b.example',
    FLOP_READER_URL: 'https://reader.example/',
    FLOP_MINER_BLACKLIST: '5ABC,5def',
  });
  assert.deepEqual(c.rpcs, ['wss://a.example', 'wss://b.example']);
  assert.ok(c.blacklist.has('5abc') && c.blacklist.has('5def'));
});

test('hidden input reducer handles chunked paste, backspace, ctrl-c', () => {
  let s = { value: '', done: false, cancelled: false };
  s = applyHiddenInputChunk(s, 'pasted-passphrase\r\nignored');
  assert.deepEqual(s, { value: 'pasted-passphrase', done: true, cancelled: false });

  s = { value: '', done: false, cancelled: false };
  s = applyHiddenInputChunk(s, 'abc');
  s = applyHiddenInputChunk(s, '\u007f\u007fd\n');
  assert.equal(s.value, 'ad');
  assert.equal(s.done, true);

  s = applyHiddenInputChunk({ value: 'x', done: false, cancelled: false }, '\u0003');
  assert.equal(s.cancelled, true);
});

test('line reader serves sequential prompts from one pipe', async () => {
  const stream = new PassThrough();
  const reader = createLineReader(stream);
  const first = reader.nextLine();
  const second = reader.nextLine();
  stream.write('first-pass\r\nsecond-');
  stream.end('pass'); // final line without newline
  assert.equal(await first, 'first-pass');
  assert.equal(await second, 'second-pass');
  assert.equal(await reader.nextLine(), '');
});

test('child env strips secrets and sets stdin flag', () => {
  const env = buildChildEnv({ PATH: '/bin', FLOP_KPASS: 'x', TECHNOCORE_PASS: 'y' });
  assert.equal(env.FLOP_PASSPHRASE_STDIN, '1');
  assert.equal(env.FLOP_KPASS, undefined);
  assert.equal(env.TECHNOCORE_PASS, undefined);
  assert.equal(env.PATH, '/bin');
});

test('isSafeEndpoint rejects private/local/non-https', () => {
  assert.equal(isSafeEndpoint('https://miner.example.com:8443'), true);
  // A trailing root dot on a public host is the same public host.
  assert.equal(isSafeEndpoint('https://miner.example.com./'), true);
  assert.equal(isSafeEndpoint('https://8.8.8.8/'), true);
  assert.equal(isSafeEndpoint('https://[2606:4700:4700::1111]/'), true);
  for (const bad of [
    'http://miner.example.com', 'https://localhost', 'https://127.0.0.1',
    'https://10.0.0.5', 'https://192.168.1.2', 'https://172.16.0.9',
    'https://169.254.1.1', 'https://[::1]', 'https://host.internal', 'not a url',
    // Audit H9 bypasses: unspecified/this-host, trailing-dot and
    // subdomain localhost, link-local beyond fe80, NAT64 embedding
    // a private IPv4 target, multicast, reserved/documentation.
    'https://[::]/', 'https://0.1.2.3/', 'https://localhost./',
    'https://foo.localhost/', 'https://foo.localhost./',
    'https://[fe90::1]/', 'https://[febf::1]/',
    'https://[64:ff9b::127.0.0.1]/', 'https://[64:ff9b:1::a9fe:a9fe]/',
    'https://[ff02::1]/', 'https://host.internal./', 'https://host.local./',
    'https://host.home.arpa/', 'https://miner/', 'https://198.18.0.1/',
    'https://240.0.0.1/', 'https://255.255.255.255/', 'https://192.0.2.1/',
    'https://[2001:db8::1]/', 'https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/',
    'https://[2002:7f00:1::]/', 'https://[100::1]/', 'https://[fd00::1]/',
    'https://[::ffff:127.0.0.1]/', 'https://2130706433/',
  ]) assert.equal(isSafeEndpoint(bad), false, bad);
  assert.equal(normalizeHostname('LOCALHOST.'), 'localhost');
  assert.equal(normalizeHostname('[::1]'), '::1');
});

test('H4: resume escrow resolves on-chain, then journal, then CLI', () => {
  // CLI ceiling 2.0 must never become the payable for a channel
  // that locked 0.80 in its journal.
  assert.equal(resolveChannelEscrowRaw({
    journalEscrow: '0.80', cliEscrow: 2.0,
  }), parseFlopToRaw('0.80'));
  // On-chain escrow (raw) is the absolute truth once snapshotted.
  assert.equal(resolveChannelEscrowRaw({
    onChainEscrowRaw: parseFlopToRaw('0.75'),
    journalEscrow: '0.80', cliEscrow: 2.0,
  }), parseFlopToRaw('0.75'));
  assert.equal(resolveChannelEscrowRaw({
    onChainEscrowRaw: String(parseFlopToRaw('3')),
    journalEscrow: '0.80', cliEscrow: 2.0,
  }), parseFlopToRaw('3'));
  // Unusable sources fall through; nothing usable fails closed.
  assert.equal(resolveChannelEscrowRaw({
    onChainEscrowRaw: 0n, journalEscrow: 'junk', cliEscrow: 1.18,
  }), parseFlopToRaw('1.18'));
  assert.equal(resolveChannelEscrowRaw({
    journalEscrow: null, cliEscrow: null,
  }), 0n);
  assert.equal(resolveChannelEscrowRaw({}), 0n);
});

const miner = (over) => ({
  miner: '5MinerA', endpoint: 'https://a.example.com', ready: true,
  model: 'qwen/qwen3-14b',
  capacity_free_slots: 5, waiting: 0, minEscrowFlop: 0.5,
  cap_gflops: 150000, in_progress: 3, maxDurationSeconds: 3600, latencyMs: 100,
  ...over,
});

test('miner filter and ranking preserve intent', () => {
  const rows = [
    miner({ miner: '5LowCap', cap_gflops: 120000, endpoint: 'https://low.example.com' }),
    miner({ miner: '5HighCap' }),
    miner({ miner: '5Busy', waiting: 2, endpoint: 'https://busy.example.com' }),
    miner({ miner: '5Blacklisted', endpoint: 'https://bl.example.com' }),
    miner({ miner: '5Banned', endpoint: 'https://ban.example.com' }),
    miner({ miner: '5Private', endpoint: 'https://192.168.0.1' }),
    miner({ miner: '5Expensive', minEscrowFlop: 0.9, endpoint: 'https://exp.example.com' }),
  ];
  const ranked = filterAndRankMiners(rows, {
    maxEscrow: 0.55,
    blacklist: new Set(['5blacklisted']),
    banned: new Set(['5banned']),
  });
  // LowCap fits 8 turns / 0.183 voucher, below the 0.20 default
  // floor; HighCap fits 11 / 0.252 at planned escrow 0.34.
  assert.deepEqual(ranked.map((m) => m.miner), ['5HighCap']);

  // Serving gate has NO preferred/strict bypass (user rule
  // 2026-12-23, superseding the load-33 preferred exception from
  // earlier that day): a chosen busy miner waits until its queue
  // drops; escrow is never the probe.
  const heavy = [
    miner({ miner: '5Light1', endpoint: 'https://l1.example.com' }),
    miner({ miner: '5Light2', endpoint: 'https://l2.example.com' }),
    miner({ miner: '5Light3', endpoint: 'https://l3.example.com' }),
    miner({ miner: '5HeavyChosen', in_progress: 33, endpoint: 'https://heavy.example.com' }),
    miner({ miner: '5HeavyOther', in_progress: 40, endpoint: 'https://heavy2.example.com' }),
  ];
  const withPreferred = filterAndRankMiners(heavy, {
    maxEscrow: 0.55, preferredMiner: '5HeavyChosen',
  }).map((m) => m.miner);
  assert.ok(!withPreferred.includes('5HeavyChosen'));
  assert.ok(!withPreferred.includes('5HeavyOther'));
});

test('pre-sign serving gate: queue, third-party, calibration active', () => {
  const good = miner({
    miner: '5Good', in_progress: 11, capacity_free_slots: 5,
    waiting: 0, calibrationActive: true,
  });
  assert.equal(minerServingGate(good, {
    selfMiner: '5Us', requireCalibration: true,
  }).ok, true);
  // Busy miners that accepted then failed after escrow (2026-12-23):
  // m48 queue 16, m60 queue 14 free 2, anguschen 29, lecca 26.
  for (const [name, over] of [
    ['m48-like', { in_progress: 16, capacity_free_slots: 4 }],
    ['m60-like', { in_progress: 14, capacity_free_slots: 2 }],
    ['anguschen-like', { in_progress: 29, capacity_free_slots: 19 }],
    ['lecca-like', { in_progress: 26, capacity_free_slots: 10 }],
    ['waiting', { waiting: 1, in_progress: 3 }],
    ['utilisation', { in_progress: 9, capacity_free_slots: 2 }],
    ['missing queue fields', { in_progress: undefined }],
  ]) {
    const g = minerServingGate(miner({
      calibrationActive: true, ...over,
    }), { selfMiner: '5Us', requireCalibration: true });
    assert.equal(g.ok, false, `${name}: ${g.reasons.join('; ')}`);
  }
  // Third-party only.
  assert.equal(minerServingGate(good, {
    selfMiner: '5Good', requireCalibration: true,
  }).ok, false);
  // Calibration offered/announced is not calibration active.
  for (const calibrationActive of [false, undefined]) {
    assert.equal(minerServingGate(miner({
      in_progress: 3, capacity_free_slots: 5, calibrationActive,
    }), { requireCalibration: true }).ok, false);
  }
  // Filter enforces it end-to-end when required.
  const rows = [
    miner({ miner: '5CalActive', calibrationActive: true }),
    miner({ miner: '5CalAnnouncedOnly', endpoint: 'https://b.example.com' }),
    miner({ miner: '5Us', endpoint: 'https://us.example.com', calibrationActive: true }),
  ];
  assert.deepEqual(filterAndRankMiners(rows, {
    maxEscrow: 0.55, selfMiner: '5Us', requireCalibration: true,
  }).map((m) => m.miner), ['5CalActive']);
});

test('finish-and-sign tier: bounded factor, efficiency can outrank history', () => {
  const now = 1_800_000_000_000;
  const outcomes = {
    miners: {
      '5Signer': { coopSettles: 2, lastCoopAt: now - 3600_000 },
      '5Acceptor': { closeFails: 1, lastFailAt: now - 3600_000 },
      '5Flaky': { coopSettles: 1, sessionFails: 1, lastFailAt: now - 3600_000 },
    },
    operators: {
      'op-proven': { coopSettles: 3, lastCoopAt: now - 7200_000 },
    },
  };
  const row = (over) => miner({ calibrationActive: true, ...over });
  // Miner-level ack+settle proven is tier 4; operator-only proof
  // is tier 3 (proof3 surfai: operator proven, miner never acked).
  assert.equal(minerFinishTier(row({ miner: '5Signer' }), outcomes, now), 4);
  assert.equal(minerFinishTier(row({ miner: '5NewNode', operator: 'op-proven' }), outcomes, now), 3);
  assert.equal(minerFinishTier(row({
    miner: '5Credited', vouchers: { credited: 40, excluded: 160, buyers: 4000, sessions: 4300 },
  }), outcomes, now), 2);
  // Own-channel pattern: credited but almost no distinct buyers.
  assert.equal(minerFinishTier(row({
    miner: '5OwnChannel', vouchers: { credited: 40, excluded: 0, buyers: 2, sessions: 900 },
  }), outcomes, now), 1);
  assert.equal(minerFinishTier(row({ miner: '5Unknown' }), outcomes, now), 1);
  assert.equal(minerFinishTier(row({ miner: '5Flaky' }), outcomes, now), 0);
  // Accepted escrow, did not sign cooperative close: last, 24h.
  assert.equal(minerFinishTier(row({ miner: '5Acceptor' }), outcomes, now), -1);
  assert.equal(minerFinishTier(row({ miner: '5Acceptor' }), outcomes, now + 25 * 3600_000), 1);
  // Ranking: finish tier is a bounded factor (ft4 1.0 / ft3 0.92
  // / ft1 0.75), not absolute. The proven signer here is queue-
  // heavy (11 in progress, headroom 5/16) with seeded history
  // factor 0.65, so the operator-proven low-queue node and even
  // the unknown fast node outrank it on voucher/capital/hour.
  // History still wins modest gaps; it cannot bury a far more
  // efficient job (see small-vs-big ranking test below).
  const ranked = filterAndRankMiners([
    row({ miner: '5UnknownFast', endpoint: 'https://u.example.com', in_progress: 1 }),
    row({ miner: '5NewNode', operator: 'op-proven', endpoint: 'https://n.example.com', in_progress: 1, capacity_free_slots: 15 }),
    row({ miner: '5Signer', endpoint: 'https://s.example.com', in_progress: 11, capacity_free_slots: 5 }),
  ], { maxEscrow: 0.55, requireCalibration: true, outcomes });
  assert.deepEqual(ranked.map((m) => m.miner),
    ['5NewNode', '5UnknownFast', '5Signer']);
});

test('faucet refill: floor(2x gross escrow), minimum 10, cap 100/24h', () => {
  // Below minimum settled spend: no refill unlocked.
  assert.equal(refillEstimate({ settledSinceLastClaim: 0.4 }).amount, 0);
  assert.equal(refillEstimate({ settledSinceLastClaim: 0.4 }).eligible, false);
  // Small settle: minimum 10 floor.
  assert.equal(refillEstimate({ settledSinceLastClaim: 1.18 }).amount, 10);
  // Reader settled spend is 85% of gross escrow. Proven live:
  // reader delta 19.0485 (gross 22.410) paid 44, and reader delta
  // 18.020 (gross 21.200) paid 42.
  assert.equal(refillEstimate({ settledSinceLastClaim: 19.0485 }).amount, 44);
  assert.equal(refillEstimate({ settledSinceLastClaim: 19.0485 }).rawRefill, 44);
  assert.equal(refillEstimate({ settledSinceLastClaim: 18.02 }).amount, 42);
  assert.ok(Math.abs(refillEstimate({
    settledSinceLastClaim: 8.5,
  }).grossSettledEscrow - 10) < 1e-9);
  // Rolling 24h cap: already claimed 10, cap left 90.
  assert.equal(refillEstimate({
    settledSinceLastClaim: 60, claimedRolling24h: 10,
  }).amount, 90);
  assert.equal(refillEstimate({
    settledSinceLastClaim: 60, claimedRolling24h: 100,
  }).amount, 0);
});

test('claim cycle: target refill 20-30, min 10 is eligibility only', () => {
  // Refill 19 (reader settled 8.075 = gross escrow 9.5): defer,
  // keep accumulating — claiming the minimum 10 here is exactly
  // the bolak-balik the cycle avoids.
  const d19 = refillClaimDecision({ settledSinceLastClaim: 8.075,
    balance: 35, reserve: 5, nextChannelCost: 2.1 });
  assert.equal(d19.amount, 19);
  assert.equal(d19.eligible, false);
  assert.equal(d19.reason, 'below-target');
  // Refill 20 (reader settled 8.5 = gross escrow 10): claim at
  // the next favorable window, do not wait for 30.
  const d20 = refillClaimDecision({ settledSinceLastClaim: 8.5,
    balance: 35, reserve: 5, nextChannelCost: 2.1 });
  assert.equal(d20.amount, 20);
  assert.equal(d20.eligible, true);
  assert.equal(d20.reason, 'target-reached');
  // Accumulation naturally reached ~28 before a window: claim 28.
  const d28 = refillClaimDecision({ settledSinceLastClaim: 11.9,
    balance: 35, reserve: 5, nextChannelCost: 2.1 });
  assert.equal(d28.amount, 28);
  assert.equal(d28.eligible, true);
  // Rolling cap: capLeft 10 caps amount below target -> defer;
  // capLeft 0 blocks entirely even with huge settled spend.
  const capped = refillClaimDecision({ settledSinceLastClaim: 20,
    claimedRolling24h: 90, balance: 35, reserve: 5,
    nextChannelCost: 2.1 });
  assert.equal(capped.amount, 10);
  assert.equal(capped.eligible, false);
  assert.equal(capped.reason, 'cap-left-below-target');
  const cap0 = refillClaimDecision({ settledSinceLastClaim: 20,
    claimedRolling24h: 100, balance: 35, reserve: 5,
    nextChannelCost: 2.1 });
  assert.equal(cap0.amount, 0);
  assert.equal(cap0.eligible, false);
  // Eligibility floor alone (settled 0.425 -> refill 10) defers
  // with healthy balance; only a truly short runway (balance
  // cannot fund next channel + reserve) claims at refill >=10.
  const floorHealthy = refillClaimDecision({
    settledSinceLastClaim: 0.425, balance: 35, reserve: 5,
    nextChannelCost: 2.1 });
  assert.equal(floorHealthy.amount, 10);
  assert.equal(floorHealthy.eligible, false);
  const floorShort = refillClaimDecision({
    settledSinceLastClaim: 0.425, balance: 6, reserve: 5,
    nextChannelCost: 2.1 });
  assert.equal(floorShort.eligible, true);
  assert.equal(floorShort.reason, 'runway-short');
  // Below eligibility unlock: never eligible, even runway-short.
  assert.equal(refillClaimDecision({ settledSinceLastClaim: 0.4,
    balance: 1, reserve: 5, nextChannelCost: 2.1 }).eligible, false);
});

test('background pre-claim starts before reserve pressure, target intact', () => {
  // Live 2026-12-25: reader settled 16.063 is gross escrow
  // 18.898, so the corrected refill estimate is 37; balance
  // ~27.3, edge queue
  // waiting fluctuated 0 -> 147 -> 33 in 30s while accepting. A
  // favorable-window-only trigger can miss admission for hours;
  // background claiming starts early but keeps the 20-30 target.
  const live = backgroundClaimDecision({
    settledSinceLastClaim: 16.063, balance: 27.2893 });
  assert.equal(live.amount, 37);
  assert.equal(live.eligible, true);
  assert.equal(live.reason, 'background-target');
  assert.equal(backgroundClaimDecision({
    settledSinceLastClaim: 16.063, balance: 35 }).eligible, false);
  assert.equal(backgroundClaimDecision({
    settledSinceLastClaim: 8.075, balance: 27 }).eligible, false);
  const runway = backgroundClaimDecision({
    settledSinceLastClaim: 0.425, balance: 19.9 });
  assert.equal(runway.eligible, true);
  assert.equal(runway.reason, 'background-runway');
  assert.equal(backgroundClaimDecision({
    settledSinceLastClaim: 16.063, balance: null }).eligible, false);
  assert.equal(backgroundClaimDecision({
    settledSinceLastClaim: 0, balance: 100,
    pending: true }).reason, 'pending-receipt');
});

test('stale receipt escape requires age, non-JSON 502 streak, no balance increase', () => {
  const now = Date.parse('2026-12-26T12:00:00Z');
  const base = {
    receiptCreatedAt: '2026-12-26T09:00:00Z', // 3h old
    balanceBeforeRaw: '30000000000000000000',
    balanceNowRaw: '27289300000000000000',
    nonJson502Count: 3,
    now,
  };
  assert.equal(staleReceiptDecision(base).rotate, true);
  assert.equal(staleReceiptDecision({
    ...base, receiptCreatedAt: '2026-12-26T11:00:00Z', // 1h old
  }).reason, 'receipt-too-young');
  // A count below three can never rotate a merely busy receipt.
  assert.equal(staleReceiptDecision({
    ...base, nonJson502Count: 2,
  }).reason, 'insufficient-non-json-502-evidence');
  assert.equal(staleReceiptDecision({
    ...base, balanceNowRaw: '31000000000000000000',
  }).reason, 'balance-increased');
  assert.equal(staleReceiptDecision({
    ...base, balanceBeforeRaw: null,
  }).reason, 'balance-evidence-unknown');
  assert.equal(staleReceiptDecision({
    ...base, receiptCreatedAt: null,
  }).reason, 'receipt-age-unknown');
});


test('stale receipt: 2h default, env override, 503 keeps 502 evidence', () => {
  assert.equal(CLAIM_STALE_RECEIPT_MIN_AGE_MS, 2 * 60 * 60_000);
  assert.equal(claimStaleReceiptMinAgeMs({}), 2 * 60 * 60_000);
  assert.equal(claimStaleReceiptMinAgeMs(
    { FLOP_CLAIM_STALE_RECEIPT_MIN_AGE_MS: '3600000' }), 3600000);
  assert.equal(claimStaleReceiptMinAgeMs(
    { FLOP_CLAIM_STALE_RECEIPT_MIN_AGE_MS: 'nope' }), 2 * 60 * 60_000);
  // Dead receipt alternating gateway 502 and busy 503 must reach 3.
  let count = 0;
  for (const r of [
    { status: 502, isJson: false, hasReceipt: true },
    { status: 503, isJson: true, hasReceipt: true },
    { status: 502, isJson: false, hasReceipt: true },
    { status: 503, isJson: true, hasReceipt: true },
    { status: 502, isJson: false, hasReceipt: true },
  ]) count = nextNonJson502Count(count, r);
  assert.equal(count, 3);
  // Healthy origin answers reset; busy/gateway answers do not.
  assert.equal(nextNonJson502Count(3,
    { status: 202, isJson: true, hasReceipt: true }), 0);
  assert.equal(nextNonJson502Count(3,
    { status: 200, isJson: true, hasReceipt: true }), 0);
  assert.equal(nextNonJson502Count(3,
    { status: 429, isJson: true, hasReceipt: true }), 0);
  assert.equal(nextNonJson502Count(3,
    { status: 503, isJson: true, hasReceipt: true }), 3);
  assert.equal(nextNonJson502Count(0,
    { status: 502, isJson: false, hasReceipt: false }), 0);
  // Production receipts can die behind JSON 502s too, not only
  // gateway HTML: JSON 502 counts, and 503 still keeps evidence.
  let jsonCount = 0;
  for (const r of [
    { status: 502, isJson: true, hasReceipt: true },
    { status: 503, isJson: true, hasReceipt: true },
    { status: 502, isJson: true, hasReceipt: true },
    { status: 502, isJson: true, hasReceipt: true },
  ]) jsonCount = nextNonJson502Count(jsonCount, r);
  assert.equal(jsonCount, 3);
  assert.equal(nextNonJson502Count(0,
    { status: 502, isJson: true, hasReceipt: false }), 0);
});


test('stale receipt poll exits early only on complete 502 evidence', () => {
  const now = Date.parse('2026-12-28T12:00:00Z');
  const old = '2026-12-28T09:00:00Z'; // 3h old
  assert.equal(staleReceiptPollExit(
    { status: 502, receiptCreatedAt: old, nonJson502Count: 3, now }), true);
  assert.equal(staleReceiptPollExit(
    { status: 503, receiptCreatedAt: old, nonJson502Count: 3, now }), false);
  assert.equal(staleReceiptPollExit(
    { status: 502, receiptCreatedAt: old, nonJson502Count: 2, now }), false);
  assert.equal(staleReceiptPollExit({ status: 502,
    receiptCreatedAt: '2026-12-28T11:00:00Z', nonJson502Count: 3, now }), false);
  assert.equal(staleReceiptPollExit({ status: 502, receiptCreatedAt: old,
    nonJson502Count: 3, staleEscapeUsed: true, now }), false);
});

test('verify on-chain: mint delta / 2e-8 is aggregateGn, zero delta is not settled', () => {
  const raw = (x) => BigInt(Math.round(x * 1e18));
  // Real mint 2026-12-23: 0.06870264 voucher = 3,435,132 Gn (3 turns).
  const ok = settlementVerification({
    voucherBeforeRaw: raw(2.39921448), voucherAfterRaw: raw(2.46791712),
    escrowRaw: raw(1.18), clientGn: 3435132,
  });
  assert.equal(ok.verdict, 'settled-verified');
  assert.equal(ok.aggregateGnFromMint, 3435132);
  assert.equal(ok.cappedByEscrow, false);
  // Session looked finished, mint delta zero: did not settle.
  const zero = settlementVerification({
    voucherBeforeRaw: raw(2.46791712), voucherAfterRaw: raw(2.46791712),
    escrowRaw: raw(1.18), clientGn: 18320704,
  });
  assert.equal(zero.verdict, 'not-settled');
  assert.equal(zero.aggregateGnFromMint, 0);
  // Escrow cap: mint proves at least escrow/2e-8 Gn.
  const capped = settlementVerification({
    voucherBeforeRaw: 0n, voucherAfterRaw: raw(0.8), escrowRaw: raw(0.8),
  });
  assert.equal(capped.cappedByEscrow, true);
  assert.equal(capped.aggregateGnFromMint, 40000000);
  assert.equal(settlementVerification({}).verdict, 'unknown');
  // Another slot's mint in the same window proves nothing here.
  assert.equal(settlementVerification({
    voucherBeforeRaw: 0n, voucherAfterRaw: raw(3.25871784), escrowRaw: raw(6), clientGn: 32000000,
  }).verdict, 'unknown');
  // The channel's own record overrides the wallet delta (real records).
  const record = (x) => ({ observationHead: 'finalized', escrow: '6000000000000000000', ...x });
  const both = { voucherBeforeRaw: 0n, voucherAfterRaw: raw(3.25871784), escrowRaw: raw(6), clientGn: 32000000 };
  const lost = settlementVerification({ ...both, channelRecord: record({ status: 'timedout' }) });
  assert.equal(lost.verdict, 'not-settled');
  assert.equal(lost.mintDelta, 0);
  assert.equal(settlementVerification({ ...both, channelRecord: record({ status: 'settling' }) }).verdict, 'not-settled');
  assert.equal(settlementVerification({ ...both,
    channelRecord: record({ status: 'settled', cooperative: false, aggregateGn: '97496250' }) }).verdict, 'not-settled');
  const own = settlementVerification({ ...both, voucherAfterRaw: 0n,
    channelRecord: record({ status: 'settled', cooperative: true, aggregateGn: '97496250' }) });
  assert.equal(own.verdict, 'settled-verified');
  assert.equal(own.mintDelta, 1.949925);
  assert.equal(own.aggregateGnFromMint, 97496250);
  // Not final yet: wait, do not conclude.
  assert.equal(channelSettleOutcome(record({ status: 'settled', cooperative: true,
    aggregateGn: '1', observationHead: 'best' })), 'pending');
  assert.equal(channelSettleOutcome(record({ status: 'open' })), 'pending');
  assert.equal(channelSettleOutcome(null), 'pending');
  // Agent stream only: unrelated streams cannot mask zero delta.
  const totals = parseVoucherTotals({ streams: [
    { source: 'Agent', mints: 24, totalUnits: '2467917120000000120' },
    { source: 'MinerInferenceFee', mints: 7502, totalUnits: '41008361562036972406781' },
  ] });
  assert.equal(totals.mints, 24);
  assert.equal(totals.unitsRaw, 2467917120000000120n);
});

test('serving model job plan: escrow job-sized under ceiling', () => {
  // m18 Outcrop qwen3-8b live 2026-12-23: minEsc 0.55 dur 3600
  // cap 73408. Ceiling 0.96 no longer locks 0.8: the job sizes to
  // max(minEscrow, ceil(voucher/0.75)) = 0.55 here.
  const plan = servingJobPlan(miner({
    model: 'qwen/qwen3-8b', minEscrowFlop: 0.55,
    maxDurationSeconds: 3600, cap_gflops: 73408,
  }));
  assert.equal(plan.escrow, 0.55);
  assert.equal(plan.plannedEscrow, 0.55);
  assert.ok(plan.turnsFit >= 8, `turnsFit=${plan.turnsFit}`);
  assert.ok(plan.voucherEstimate > 0.1);
  assert.equal(plan.refillUnlock, 1.1);
  // Single-turn long structured prompt meters real Gn, tiny prompt does not.
  const long = servingJobPlan(miner({ model: 'qwen/qwen3-14b', minEscrowFlop: 0.9, maxDurationSeconds: 2400, cap_gflops: 648699 }));
  assert.ok(long.singleTurnVoucher > 0.02);
  // Expensive perfect model never in picker: escrow above cap rejected.
  assert.equal(servingJobPlan(miner({ model: 'qwen/qwen3-32b-fp8', minEscrowFlop: 5.31 })), null);
});

test('session challenge gate + endpoint operator blacklist', () => {
  // Live miner: 401 + challenge header. Blocked operator: 403, none.
  assert.equal(hasSessionChallenge(new Headers({
    'x-flop-session-challenge': 'a'.repeat(64),
  })), true);
  assert.equal(hasSessionChallenge(new Headers({})), false);
  assert.equal(hasSessionChallenge({ 'X-Flop-Session-Challenge': 'b'.repeat(64) }), true);
  assert.equal(hasSessionChallenge({ 'x-flop-session-challenge': 'short' }), false);
  assert.equal(hasSessionChallenge(null), false);

  const blocked = new Set(['thefmdev.com']);
  assert.equal(endpointHostBlocked('https://flop-mining-2.thefmdev.com', blocked), true);
  assert.equal(endpointHostBlocked('https://thefmdev.com', blocked), true);
  assert.equal(endpointHostBlocked('https://notthefmdev.com', blocked), false);
  assert.equal(endpointHostBlocked('https://a.example.com', blocked), false);
  // Audit H9: a trailing root dot names the same blocked host, on
  // either side of the comparison.
  assert.equal(endpointHostBlocked('https://thefmdev.com./', blocked), true);
  assert.equal(endpointHostBlocked('https://flop-mining-2.thefmdev.com./', blocked), true);
  assert.equal(endpointHostBlocked('https://thefmdev.com',
    new Set(['thefmdev.com.'])), true);
  assert.deepEqual(
    [...getConfig({ FLOP_ENDPOINT_BLACKLIST: 'thefmdev.com., .Example.COM.' }).endpointBlacklist],
    ['thefmdev.com', 'example.com'],
  );
  assert.deepEqual(
    [...getConfig({ FLOP_ENDPOINT_BLACKLIST: 'thefmdev.com, Example.COM' }).endpointBlacklist],
    ['thefmdev.com', 'example.com'],
  );
  const rows = [
    miner({ miner: '5BlockedOp', endpoint: 'https://flop-mining-2.thefmdev.com' }),
    miner({ miner: '5GoodOp', endpoint: 'https://good.example.com' }),
  ];
  assert.deepEqual(filterAndRankMiners(rows, {
    maxEscrow: 0.55, endpointBlacklist: blocked,
  }).map((m) => m.miner), ['5GoodOp']);
});

test('claim decision mirrors SDK outcome model', () => {
  const txHash = '0x' + 'a'.repeat(64);
  assert.equal(claimDecision(200, { success: true, amount: 5, txHash }), 'success');
  // Incomplete "success" payloads are ambiguous, never success.
  assert.equal(claimDecision(200, { success: true }), 'unknown');
  assert.equal(claimDecision(200, { success: true, amount: 0, txHash }), 'unknown');
  assert.equal(claimDecision(200, { success: true, amount: 5, txHash: '0x1234' }), 'unknown');
  assert.equal(claimDecision(200, { txHash, amount: 5 }), 'unknown');
  // faucet_busy: only queue:"busy" retries the same nonce.
  assert.equal(claimDecision(503, { reason: 'faucet_busy', queue: 'busy' }), 'busy_queue');
  assert.equal(claimDecision(503, { reason: 'faucet_busy' }), 'busy_nonce');
  // Definitive unpaid failures need a fresh nonce.
  assert.equal(claimDecision(502, { reason: 'transfer_failed' }), 'fresh_nonce');
  assert.equal(claimDecision(503, { reason: 'transfer_preparation_failed' }), 'fresh_nonce');
  assert.equal(claimDecision(409, { reason: 'nonce_reused' }), 'fresh_nonce');
  assert.equal(claimDecision(503, { reason: 'signing_held' }), 'busy_same');
  // Every other 5xx/408/network outcome may still pay: unknown.
  assert.equal(claimDecision(502, {}), 'unknown');
  assert.equal(claimDecision(503, { reason: 'something_else' }), 'unknown');
  assert.equal(claimDecision(504, {}), 'unknown');
  assert.equal(claimDecision(408, {}), 'unknown');
  assert.equal(claimDecision(0, { error: 'timeout' }), 'unknown');
  // 202 without a valid receipt is unknown; with one it is still pending.
  assert.equal(claimDecision(202, { status: 'pending', success: false }), 'unknown');
  assert.equal(claimDecision(202, { status: 'pending', success: false, receipt: '0x' + 'b'.repeat(32) }), 'unknown');
  assert.equal(claimDecision(429, {}), 'rate_limited');
  assert.equal(claimDecision(403, { reason: 'agent_spend_missing' }), 'reject');
  // After a receipt, polling errors are unknown except 502 transfer_failed.
  assert.equal(claimDecision(503, { reason: 'faucet_busy', queue: 'busy' }, { hadReceipt: true }), 'unknown');
  assert.equal(claimDecision(500, {}, { hadReceipt: true }), 'unknown');
  assert.equal(claimDecision(403, { reason: 'x' }, { hadReceipt: true }), 'unknown');
  assert.equal(claimDecision(502, { reason: 'transfer_failed' }, { hadReceipt: true }), 'fresh_nonce');
  assert.equal(claimDecision(200, { success: true, amount: 5, txHash, status: 'finalized' }, { hadReceipt: true }), 'success');
  assert.equal(claimDecision(200, { success: true, amount: 5, txHash }, { hadReceipt: true }), 'unknown');
  // State is cleared only on definitive success/rejection.
  assert.equal(shouldClearClaimState('success'), true);
  assert.equal(shouldClearClaimState('reject'), true);
  for (const d of ['busy_queue', 'busy_nonce', 'busy_same', 'fresh_nonce', 'rate_limited', 'unknown']) {
    assert.equal(shouldClearClaimState(d), false, d);
  }
});

test('claim reconcile re-POST decision (identical nonce, idempotent)', () => {
  // Official SDK/llms.txt: repeating the identical address+nonce+signature
  // POST is idempotent and never pays twice; a fresh nonce is only for
  // after a final outcome. With a saved receipt whose status endpoint is
  // stuck on gateway 502s, one identical re-POST per session reconciles.
  const txHash = '0x' + 'a'.repeat(64);
  const receipt = '0x' + 'b'.repeat(32);
  // Valid success payload -> success (with or without included/finalized).
  assert.equal(claimReconcileDecision(200, { success: true, amount: 10, txHash, status: 'finalized' }), 'success');
  assert.equal(claimReconcileDecision(200, { success: true, amount: 10, txHash }), 'success');
  // Incomplete success is ambiguous: keep polling the saved receipt.
  assert.equal(claimReconcileDecision(200, { success: true }), 'poll');
  // 202 pending with a valid receipt -> save receipt, keep polling.
  assert.equal(claimReconcileDecision(202, { status: 'pending', success: false, receipt }), 'pending');
  // 202 with an invalid/missing receipt -> keep polling the saved receipt.
  assert.equal(claimReconcileDecision(202, { status: 'pending', success: false }), 'poll');
  assert.equal(claimReconcileDecision(202, { status: 'pending', success: false, receipt: 'nope' }), 'poll');
  // Definitive unpaid -> fresh nonce.
  assert.equal(claimReconcileDecision(502, { reason: 'transfer_failed' }), 'fresh_nonce');
  assert.equal(claimReconcileDecision(503, { reason: 'transfer_preparation_failed' }), 'fresh_nonce');
  assert.equal(claimReconcileDecision(409, { reason: 'nonce_reused' }), 'fresh_nonce');
  // Busy lanes never advance the nonce while a receipt exists.
  // queue:"busy" (attempt not forwarded) and signing_held (nothing
  // reserved) repeat the identical re-POST after exact Retry-After
  // within the tries budget — the live POST route answers definitively
  // while the receipt-status route stays gateway-502 (2026-12-22), so
  // locking into 20m status polling would block the working retry lane.
  assert.equal(claimReconcileDecision(503, { reason: 'faucet_busy', queue: 'busy' }), 'busy_queue');
  assert.equal(claimReconcileDecision(503, { reason: 'signing_held' }), 'busy_same');
  // faucet_busy without queue:"busy" may have recorded the nonce: poll.
  assert.equal(claimReconcileDecision(503, { reason: 'faucet_busy' }), 'poll');
  // Rate limited -> stop.
  assert.equal(claimReconcileDecision(429, {}), 'rate_limited');
  // Gateway/other 5xx/network/unknown -> keep polling, state intact.
  assert.equal(claimReconcileDecision(502, { error: 'origin_bad_gateway' }), 'poll');
  assert.equal(claimReconcileDecision(503, { reason: 'something_else' }), 'poll');
  assert.equal(claimReconcileDecision(504, {}), 'poll');
  assert.equal(claimReconcileDecision(500, {}), 'poll');
  assert.equal(claimReconcileDecision(408, {}), 'poll');
  assert.equal(claimReconcileDecision(0, { error: 'timeout' }), 'poll');
  // A 4xx on the identical re-POST must not clear a saved receipt.
  assert.equal(claimReconcileDecision(403, { reason: 'agent_spend_missing' }), 'poll');
});

test('claim nonce advancement and receipt/genesis validation', () => {
  assert.equal(nextClaimNonce('100', 'busy_nonce', 50), '101');
  assert.equal(nextClaimNonce('100', 'fresh_nonce', 5000), '5000');
  assert.equal(nextClaimNonce('100', 'fresh_nonce', 50), '101');
  assert.equal(nextClaimNonce('100', 'busy_queue', 5000), '100');
  assert.equal(isValidClaimReceipt('0x' + 'c'.repeat(32)), true);
  assert.equal(isValidClaimReceipt('0x' + 'c'.repeat(64)), false);
  assert.equal(isValidClaimReceipt('nope'), false);
  assert.equal(isPinnedTestnetGenesis(TESTNET_GENESIS_HASH), true);
  assert.equal(isPinnedTestnetGenesis(TESTNET_GENESIS_HASH.toUpperCase().replace('0X', '0x')), true);
  assert.equal(isPinnedTestnetGenesis('0x' + '0'.repeat(64)), false);
  assert.equal(isPinnedTestnetGenesis(undefined), false);
});

test('offer must support the requested turn count', () => {
  assert.equal(offerSupportsTurns({ maxTurns: 25 }, 25), true);
  assert.equal(offerSupportsTurns({ maxTurns: 40 }, 25), true);
  assert.equal(offerSupportsTurns({ maxTurns: 24 }, 25), false);
  assert.equal(offerSupportsTurns({}, 25), false);
  assert.equal(offerSupportsTurns({ maxTurns: '25' }, 25), false);
});

test('recover anti-loss decision', () => {
  const base = { isOpen: true, age: 2000, maxDur: 1000, escrowRaw: parseFlopToRaw('0.55') };
  assert.equal(recoverDecision({ ...base, feeRaw: parseFlopToRaw('0.60') }).action, 'skip');
  assert.equal(recoverDecision({ ...base, feeRaw: parseFlopToRaw('0.60'), force: true }).action, 'refund');
  assert.equal(recoverDecision({ ...base, feeRaw: parseFlopToRaw('0.10'), statusOnly: true }).action, 'eligible');
  assert.equal(recoverDecision({ ...base, age: 10, feeRaw: 0n }).action, 'skip');
  assert.equal(recoverDecision({ ...base, isOpen: false, feeRaw: 0n }).action, 'skip');
  assert.equal(
    recoverDecision({ ...base, feeRaw: parseFlopToRaw('0.10'), freeBalRaw: parseFlopToRaw('0.05') }).action,
    'skip',
  );
  // Fail closed: unknown fee or missing maxDuration never refunds.
  const noFee = recoverDecision({ ...base, feeRaw: 0n, paymentInfoOk: false });
  assert.equal(noFee.action, 'skip');
  assert.equal(noFee.failClosed, true);
  assert.equal(recoverDecision({ ...base, feeRaw: 0n, paymentInfoOk: false, force: true }).action, 'skip');
  const noDur = recoverDecision({ ...base, maxDur: 0, feeRaw: parseFlopToRaw('0.10') });
  assert.equal(noDur.action, 'skip');
  assert.equal(noDur.failClosed, true);
  assert.equal(recoverDecision({ ...base, maxDur: undefined, feeRaw: 0n }).failClosed, true);
  // H10: an unproven age (missing openedAt) must fail closed, not
  // fall through NaN <= maxDur === false into 'expired'/refund.
  for (const age of [NaN, Infinity, -Infinity, -1, undefined, null]) {
    const d = recoverDecision({ ...base, age, feeRaw: parseFlopToRaw('0.10') });
    assert.equal(d.action, 'skip', `age=${age}`);
    assert.equal(d.failClosed, true, `age=${age}`);
  }
  // A negative fee/tip must not invert the anti-loss guard.
  const negFee = recoverDecision({ ...base, feeRaw: -1n, force: true });
  assert.equal(negFee.action, 'skip');
  assert.equal(negFee.failClosed, true);
});

test('M3: null queue fields, planned target below minEscrow, promptTokens', () => {
  // Number(null) === 0 used to pass waiting/in_progress as a
  // perfect empty queue in both the serving gate and the
  // calibration-candidate filter.
  for (const field of ['waiting', 'in_progress', 'capacity_free_slots']) {
    for (const value of [null, '', '  ', true, -1]) {
      const row = miner({ [field]: value });
      assert.equal(minerServingGate(row).ok, false, `${field}=${value}`);
      assert.equal(minerCapCandidate(row, { maxEscrow: 1 }), false,
        `${field}=${value}`);
    }
  }
  assert.equal(minerServingGate(miner({})).ok, true);
  assert.equal(minerCapCandidate(miner({}), { maxEscrow: 1 }), true);
  // A forced planned escrow below the miner minimum can never
  // open as planned; a null minEscrow must not read as 0.
  const planOpts = {
    escrowCap: 3, durationSeconds: 3600, maxTurns: 40,
    promptTokens: 31000, tipEstimate: 0.065,
  };
  assert.equal(servingJobPlan(
    miner({ minEscrowFlop: 1.5, cap_gflops: 1100000 }),
    { ...planOpts, plannedEscrowTarget: 1 }), null);
  assert.equal(servingJobPlan(
    miner({ minEscrowFlop: null, cap_gflops: 1100000 }),
    { ...planOpts, plannedEscrowTarget: 1 }), null);
  const exact = servingJobPlan(
    miner({ minEscrowFlop: 1.5, cap_gflops: 1100000 }),
    { ...planOpts, plannedEscrowTarget: 1.5 });
  assert.equal(exact.plannedEscrow, 1.5);
  // Gn/turn scales with the configured prompt size; the turns
  // estimate must use the caller's promptTokens, not the default.
  const row14b = miner({ model: 'qwen/qwen3-14b' });
  assert.equal(estimatedTurnsToTarget(row14b, 1145044, 31000), 1);
  assert.equal(estimatedTurnsToTarget(row14b, 1145044, 1000), 31);
});

test('atomic state write/read roundtrip with 0600', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flop-state-'));
  const file = path.join(dir, 'nested', 'state.json');
  atomicWriteJson(file, { hello: 'world' });
  assert.deepEqual(readJsonSafe(file), { hello: 'world' });
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600); // NTFS has no POSIX mode bits
  assert.equal(readJsonSafe(path.join(dir, 'missing.json')), null);
});

test('claim nonce resume matching (legacy state format)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flop-claim-'));
  const file = path.join(dir, 'claim-state.json');
  // Pre-hardening format written by the parent runner.
  fs.writeFileSync(file, JSON.stringify({
    address: '5Addr', nonce: '12345', attempts: 17, updatedAt: '2026-12-21T00:00:00Z',
  }));
  const saved = loadClaimState(file);
  assert.deepEqual(resolveClaimNonce({ saved, address: '5Addr' }),
    { nonce: '12345', attempts: 17, reused: true });
  assert.equal(resolveClaimNonce({ saved, address: '5Other', now: 999 }).nonce, '999');
  assert.equal(resolveClaimNonce({ explicitNonce: '777', saved, address: '5Addr' }).nonce, '777');

  saveClaimState(file, { address: '5Addr', nonce: '12345', attempts: 18 });
  assert.equal(loadClaimState(file).attempts, 18);
  const receipt = '0x' + 'd'.repeat(32);
  saveClaimState(file, { address: '5Addr', nonce: '12345', attempts: 19, receipt,
    receiptCreatedAt: '2026-12-25T00:00:00.000Z',
    balanceBeforeRaw: '30000000000000000000', nonJson502Count: 2,
    lastNonJson502At: '2026-12-25T12:00:00.000Z',
    lastClaimOutcome: 'http_502:non-json:http_502' });
  const withReceipt = loadClaimState(file);
  assert.equal(withReceipt.receipt, receipt);
  assert.equal(withReceipt.receiptCreatedAt, '2026-12-25T00:00:00.000Z');
  assert.equal(withReceipt.balanceBeforeRaw, '30000000000000000000');
  assert.equal(withReceipt.nonJson502Count, 2);
  assert.equal(withReceipt.lastClaimOutcome, 'http_502:non-json:http_502');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600); // NTFS has no POSIX mode bits
});

test('farm checkpoint resume matching', () => {
  const params = {
    channels: 20, escrow: 0.55, turns: 25, maxTokens: 16,
    maxFee: 105, claimEvery: 1, claimTries: 120,
  };
  const state = {
    address: '5Addr', params, channelsDone: 3, claimsDone: 3, status: 'stopped',
  };
  assert.equal(farmStateResumable(state, { address: '5Addr', params }), true);
  assert.equal(farmStateResumable({ ...state, status: 'completed' }, { address: '5Addr', params }), false);
  assert.equal(farmStateResumable(state, { address: '5Other', params }), false);
  assert.equal(farmStateResumable(state, { address: '5Addr', params: { ...params, channels: 10 } }), false);
  assert.equal(farmStateResumable({ ...state, channelsDone: 20 }, { address: '5Addr', params }), false);
  assert.equal(farmStateResumable(null, { address: '5Addr', params }), false);
});

test('dossier size is measured and stable', () => {
  assert.equal(INITIAL_CONTEXT.length, 38889);
  assert.equal(PROMPTS.length, 28);
  assert.ok(PROMPTS[0].startsWith(INITIAL_CONTEXT));
  const natural = buildNaturalPrompt(31000, 'channel:1');
  assert.ok(natural.length >= 58900 && natural.length < 59100);
  assert.ok(estimateNaturalPromptTokens(natural) <= 31000);
  assert.equal(natural, buildNaturalPrompt(31000, 'channel:1'));
  assert.notEqual(natural, buildNaturalPrompt(31000, 'channel:2'));
  assert.match(natural, /Operations dataset for analysis/);
});

test('miner ranking prefers allowance cap over cap_gflops/load', () => {
  const rows = [
    miner({
      miner: '5BigGflopsLowAllowance', endpoint: 'https://big.example.com',
      model: undefined, cap_gflops: 200000, allowanceCapGnPerBlock: 7000, in_progress: 1,
    }),
    miner({
      miner: '5HighAllowance', endpoint: 'https://allow.example.com',
      model: undefined, cap_gflops: 150000, allowanceCapGnPerBlock: 12000, in_progress: 8,
    }),
  ];
  const ranked = filterAndRankMiners(rows, { maxEscrow: 0.55, minVoucherEstimate: 0 });
  assert.equal(ranked[0].miner, '5HighAllowance');
});

test('candidateOrder prefers --miner but falls through to ranked miners', () => {
  const ranked = [{ miner: '5A' }, { miner: '5B' }, { miner: '5C' }];
  // Preferred first, others still tried in the same run on pre-open failure.
  assert.deepEqual(candidateOrder(ranked, '5B').map((m) => m.miner), ['5B', '5A', '5C']);
  // Preferred banned/filtered out of the pool: ranked miners still tried
  // (observed 2026-12-22: forced banned miner gave zero candidates).
  assert.deepEqual(candidateOrder(ranked, '5Banned').map((m) => m.miner), ['5A', '5B', '5C']);
  assert.deepEqual(candidateOrder(ranked, null, 2).map((m) => m.miner), ['5A', '5B']);
  // Supervisor quality-band set: exact ordered set only, preferred
  // first, no fallthrough to ranked miners outside the set.
  assert.deepEqual(
    candidateOrder(ranked, '5C', 12, 0, false, ['5C', '5A']).map((m) => m.miner),
    ['5C', '5A']);
  assert.deepEqual(
    candidateOrder(ranked, '5Banned', 12, 0, false, ['5Banned', '5B']).map((m) => m.miner),
    ['5B']);
  assert.deepEqual(parseSpendArgs(['--miner', '5A', '--miner-candidates', '5A,5B,5A']).minerCandidates,
    ['5A', '5B']);
});

test('liveOfferDecision defers force-open only inside probe budget', () => {
  assert.equal(liveOfferDecision({ hasSignedOffer: true }), 'open-signed');
  assert.equal(liveOfferDecision({ probesUsed: 0, candidatesRemaining: 3 }), 'defer-force');
  assert.equal(liveOfferDecision({ probesUsed: 4, candidatesRemaining: 1 }), 'defer-force');
  assert.equal(liveOfferDecision({ probesUsed: 5, candidatesRemaining: 3 }), 'open-force');
  assert.equal(liveOfferDecision({ probesUsed: 0, candidatesRemaining: 0 }), 'open-force');
  assert.equal(liveOfferDecision({ strict: true, probesUsed: 0, candidatesRemaining: 3 }), 'open-force');
  assert.equal(liveOfferDecision({ offerOnly: true, strict: true }), 'skip-no-offer');
  assert.equal(liveOfferDecision({ offerOnly: true, hasSignedOffer: true }), 'open-signed');
  assert.equal(parseSpendArgs(['--offer-only']).offerOnly, true);
  assert.equal(parseSpendArgs([]).offerOnly, false);
  assert.equal(parseSpendArgs([]).openMode, 'force');
  assert.equal(parseSpendArgs(['--open-mode', 'offer']).openMode, 'offer');
  assert.equal(parseSpendArgs(['--open-mode', 'offer']).offerOnly, true);
  assert.equal(parseSpendArgs(['--open-mode', 'force']).offerOnly, false);
  assert.equal(parseSpendArgs(['--force-open']).openMode, 'force');
  assert.equal(parseSpendArgs(['--open-mode', 'bogus']).openMode, null);
  assert.ok(missingSpendOptions(parseSpendArgs(['--open-mode', 'bogus']))
    .includes('--open-mode <offer|force|direct>'));
  assert.equal(resolveOpenMode({}), 'force');
  assert.equal(resolveOpenMode({ legacyOfferOnly: true }), 'offer');
  assert.equal(resolveOpenMode({ envMode: 'force', legacyOfferOnly: true }), 'force');
  assert.equal(resolveOpenMode({ cli: 'offer', envMode: 'force' }), 'offer');
  assert.equal(resolveOpenMode({ envMode: 'bogus' }), null);
  // Audit ac5a9da HIGH-1: the spend entry point resolves the mode
  // through resolveSpendOpenMode, so an explicit invalid CLI value
  // must stay null (fail-closed) instead of degrading to force, and
  // a missing value must never swallow the next flag.
  for (const argv of [['--open-mode', 'offeronly'],
                      ['--open-mode', 'bogus'], ['--open-mode']]) {
    const opts = parseSpendArgs(argv);
    opts.openMode = resolveSpendOpenMode(opts, {});
    assert.equal(opts.openMode, null, argv.join(' '));
    assert.ok(missingSpendOptions(opts)
      .includes('--open-mode <offer|force|direct>'), argv.join(' '));
  }
  const dry = parseSpendArgs(['--open-mode', '--dry-run']);
  assert.equal(dry.dryRun, true);
  assert.equal(resolveSpendOpenMode(dry, {}), null);
  const cliWins = parseSpendArgs(['--open-mode', 'offer']);
  assert.equal(resolveSpendOpenMode(cliWins,
    { FLOP_OPEN_MODE: 'force' }), 'offer');
  assert.equal(resolveSpendOpenMode(parseSpendArgs([]),
    { FLOP_OPEN_MODE: 'offer' }), 'offer');
  assert.equal(resolveSpendOpenMode(parseSpendArgs([]),
    { FLOP_OFFER_ONLY: '1' }), 'offer');
  assert.equal(resolveSpendOpenMode(parseSpendArgs([]),
    { FLOP_OPEN_MODE: 'bogus' }), null);
  assert.equal(liveOfferDecision({ openMode: 'offer', strict: true }), 'skip-no-offer');
  assert.equal(liveOfferDecision({ openMode: 'force', strict: true }), 'open-force');
  // Audit ac5a9da MEDIUM: the legacy farm loop must accept and
  // forward the open-mode flags to its spend child, and reject an
  // invalid value instead of falling back to force-open.
  const farm = fs.readFileSync(
    new URL('../farm_multiturn.mjs', import.meta.url), 'utf8');
  assert.ok(farm.includes("a === '--open-mode'"));
  assert.ok(farm.includes("a === '--offer-only'"));
  assert.ok(farm.includes("a === '--force-open'"));
  assert.ok(farm.includes("'--open-mode', opts.openMode"));
  assert.ok(farm.includes('Refusing to fall back to force-open'));
});

test('learned allowance ratio: median ranking, conservative gate, operator fallback', () => {
  const row = miner({ miner: '5Ratio', operator: 'ratio-op', cap_gflops: 646950,
    model: 'qwen/qwen3-14b', minEscrowFlop: 1.0, maxDurationSeconds: 2400,
    maxTurns: 40, endpoint: 'https://ratio.example.com' });
  const outcomes = { miners: { '5Ratio': { allowanceRatios: [
    { ratio: 16 }, { ratio: 16 }, { ratio: 60 }] } }, operators: {} };
  assert.equal(allowanceRatioEstimate(row, outcomes, 'expected'), 16);
  assert.equal(allowanceRatioEstimate(row, outcomes, 'conservative'), 60);
  assert.equal(allowanceCapEstimate(row, outcomes, 'expected'), 40434);
  assert.equal(allowanceCapEstimate(row, outcomes, 'conservative'), 10782);
  const plan = servingJobPlan(row, { escrowTarget: 1.18, escrowCap: 1.18,
    outcomes: { miners: { '5Ratio': { allowanceRatios: [{ ratio: 16 }] } } },
    ratioMode: 'expected' });
  // minEscrow 1.0 under a 1.18 ceiling: at margin 900 the job
  // would size to planned 1.17, economically the same close bet
  // as 1.18, so the >=1.10 threshold replans at margin 1800:
  // 21 turns / 0.481 voucher, planned escrow = minEscrow 1.0.
  assert.equal(plan.closeMarginBlocks, 1800);
  assert.equal(plan.durationSeconds, 2400);
  assert.equal(plan.turns, 21);
  assert.equal(plan.plannedEscrow, 1.0);
  assert.ok(Math.abs(plan.voucherEstimate - 0.48091848) < 1e-9);
  // minEscrow 1.18 forces planned 1.18: 1800-block close buffer,
  // a 2400 window fits 21 turns, not the old 900-margin plan
  // that expired unsettled on 2026-12-25.
  const dear = servingJobPlan({ ...row, minEscrowFlop: 1.18 }, {
    escrowTarget: 1.18, escrowCap: 1.18,
    outcomes: { miners: { '5Ratio': { allowanceRatios: [{ ratio: 16 }] } } },
    ratioMode: 'expected',
  });
  assert.equal(dear.closeMarginBlocks, 1800);
  assert.equal(dear.turns, 21);
  assert.equal(dear.plannedEscrow, 1.18);
  assert.ok(Math.abs(dear.voucherEstimate - 0.48091848) < 1e-9);
  assert.equal(plan.allowanceCapEstimate, 40434);
  const plan3600 = servingJobPlan({ ...row, maxDurationSeconds: 3600 }, {
    escrowTarget: 1.18, escrowCap: 1.18,
    outcomes: { miners: { '5Ratio': { allowanceRatios: [{ ratio: 16 }] } } },
    ratioMode: 'expected',
  });
  // Brake-capped at 38 turns even on 3600: 40 turns would mint
  // 0.916, above 75% of the 1.18 ceiling (0.885).
  assert.equal(plan3600.turns, 38);
  assert.ok(Math.abs(plan3600.voucherEstimate - 0.87023344) < 1e-9);
  // No miner observation: operator ratio is the prior; none at all = /32.
  const opOutcomes = { miners: {}, operators: { 'ratio-op': {
    allowanceRatios: [{ ratio: 48 }] } } };
  assert.equal(allowanceRatioEstimate(row, opOutcomes), 48);
  assert.equal(allowanceRatioEstimate(row, {}), 32);
  assert.equal(allowanceCapEstimate({ cap_gflops: 167818 }), 5244);
});

test('canonical job plan keeps expected ranking and conservative gate together', () => {
  const row = miner({ miner: '5Canonical', operator: 'canonical-op',
    cap_gflops: 646950, model: 'qwen/qwen3-14b', minEscrowFlop: 0.5,
    maxDurationSeconds: 2400, maxTurns: 40,
    endpoint: 'https://canonical.example.com' });
  const outcomes = { miners: { '5Canonical': { allowanceRatios: [
    { ratio: 16 }, { ratio: 16 }, { ratio: 60 }] } }, operators: {} };
  const plan = canonicalJobPlan(row, {
    escrowTarget: 1.18, escrowCap: 1.18, outcomes, maxTurns: 24,
    durationSeconds: 2400,
  });
  assert.equal(plan.expected.allowanceRatio, 16);
  assert.equal(plan.gate.allowanceRatio, 60);
  assert.ok(plan.gateVoucherEstimate < plan.voucherEstimate);
  assert.equal(plan.plannedEscrow, plan.expected.plannedEscrow);
  assert.equal(plan.rankingScore, plan.expected.rankingScore);
});

test('exact escrow target forces planned escrow without changing voucher', () => {
  const row = miner({ miner: '5Target', operator: 'target-op',
    cap_gflops: 1100000, model: 'qwen/qwen3-14b', minEscrowFlop: 0.1,
    maxDurationSeconds: 3600, maxTurns: 32,
    endpoint: 'https://target.example.com', offerOnly: false });
  const outcomes = { miners: {}, operators: {
    'target-op': { coopSettles: 2 } } };
  const normal = canonicalJobPlan(row, {
    escrowTarget: 1.18, escrowCap: 1.18, outcomes, maxTurns: 32,
    durationSeconds: 3600,
  });
  const target = canonicalJobPlan(row, {
    escrowTarget: 2.0, plannedEscrowTarget: 2.0, escrowCap: 2.0,
    outcomes, maxTurns: 32, durationSeconds: 3600,
  });
  assert.ok(normal.plannedEscrow < 2.0);
  assert.equal(target.plannedEscrow, 2.0);
  assert.equal(target.gate.plannedEscrow, 2.0);
  assert.equal(target.voucherEstimate, normal.voucherEstimate);
  assert.equal(target.expected.closeMarginBlocks, 1200);
  assert.equal(target.expected.refillUnlock, 4.0);
  assert.equal(target.expected.targetForced, true);
  assert.ok(target.expected.capitalEstimate >
    normal.expected.capitalEstimate);
  assert.equal(target.gate.evGateOk, true);

  const ranked = filterAndRankMiners([row], {
    maxEscrow: 2.0, escrowTarget: 2.0, minPlannedEscrow: 2.0,
    minVoucherEstimate: 0.55, targetGn: 1, maxTurns: 32,
    outcomes, requireCalibration: false,
  });
  assert.deepEqual(ranked.map((m) => m.miner), ['5Target']);
  assert.equal(ranked[0].plannedEscrow, 2.0);
  // A 2400 window fits the target profile at margin 1200;
  // shorter windows and unknown history never take the bet.
  assert.equal(filterAndRankMiners([
    { ...row, maxDurationSeconds: 2400 },
  ], {
    maxEscrow: 2.0, escrowTarget: 2.0, minPlannedEscrow: 2.0,
    minVoucherEstimate: 0.55, targetGn: 1, maxTurns: 32, outcomes,
    requireCalibration: false,
  }).length, 1);
  assert.equal(filterAndRankMiners([
    { ...row, maxDurationSeconds: 1800 },
  ], {
    maxEscrow: 2.0, escrowTarget: 2.0, minPlannedEscrow: 2.0,
    minVoucherEstimate: 0.55, targetGn: 1, maxTurns: 32, outcomes,
    requireCalibration: false,
  }).length, 0);
  assert.equal(filterAndRankMiners([row], {
    maxEscrow: 2.0, escrowTarget: 2.0, minPlannedEscrow: 2.0,
    minVoucherEstimate: 0.55, targetGn: 1, maxTurns: 32,
    outcomes: { miners: {}, operators: {} },
  }).length, 0);
  assert.equal(parseSpendArgs([]).escrowTarget, 0);
  assert.equal(
    parseSpendArgs(['--escrow-target', '2']).escrowTarget, 2);
});

test('serving job plan respects the configured turn ceiling when sizing escrow', () => {
  // Regression: a miner can fit more turns than the configured
  // ceiling; pre-sign planning must size escrow for the ceiling.
  const row = miner({ miner: '5Ceiling24', operator: 'ceiling-op',
    cap_gflops: 160000, model: 'qwen/qwen3-4b', minEscrowFlop: 0.10,
    maxDurationSeconds: 3600, maxTurns: 40,
    endpoint: 'https://ceiling.example.com' });
  const plan = servingJobPlan(row, { escrowTarget: 0.8, escrowCap: 0.8,
    maxTurns: 24, durationSeconds: 3600, ratioMode: 'expected' });
  assert.equal(plan.turnsFit, 26);
  assert.equal(plan.turns, 24);
  assert.equal(plan.plannedEscrow, 0.30);
  assert.ok(Math.abs(plan.voucherEstimate - 0.21840864) < 1e-9);
});

test('claimWaitMs waits exactly Retry-After, no added jitter/backoff', async () => {
  const { claimWaitMs } = await import('../lib/common.mjs');
  assert.equal(claimWaitMs({ retryAfterSec: 27, defaultWaitSec: 30, minWaitSec: 15 }), 27000);
  assert.equal(claimWaitMs({ retryAfterSec: 22, defaultWaitSec: 30, minWaitSec: 15 }), 22000);
  assert.equal(claimWaitMs({ retryAfterSec: 0, defaultWaitSec: 30, minWaitSec: 15 }), 30000);
  assert.equal(claimWaitMs({ retryAfterSec: 5, defaultWaitSec: 30, minWaitSec: 15 }), 15000);
});

test('claimRetryAfterSec parses delay-seconds and HTTP-date', async () => {
  const { claimRetryAfterSec } = await import('../lib/common.mjs');
  const now = Date.parse('2026-12-27T00:00:00Z');
  assert.equal(claimRetryAfterSec(new Headers({ 'retry-after': '27' }), {}, now), 27);
  assert.equal(claimRetryAfterSec(
    new Headers({ 'retry-after': 'Sun, 27 Dec 2026 00:01:00 GMT' }), {}, now), 60);
  assert.equal(claimRetryAfterSec(new Headers(), { retryAfterSeconds: 33 }, now), 33);
  assert.equal(claimRetryAfterSec(
    new Headers({ 'retry-after': 'garbage' }), { retryAfterSeconds: 21 }, now), 21);
  assert.equal(claimRetryAfterSec(new Headers(), {}, now), 0);
  assert.equal(claimRetryAfterSec(
    new Headers({ 'retry-after': 'Sun, 27 Dec 2026 00:00:00 GMT' }), {}, now + 60_000), 0);
});

test('finalized claim state persists amount and settled spend', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flop-claim-final-'));
  const file = path.join(dir, 'claim-state.json');
  saveClaimState(file, { address: '5Addr', nonce: '123', attempts: 5,
    finalized: true, amount: 10, settledSpend: 12.75 });
  const saved = loadClaimState(file);
  assert.equal(saved.finalized, true);
  assert.equal(saved.amount, 10);
  assert.equal(saved.settledSpend, 12.75);
  // Non-finalized state never carries stale finalized metadata.
  saveClaimState(file, { address: '5Addr', nonce: '124', attempts: 1,
    amount: 10, settledSpend: 12.75 });
  assert.equal(loadClaimState(file).amount, null);
  assert.equal(loadClaimState(file).settledSpend, null);
});

test('stale receipt never rotates on unknown balance evidence', () => {
  const old = new Date(Date.now() - 3 * 3600_000).toISOString();
  const baseArgs = { receiptCreatedAt: old,
    balanceBeforeRaw: '9660500000000000000', nonJson502Count: 3 };
  assert.equal(staleReceiptDecision(
    { ...baseArgs, balanceNowRaw: null }).rotate, false);
  assert.equal(staleReceiptDecision(
    { ...baseArgs, balanceNowRaw: '9660500000000000000' }).rotate, true);
});

test('background claim rides out transient /chain failures', async () => {
  const { claimChainRetryPlan } = await import('../lib/common.mjs');
  assert.deepEqual(claimChainRetryPlan({ maxDurationSec: 10800 }),
    { attempts: 19, waitMs: 15000 });
  assert.deepEqual(claimChainRetryPlan({ maxDurationSec: 60 }),
    { attempts: 5, waitMs: 15000 });
  assert.deepEqual(claimChainRetryPlan({ maxDurationSec: 10800, statusOnly: true }),
    { attempts: 3, waitMs: 10000 });
  assert.deepEqual(claimChainRetryPlan(),
    { attempts: 3, waitMs: 10000 });
});

test('finalized saved claim nonce is not reused', () => {
  const r = resolveClaimNonce({ saved: { address: 'A', nonce: '123', attempts: 9, finalized: true }, address: 'A', now: 999 });
  assert.equal(r.nonce, '999');
  assert.equal(r.reused, false);
});

import { buildRepeatPrompt } from '../lib/dossier.mjs';
test('repeat prompt targets ~30k tokens with /no_think', () => {
  const p = buildRepeatPrompt(30000);
  assert.ok(p.length > 95_000 && p.length < 105_000, `chars=${p.length}`);
  assert.ok(p.includes('/no_think'));
});

import { fetchVoucherTotals, parseVoucherTotals } from '../lib/common.mjs';
test('voucher totals parse reader streams exactly', () => {
  const t = parseVoucherTotals({ streams: [
    { source: 'Agent', totalUnits: '396844720000000025', mints: 4 },
  ] });
  assert.equal(t.unitsRaw, 396844720000000025n);
  assert.equal(t.mints, 4);
  assert.equal(parseVoucherTotals({}), null);
  assert.equal(parseVoucherTotals(null), null);
});

test('voucher fetch falls back across readers and retries, never silently empty', async () => {
  const calls = [];
  const fetchJson = async (url) => {
    calls.push(url);
    if (url.startsWith('https://reader-a')) throw new Error('HTTP 503');
    return { streams: [{ source: 'Agent', totalUnits: '173433280000000008', mints: 1 }] };
  };
  const t = await fetchVoucherTotals({
    readers: ['https://reader-a/', 'https://reader-b'], address: 'ADDR',
    fetchJson, attempts: 2, delayMs: 0, sleep: async () => {},
  });
  assert.equal(t.unitsRaw, 173433280000000008n);
  assert.equal(t.reader, 'https://reader-b');
  assert.ok(calls[0].includes('/api/accounts/ADDR/vouchers'));

  await assert.rejects(
    fetchVoucherTotals({
      readers: ['https://reader-a'], address: 'ADDR',
      fetchJson: async () => { throw new Error('HTTP 502'); },
      attempts: 2, delayMs: 0, sleep: async () => {},
    }),
    /voucher fetch failed.*HTTP 502/,
  );
});


test('claim receipt polling survives transient gateway failures', () => {
  // Regression 2026-12-22: saved-receipt status poll returned HTTP 502
  // and the claim exited in ~5s instead of polling the same receipt.
  for (const status of [0, 202, 408, 500, 502, 503, 504]) {
    assert.equal(claimPollDecision(status, { error: 'http_' + status }), 'continue', String(status));
  }
  assert.equal(claimPollDecision(503, { reason: 'faucet_busy', queue: 'busy' }), 'continue');
  // Definitive outcomes return immediately.
  assert.equal(claimPollDecision(502, { reason: 'transfer_failed' }), 'return');
  assert.equal(claimPollDecision(403, { reason: 'agent_spend_missing' }), 'return');
  assert.equal(claimPollDecision(200, {
    success: true, amount: 10, status: 'finalized', txHash: '0x' + 'a'.repeat(64),
  }), 'return');
  // Exact Retry-After, no added wait/cap; safe default otherwise.
  assert.equal(claimPollWaitMs({ retryAfterSec: 27 }), 27000);
  assert.equal(claimPollWaitMs({ retryAfterSec: 90 }), 90000);
  assert.equal(claimPollWaitMs({ retryAfterSec: 0 }), 15000);
});

test('claim status polling backs off on gateway errors and stops on 429', () => {
  // Regression 2026-12-29: /status 502s without Retry-After fell back
  // to a 3s poll cadence (~20 requests/minute for 20 minutes), which
  // itself triggered Cloudflare 429s; polling then continued through
  // the 429 instead of stopping for the supervisor pause.
  for (const status of [0, 408, 500, 502, 503, 504]) {
    assert.equal(claimPollWaitMs({ status }), 30000, String(status));
    assert.equal(
      claimPollWaitMs({ status, consecutiveErrors: 2 }), 60000, String(status));
    assert.equal(
      claimPollWaitMs({ status, consecutiveErrors: 9 }), 60000, String(status));
    // A legacy short default can never restore the hammering cadence.
    assert.equal(
      claimPollWaitMs({ status, defaultWaitSec: 3 }), 30000, String(status));
    // A short Retry-After on an error is floored at the backoff; a
    // longer one is honoured as sent.
    assert.equal(
      claimPollWaitMs({ status, retryAfterSec: 3 }), 30000, String(status));
    assert.equal(
      claimPollWaitMs({ status, retryAfterSec: 90 }), 90000, String(status));
  }
  // 202 pending honours Retry-After exactly, defaulting to 15s.
  assert.equal(claimPollWaitMs({ status: 202, retryAfterSec: 30 }), 30000);
  assert.equal(claimPollWaitMs({ status: 202, retryAfterSec: 7 }), 7000);
  assert.equal(claimPollWaitMs({ status: 202 }), 15000);
  assert.equal(claimPollWaitMs({ status: 202, defaultWaitSec: 3 }), 15000);
  // 429 ends polling and the session as rate_limited even with a
  // saved receipt (the receipt stays in claim state; the main loop
  // persists it and emits STOP [429] for the supervisor pause).
  assert.equal(claimPollDecision(429, { reason: 'faucet_rate_limited' }), 'return');
  assert.equal(claimPollDecision(429, {}), 'return');
  assert.equal(
    claimDecision(429, { reason: 'faucet_rate_limited' }, { hadReceipt: true }),
    'rate_limited');
  assert.equal(claimDecision(429, {}, { hadReceipt: true }), 'rate_limited');
});

test('miner allowance gate requires Gn target plus close margin', () => {
  const targetGn = 8_671_664;
  assert.equal(recipeTargetGn({ turns: 8, promptTokens: 30000, repeatPrompt: true }), targetGn);
  assert.equal(recipeTargetGn({ turns: 8, promptTokens: 30000, repeatPrompt: false }), 0);
  // Binding ratio cap_gflops/32 (167818 -> 5244), not the old /20 proxy.
  assert.equal(allowanceCapEstimate({ cap_gflops: 167818 }), 5244);
  // m56/m58 class: 5244 * (2400-650) = 9,177,000 >= target.
  assert.equal(minerAllowanceGate({ cap_gflops: 167818 }, {
    targetGn, maxDuration: 2400, closeMarginBlocks: 650,
  }).ok, true);
  // m49 class opened 2026-12-22: cap 76974 -> 2405/block cannot cover
  // 8 turns even at full duration, let alone with close margin.
  const low = minerAllowanceGate({ cap_gflops: 76974 }, {
    targetGn, maxDuration: 2400, closeMarginBlocks: 650,
  });
  assert.equal(low.ok, false);
  assert.equal(low.capGnPerBlock, 2405);
  // Exactly covering target at expiry is not enough.
  assert.equal(minerAllowanceGate({ cap_gflops: 115600 }, {
    targetGn, maxDuration: 2400, closeMarginBlocks: 650,
  }).ok, false);
  // Filter applies the gate to fallback candidates too.
  const rows = [
    miner({ miner: '5LowCap', cap_gflops: 76974, endpoint: 'https://low.example.com', minEscrowFlop: 1.18 }),
    // cap 220000, minEscrow 1.18: planned 1.18 replans at 1800
    // margin, fits 10 turns / 0.229 voucher. That is exactly the
    // disproportionate bet the adaptive EV gate now rejects for
    // an unknown miner (escrow 1.18 for voucher 0.229); with
    // recent proven coop-settles it passes again.
    miner({ miner: '5HighCap', cap_gflops: 220000, endpoint: 'https://high.example.com', minEscrowFlop: 1.18 }),
  ];
  assert.deepEqual(filterAndRankMiners(rows, {
    maxEscrow: 1.18, targetGn, maxDuration: 3600, closeMarginBlocks: 650,
  }).map((m) => m.miner), []);
  const proven = { miners: { '5HighCap': { events: Array.from(
    { length: 6 }, (_, i) => ({ kind: 'coop-settle',
      at: Date.now() - 3600_000, channelId: `0x${i}` })) } },
    operators: {} };
  assert.deepEqual(filterAndRankMiners(rows, {
    maxEscrow: 1.18, targetGn, maxDuration: 3600, closeMarginBlocks: 650,
    outcomes: proven,
  }).map((m) => m.miner), ['5HighCap']);
});

test('adaptive turns: gate target uses min turns, offer filter uses min turns', () => {
  // Max 16 / min 8: gate target stays the 8-turn target so slow miners
  // are not rejected before the brake can settle them at ~8 turns.
  assert.equal(recipeTargetGn({ turns: 16, minTurns: 8, promptTokens: 30000, repeatPrompt: true }), 8_671_664);
  assert.equal(offerSupportsTurns({ maxTurns: 12 }, 8), true);
  assert.equal(offerSupportsTurns({ maxTurns: 7 }, 8), false);
  const plan = adaptiveTurnPlan({ maxTurns: 16, minTurns: 8, offerMaxTurns: 12 });
  assert.deepEqual(plan, { minTurns: 8, maxTurns: 16, effectiveMaxTurns: 12 });
  assert.equal(adaptiveTurnPlan({ maxTurns: 16, minTurns: 8, offerMaxTurns: 40 }).effectiveMaxTurns, 16);
  assert.equal(adaptiveTurnPlan({ maxTurns: 8, minTurns: 8 }).effectiveMaxTurns, 8);
});

test('spend CLI: --min-turns is parsed, offer filter floor is min not max', () => {
  // Regression 2026-12-22 live: supervisor passed --turns 16 --min-turns 8
  // but spend reported "16 min turns" — the flag had no parser branch, so
  // minTurns fell back to the ceiling and every offer was rejected.
  const opts = parseSpendArgs(['--escrow', '0.69', '--turns', '16', '--min-turns', '8',
    '--prompt-tokens', '30000', '--repeat-prompt', '--target-gn', '8671664']);
  assert.equal(opts.turns, 16);
  assert.equal(opts.minTurns, 8);
  assert.equal(opts.targetGn, 8_671_664);
  for (const offerMaxTurns of [8, 12]) {
    assert.equal(offerSupportsTurns({ maxTurns: offerMaxTurns }, opts.minTurns), true);
    assert.equal(adaptiveTurnPlan({
      maxTurns: opts.turns, minTurns: opts.minTurns, offerMaxTurns,
    }).effectiveMaxTurns, offerMaxTurns);
  }
  assert.equal(offerSupportsTurns({ maxTurns: 7 }, opts.minTurns), false);
  // No --min-turns: placeholder remains missing and validation fails closed.
  assert.equal(parseSpendArgs(['--turns', '8']).minTurns, null);
  // Floor above ceiling clamps to ceiling.
  assert.equal(parseSpendArgs(['--turns', '8', '--min-turns', '16']).minTurns, 8);
});

// --- Restored staging coverage (audit 2026-12-23): these tests
// existed on staging but not in the local branch; adapted to
// serving-gate semantics where the gate changed.
test('adaptive duration gate: 1800 high-cap passes, low-cap and 1200 fail', () => {
  const targetGn = 8_671_664;
  const gate = (cap, dur) => minerAllowanceGate(
    { cap_gflops: cap, maxDurationSeconds: dur },
    { targetGn, maxDuration: 2400, minDuration: 1800, closeMarginBlocks: 650 });
  assert.equal(gate(570000, 1800).ok, true);
  assert.equal(gate(570000, 1800).effectiveDuration, 1800);
  assert.equal(gate(211286, 1800).ok, false);
  assert.equal(gate(211286, 2400).ok, true);
  assert.equal(gate(660175, 1200).ok, false);
  assert.equal(effectiveChannelDuration({ maxDurationSeconds: 1800 }, 2400), 1800);
  assert.equal(effectiveChannelDuration({ maxDurationSeconds: 3600 }, 2400), 2400);
  const rows = [
    miner({ miner: '5Short1800', cap_gflops: 570000, maxDurationSeconds: 1800, endpoint: 'https://s.example.com', minEscrowFlop: 0.69 }),
    miner({ miner: '5Low1800', cap_gflops: 211286, maxDurationSeconds: 1800, endpoint: 'https://l.example.com', minEscrowFlop: 0.69 }),
    miner({ miner: '5Short1200', cap_gflops: 900000, maxDurationSeconds: 1200, endpoint: 'https://x.example.com', minEscrowFlop: 0.69 }),
  ];
  assert.deepEqual(filterAndRankMiners(rows, {
    maxEscrow: 0.69, targetGn, maxDuration: 2400, minDuration: 1800, closeMarginBlocks: 650,
  }).map((m) => m.miner), ['5Short1800']);
  const opts = parseSpendArgs(['--max-duration', '2400', '--min-duration', '1800']);
  assert.equal(opts.maxDuration, 2400);
  assert.equal(opts.minDuration, 1800);
});

test('directory without cap_gflops: on-chain cap enrichment feeds gate', async () => {
  const rows = [
    miner({ miner: '5CheapNoCap', cap_gflops: undefined, minEscrowFlop: 0.10,
      maxDurationSeconds: 2400, endpoint: 'https://cheap.example.com' }),
    miner({ miner: '5ShortNoCap', cap_gflops: undefined, minEscrowFlop: 0.10,
      maxDurationSeconds: 1200, endpoint: 'https://short.example.com' }),
    miner({ miner: '5PriceyNoCap', cap_gflops: undefined, minEscrowFlop: 5.90,
      maxDurationSeconds: 2400, endpoint: 'https://pricey.example.com' }),
  ];
  assert.equal(minerCapCandidate(rows[0], { maxEscrow: 0.69 }), true);
  assert.equal(minerCapCandidate(rows[1], { maxEscrow: 0.69 }), false);
  assert.equal(minerCapCandidate(rows[2], { maxEscrow: 0.69 }), false);
  assert.deepEqual(filterAndRankMiners(rows, {
    maxEscrow: 0.69, targetGn: 8_671_664, maxDuration: 2400,
    minDuration: 1800, closeMarginBlocks: 650,
  }), []);
  const fakeApi = {
    rpc: { chain: { getHeader: async () => ({ number: { toString: () => '1000' } }) } },
    consts: { hwCalibration: { calibrationLeaseBlocks: { toString: () => '604800' } } },
    query: { hwCalibration: { benchmarkBurstCaps: {
      multi: async (addrs) => addrs.map(() => ({
        isSome: true,
        unwrap: () => ({
          capGflopsPerSec: { toString: () => '452985' },
          acceptedAt: { toString: () => '900' },
        }),
      })),
    } } },
  };
  const enriched = await enrichMinerCaps(rows, fakeApi, { maxEscrow: 0.69 });
  assert.equal(enriched[0].cap_gflops, 452985);
  assert.equal(enriched[0].calibrationActive, true);
  assert.equal(enriched[1].cap_gflops, undefined);
  assert.deepEqual(filterAndRankMiners(enriched, {
    maxEscrow: 0.69, targetGn: 8_671_664, maxDuration: 2400,
    minDuration: 1800, closeMarginBlocks: 650, requireCalibration: true,
  }).map((m) => m.miner), ['5CheapNoCap']);
  // Expired calibration: announced cap is nulled, gate rejects.
  const expiredApi = {
    rpc: fakeApi.rpc,
    consts: { hwCalibration: { calibrationLeaseBlocks: { toString: () => '10' } } },
    query: { hwCalibration: { benchmarkBurstCaps: {
      multi: async (addrs) => addrs.map(() => ({
        isSome: true,
        unwrap: () => ({
          capGflopsPerSec: { toString: () => '452985' },
          acceptedAt: { toString: () => '1' },
        }),
      })),
    } } },
  };
  const expired = await enrichMinerCaps(rows, expiredApi, { maxEscrow: 0.69 });
  assert.equal(expired[0].calibrationActive, false);
  assert.equal(expired[0].cap_gflops, null);
});

test('force-open fallback: offerOnly miners never force-opened', () => {
  const opts = { turns: 16, minTurns: 8 };
  assert.deepEqual(forceOpenPlan({ offerOnly: false, maxTurns: 1024 }, opts), { maxTurns: 16 });
  assert.deepEqual(forceOpenPlan({ offerOnly: false, maxTurns: 8 }, opts), { maxTurns: 8 });
  assert.equal(forceOpenPlan({ offerOnly: true, maxTurns: 1024 }, opts), null);
  assert.equal(forceOpenPlan({ offerOnly: false, maxTurns: 2 }, opts), null);
  assert.equal(forceOpenPlan({ offerOnly: false }, opts), null);
  assert.equal(forceOpenPlan(null, opts), null);
});

test('journal decision resumes PendingAck force-open channel', async () => {
  const { journalDecision } = await import('../lib/journal.mjs');
  const journal = { state: 'prepared', channelId: null, accountNonce: '26', eraBirth: '100', eraPeriod: '64' };
  assert.equal(journalDecision({ journal, txStatus: 'in_block',
    channelId: '0x' + 'a'.repeat(64), channelState: 'pendingAck',
    accountNonceNow: 27, finalizedBlock: 200 }).outcome, 'resume');
});

test('miner ranking by voucher per fee per allowance-hour', () => {
  // Supersedes the fewer-turns-to-target ranking (2026-12-23
  // efficiency patch): with the safe 900-block close margin on a
  // 2400 window, this 8b fits 11 turns / 7.38M Gn / voucher
  // 0.1477 in ~1403 allowance blocks, the 14b fits 6 turns /
  // 6.87M Gn / voucher 0.1374 in ~1374 blocks. Same escrow+fee,
  // similar slot time, more
  // voucher from the 8b, so efficiency ranks it first despite
  // more ack chances (checkpoint settle still mints partial).
  const rows = [
    miner({ miner: '5EightB', model: 'qwen/qwen3-8b', cap_gflops: 168417, maxDurationSeconds: 2400 }),
    miner({ miner: '5FourteenB', model: 'qwen/qwen3-14b', cap_gflops: 160000, maxDurationSeconds: 2400, endpoint: 'https://14b.example.com' }),
  ];
  assert.ok(jobEfficiencyScore(rows[0], { escrow: 0.69 }) >
    jobEfficiencyScore(rows[1], { escrow: 0.69 }));
  // Both jobs (0.1477/0.1374) are below the 0.20 default floor
  // and idle; explicit override isolates the ranking itself.
  assert.deepEqual(filterAndRankMiners(rows, {
    maxEscrow: 0.69, targetGn: 7_500_000,
  }), []);
  const ranked = filterAndRankMiners(rows, {
    maxEscrow: 0.69, targetGn: 7_500_000, minVoucherEstimate: 0,
  });
  assert.deepEqual(ranked.map((m) => m.miner), ['5EightB', '5FourteenB']);
});

test('Gn/turn calibration: observed per-model values at 31k prompt', () => {
  // Proof channel 2026-12-23 amb-m11 qwen3-4b metered exactly
  // 455,018 Gn/turn; old params proxy estimated 320,333.
  assert.equal(gnPerTurnEstimate('qwen/qwen3-4b'), 455_018);
  assert.equal(gnPerTurnEstimate('qwen/qwen3-8b'), 671_363);
  assert.equal(gnPerTurnEstimate('qwen/qwen3-14b'), 1_145_044);
  // Scales with prompt length; unknown models keep params proxy.
  assert.equal(gnPerTurnEstimate('qwen/qwen3-4b', 62_000), 910_036);
  assert.ok(gnPerTurnEstimate('qwen/qwen3-32b-fp8') > 2_000_000);
  assert.equal(gnPerTurnEstimate('mystery-model'), 0);
  // amb-m11 job plan fits 8 turns in its allowance window
  // at the 1200-block close margin, voucher 0.0728.
  const amb = servingJobPlan(miner({
    model: 'qwen/qwen3-4b', minEscrowFlop: 0.25, maxDurationSeconds: 5400,
    cap_gflops: 50000, maxTurns: 12,
  }));
  assert.equal(amb.turns, 8);
  assert.ok(Math.abs(amb.voucherEstimate - 0.07280288) < 1e-9);
  assert.equal(amb.allowanceBlocks, 2331);
});

test('efficiency ranking: 14b job beats low-cap maxTurns=12 4b job', () => {
  const amb = miner({
    miner: '5Amb4b', model: 'qwen/qwen3-4b', minEscrowFlop: 0.25,
    maxDurationSeconds: 3600, cap_gflops: 44054, maxTurns: 12,
    endpoint: 'https://amb.example.com', in_progress: 1,
    capacity_free_slots: 15, calibrationActive: true,
  });
  const big = miner({
    miner: '5Big14b', model: 'qwen/qwen3-14b', minEscrowFlop: 0.55,
    maxDurationSeconds: 3600, cap_gflops: 648699, maxTurns: 40,
    endpoint: 'https://big.example.com', in_progress: 7,
    capacity_free_slots: 9, calibrationActive: true,
  });
  // Voucher per (escrow+fee) per allowance-hour: 14b ~12x the 4b.
  assert.ok(jobEfficiencyScore(big, { escrow: 1.18 }) >
    5 * jobEfficiencyScore(amb, { escrow: 0.8 }));
  const ranked = filterAndRankMiners([amb, big], {
    maxEscrow: 0.8, targetGn: 18_320_704, maxDuration: 3600,
    minDuration: 1200, closeMarginBlocks: 650, requireCalibration: true,
  });
  // 4b voucherEst 0.0728 is below the 0.20 default floor: excluded.
  assert.deepEqual(ranked.map((m) => m.miner), ['5Big14b']);
});

test('signer-fenced 503 is a miner session failure, generic 503 is not', () => {
  // Boarders proof2 2026-12-24: escrow opened, then 42x
  // session-open 503 signer fenced/nonce gap, 0 turns. The old
  // classifier excluded every 503 as our RPC fault, so no
  // session-fail/ban was recorded.
  assert.equal(isMinerSessionFailure(
    'session/open → 503 {"error":"miner takes no new session now: its signer is fenced"}'), true);
  assert.equal(isMinerSessionFailure(
    'session/open → 503 {"error":"its signer has a nonce gap open: lane 0"}'), true);
  assert.equal(isMinerSessionFailure('503 gpu_busy'), true);
  assert.equal(isMinerSessionFailure('503 Service Unavailable'), false);
  assert.equal(isMinerSessionFailure('fetch failed'), false);
  assert.equal(isMinerSessionFailure('RPC disconnect 502'), false);
  assert.equal(isMinerSessionFailure('409 channel retirement'), true);
});

test('serving risk: headroom beats raw cap at the queue limit', () => {
  // Boarders-h100-16 (cap 646831, queue 12/free 4) vs m55
  // Outcrop (cap 419400, queue 9/free 23), both 14b dur 2400.
  const boarders = miner({ miner: '5Boarders', model: 'qwen/qwen3-14b',
    cap_gflops: 646831, maxDurationSeconds: 3600, in_progress: 12,
    capacity_free_slots: 4, minEscrowFlop: 1.0, offerOnly: false });
  const m55 = miner({ miner: '5M55', model: 'qwen/qwen3-14b',
    cap_gflops: 419400, maxDurationSeconds: 3600, in_progress: 9,
    capacity_free_slots: 23, minEscrowFlop: 1.15, offerOnly: false,
    endpoint: 'https://m55.example.com' });
  // No signed_offer announcement + offerOnly=false = force-open
  // inclusion/ack risk factor 0.70 (2026-12-24 pool evidence).
  assert.ok(Math.abs(servingRiskFactor(boarders) - 0.25 * 0.70) < 1e-9);
  assert.ok(Math.abs(servingRiskFactor(m55) - (23 / 32) * 0.70) < 1e-9);
  // signed_offer=true removes the penalty but is only an
  // announcement; spend still verifies a live matching offer.
  assert.ok(Math.abs(servingRiskFactor({ ...m55, signed_offer: true }) - 23 / 32) < 1e-9);
  assert.ok(Math.abs(servingRiskFactor({ ...m55, offerOnly: true }) - (23 / 32) * 0.85) < 1e-9);
  const ranked = filterAndRankMiners([boarders, m55], {
    maxEscrow: 1.18, targetGn: 18320704, maxDuration: 3600,
    minDuration: 1200, closeMarginBlocks: 650,
  });
  assert.deepEqual(ranked.map((m) => m.miner), ['5M55', '5Boarders']);
});


test('history factor: ack-truncated settle ranks below full settle in same tier', () => {
  const now = 1_800_000_000_000;
  const outcomes = { miners: {
    // m35 shape: 25 turns settled, 28.6m Gn.
    '5Full': { coopSettles: 1, coopGn: 28_626_100, lastCoopGn: 28_626_100 },
    // boarders12 shape: ack 502 cut turn 8, 9.16m Gn settled.
    '5Cut': { coopSettles: 1, coopGn: 9_160_352, lastCoopGn: 9_160_352,
      ackTruncates: 1, lastAckTruncateAt: now - 3600_000 },
    '5Seeded': { coopSettles: 2 },
  }, operators: {} };
  assert.equal(minerHistoryFactor({ miner: '5Full' }, outcomes, now), 1);
  const cut = minerHistoryFactor({ miner: '5Cut' }, outcomes, now);
  assert.ok(cut > 0.4 && cut < 0.55, `cut factor ${cut}`);
  // Ack penalty expires after 24h; Gn yield factor remains.
  assert.ok(minerHistoryFactor({ miner: '5Cut' }, outcomes, now + 25 * 3600_000) > cut);
  assert.equal(minerHistoryFactor({ miner: '5Seeded' }, outcomes, now), 0.65);
  assert.equal(minerHistoryFactor({ miner: '5Unknown' }, outcomes, now), 1);
  // Same row economics, same ft4: full settler ranks first.
  const base = { model: 'qwen/qwen3-14b', cap_gflops: 647097,
    maxDurationSeconds: 3600, in_progress: 10, capacity_free_slots: 6,
    minEscrowFlop: 1.0, offerOnly: false, signed_offer: true,
    calibrationActive: true, waiting: 0, ready: true };
  const ranked = filterAndRankMiners([
    miner({ ...base, miner: '5Cut', endpoint: 'https://cut.example.com' }),
    miner({ ...base, miner: '5Full', endpoint: 'https://full.example.com' }),
  ], { maxEscrow: 1.18, targetGn: 18320704, maxDuration: 3600,
    minDuration: 1200, closeMarginBlocks: 650, outcomes });
  assert.deepEqual(ranked.map((m) => m.miner), ['5Full', '5Cut']);
});


test('strategy placeholders: direct spend has no bundled setup', () => {
  const opts = parseSpendArgs([]);
  for (const key of [
    'escrow', 'turns', 'minTurns', 'maxTokens', 'maxFee', 'maxDuration',
    'maxParallel', 'promptTokens', 'promptMode', 'safeBlocks',
    'closeMarginBlocks', 'minDuration', 'openEraPeriod', 'openTipFlop',
    'minVoucherEstimate', 'fallbackMinVoucherEstimate', 'minPlannedEscrow',
  ]) assert.equal(opts[key], null, key);
  assert.equal(opts.repeatPrompt, false);
  assert.equal(parseSpendArgs(['--prompt-mode', 'natural']).promptMode, 'natural');
  assert.equal(parseSpendArgs(['--prompt-mode', 'bogus']).promptMode, null);
  assert.equal(parseSpendArgs(['--escrow', '0.15']).escrow, 0.15);
  assert.equal(parseSpendArgs(['--escrow', '0.01']).escrow, 0.05);
  assert.equal(parseSpendArgs(['--min-voucher-est', '0.07']).minVoucherEstimate, 0.07);
  assert.equal(parseSpendArgs(['--min-planned-escrow', '1']).minPlannedEscrow, 1);
});


test('strategy placeholders and prompt mode fail closed', () => {
  const repeat = parseSpendArgs(['--prompt-tokens', '31000',
    '--prompt-mode', 'repeat']);
  assert.equal(repeat.repeatPrompt, true);
  const invalid = parseSpendArgs([
    '--escrow', '<FLOP>', '--turns', '<N>', '--min-turns', '<N>',
    '--max-tokens', '<N>', '--max-fee', '<N>', '--max-duration', '<SECONDS>',
    '--min-duration', '<SECONDS>', '--safe-blocks', '<N>',
    '--close-margin-blocks', '<N>', '--open-era-period', '<N>',
    '--open-tip-flop', '<FLOP>', '--min-voucher-est', '<N>',
    '--fallback-min-voucher-est', '<N>', '--min-planned-escrow', '<FLOP>',
    '--max-parallel', '<N>', '--prompt-tokens', '<N>',
    '--prompt-mode', 'repeat',
  ]);
  assert.equal(invalid.escrow, null);
  assert.equal(invalid.turns, null);
  assert.equal(invalid.promptTokens, null);
  assert.ok(missingSpendOptions(invalid).includes('--escrow'));
  assert.ok(missingSpendOptions(invalid).includes('--prompt-tokens'));
});

test('operator ack-fail penalty: cooldown, demotion, history factor', () => {
  const now = 1_800_000_000_000;
  const row = (over) => miner({ calibrationActive: true, ...over });
  // ambitiouslabs pattern 2026-12-24: operator coop-settled long
  // ago, then two miners PendingAck to deadline within ~1.5h.
  const cooled = {
    miners: {},
    operators: { 'amb-like': { coopSettles: 3, sessionFails: 2,
      lastCoopAt: now - 20 * 3600_000, lastFailAt: now - 1800_000 } },
  };
  assert.equal(minerFinishTier(
    row({ miner: '5AmbNew', operator: 'amb-like' }), cooled, now), 0);
  assert.equal(minerHistoryFactor(
    row({ miner: '5AmbNew', operator: 'amb-like' }), cooled, now), 0.25);
  // Cooldown expires after 6h without a new fail.
  assert.equal(minerFinishTier(
    row({ miner: '5AmbNew', operator: 'amb-like' }),
    cooled, now + 7 * 3600_000), 3);
  // A miner that itself coop-settled after the operator last
  // fail keeps tier 4: proof beats operator taint.
  const redeemed = {
    miners: { '5AmbGood': { coopSettles: 1, lastCoopGn: 18_320_704,
      lastCoopAt: now - 600_000 } },
    operators: cooled.operators,
  };
  assert.equal(minerFinishTier(
    row({ miner: '5AmbGood', operator: 'amb-like' }), redeemed, now), 4);
  // One recent operator fail demotes operator-proven 3 -> 2 and
  // halves history factor; coop after the fail clears both.
  const oneFail = {
    miners: {},
    operators: { 'op-one': { coopSettles: 2, sessionFails: 1,
      lastCoopAt: now - 20 * 3600_000, lastFailAt: now - 1800_000 } },
  };
  assert.equal(minerFinishTier(
    row({ miner: '5OneNew', operator: 'op-one' }), oneFail, now), 2);
  assert.equal(minerHistoryFactor(
    row({ miner: '5OneNew', operator: 'op-one' }), oneFail, now), 0.5);
  oneFail.operators['op-one'].lastCoopAt = now - 600_000;
  assert.equal(minerFinishTier(
    row({ miner: '5OneNew', operator: 'op-one' }), oneFail, now), 3);
  assert.equal(minerHistoryFactor(
    row({ miner: '5OneNew', operator: 'op-one' }), oneFail, now), 1);
  // Cooldown miners never enter the ranked pool.
  const ranked = filterAndRankMiners([
    row({ miner: '5AmbNew', operator: 'amb-like',
      endpoint: 'https://amb.example.com' }),
    row({ miner: '5UnknownOk', endpoint: 'https://ok.example.com' }),
  ], { maxEscrow: 0.8, requireCalibration: true, outcomes: cooled });
  assert.deepEqual(ranked.map((m) => m.miner), ['5UnknownOk']);
});


test('high escrow short duration requires 16 turns and 0.30 voucher under 1800 margin', () => {
  const outcomes = { miners: {
    '5ShortGood': { allowanceRatios: [{ ratio: 16 }] },
  }, operators: {} };
  const rows = [
    // 2400 window, cap 40434, usable 600 after 1800 margin:
    // 21 turns / 0.481 voucher passes the short-window floor.
    miner({ miner: '5ShortGood', cap_gflops: 646950,
      maxDurationSeconds: 2400, minEscrowFlop: 1.0,
      endpoint: 'https://short-good.example.com' }),
    // Same short window, ratio-32 cap 9375: at margin 900 fits
    // 12 turns / 0.275 voucher and PLANNED escrow is minEscrow
    // 1.0 (< 1.18), so the high-escrow short rule does not bind:
    // it locks 1.0, not the 1.18 ceiling.
    miner({ miner: '5ShortWeak', cap_gflops: 300000,
      maxDurationSeconds: 2400, minEscrowFlop: 1.0,
      endpoint: 'https://short-weak.example.com' }),
    // minEscrow 1.18 forces planned 1.18 on the short window:
    // 1800-margin plan is 4 turns / 0.0916, rejected by the
    // >=16 turns / >=0.30 voucher rule.
    miner({ miner: '5ShortDear', cap_gflops: 300000,
      maxDurationSeconds: 2400, minEscrowFlop: 1.18,
      endpoint: 'https://short-dear.example.com' }),
    // 3600 window: short-window 16-turn rule does not apply;
    // 14 turns / 0.32 voucher passes the normal floor.
    miner({ miner: '5LongWeak', cap_gflops: 300000,
      maxDurationSeconds: 3600, minEscrowFlop: 1.0,
      endpoint: 'https://long-weak.example.com' }),
  ];
  const ranked = filterAndRankMiners(rows, {
    maxEscrow: 1.18, targetGn: 1, maxDuration: 3600,
    minDuration: 1800, closeMarginBlocks: 900, outcomes,
  }).map((m) => m.miner);
  assert.ok(ranked.includes('5ShortGood'), ranked.join(','));
  // ShortWeak locks minEscrow 1.0 for ~0.275 voucher: the
  // disproportionate EV gate rejects it for an unknown miner
  // at every positive floor (2026-12-25 escrow1.0/voucher0.183
  // lesson); the 0.09 fallback admits small job-sized escrow,
  // never a lopsided lock.
  assert.ok(!ranked.includes('5ShortWeak'), ranked.join(','));
  assert.ok(!filterAndRankMiners(rows, {
    maxEscrow: 1.18, targetGn: 1, maxDuration: 3600,
    minDuration: 1800, closeMarginBlocks: 900, outcomes,
    minVoucherEstimate: 0.09,
  }).map((m) => m.miner).includes('5ShortWeak'));
  assert.ok(!ranked.includes('5ShortDear'), ranked.join(','));
  assert.ok(ranked.includes('5LongWeak'), ranked.join(','));
});

test('close-expiry and slow-ack outcomes penalize tier/history until coop after event', () => {
  const now = 1_800_000_000_000;
  const row = miner({ miner: '5Risky', operator: 'risk-op' });
  const expired = { miners: { '5Risky': {
    coopSettles: 1, lastCoopGn: 18_320_704,
    lastCoopAt: now - 2 * 3600_000,
    closeExpiries: 1, lastCloseExpiryAt: now - 3600_000,
    closeExpiryChannelIds: ['0x' + 'a'.repeat(64)],
  } }, operators: {} };
  // Ambiguous expiry is not close-fail -1, but proven ft4 caps to 2
  // and history efficiency halves for 24h.
  assert.equal(minerFinishTier(row, expired, now), 2);
  assert.equal(minerOutcomeRiskFactor(row, expired, now), 0.35);
  assert.equal(minerHistoryFactor(row, expired, now), 0.35);
  assert.equal(minerFinishTier(row, expired, now + 25 * 3600_000), 4);
  // Coop settle after the expiry redeems it immediately.
  expired.miners['5Risky'].lastCoopAt = now - 1800_000;
  assert.equal(minerFinishTier(row, expired, now), 4);
  assert.equal(minerHistoryFactor(row, expired, now), 1);

  const slowAck = (blocks) => ({ miners: { '5Risky': {
    coopSettles: 1, lastCoopGn: 18_320_704,
    lastCoopAt: now - 2 * 3600_000,
    ackLatencies: [{ channelId: '0x' + 'b'.repeat(64), blocks, at: now - 3600_000 }],
    lastAckLatencyBlocks: blocks, lastAckLatencyAt: now - 3600_000,
  } }, operators: {} });
  assert.equal(minerFinishTier(row, slowAck(150), now), 4);
  assert.equal(minerHistoryFactor(row, slowAck(150), now), 0.75);
  assert.equal(minerFinishTier(row, slowAck(350), now), 3);
  assert.equal(minerHistoryFactor(row, slowAck(350), now), 0.5);
  const redeemedAck = slowAck(350);
  redeemedAck.miners['5Risky'].lastCoopAt = now - 1800_000;
  assert.equal(minerFinishTier(row, redeemedAck, now), 4);
  assert.equal(minerHistoryFactor(row, redeemedAck, now), 1);

  // Operator close-expiry taints an unproven miner of that operator.
  const opExpired = { miners: {}, operators: { 'risk-op': {
    coopSettles: 3, lastCoopAt: now - 2 * 3600_000,
    closeExpiries: 1, lastCloseExpiryAt: now - 3600_000,
  } } };
  assert.equal(minerFinishTier(row, opExpired, now), 2);
  assert.equal(minerHistoryFactor(row, opExpired, now), 0.35);
});

test('job-sized escrow: tier is ceiling, small 4b job locks 0.15', () => {
  // Mandatory examples (contest, 2026-12-25): voucher 0.1092 (12x4b),
  // minEscrow 0.10, cap 0.8 or 0.96 -> 0.15; minEscrow binds at 0.5.
  assert.equal(jobSizedEscrow({ voucherPotential: 0.1092, minEscrow: 0.10, effectiveCap: 0.8 }), 0.15);
  assert.equal(jobSizedEscrow({ voucherPotential: 0.1092, minEscrow: 0.10, effectiveCap: 0.96 }), 0.15);
  assert.equal(jobSizedEscrow({ voucherPotential: 0.1365, minEscrow: 0.5, effectiveCap: 0.8 }), 0.5);
  assert.equal(jobSizedEscrow({ voucherPotential: 0.9, minEscrow: 0.1, effectiveCap: 0.8 }), 0.8);
  assert.equal(jobSizedEscrow({ voucherPotential: 0.1, minEscrow: 0.9, effectiveCap: 0.8 }), null);
  // End to end: ambitiouslabs-like 4b, maxTurns 12, duration 2400,
  // under a 1.18 ceiling plans 12 turns / 0.1092 / escrow 0.15.
  // Below first-pass 0.20, but the simple two-pass fallback
  // (0.09, same scan) serves it alone: idle mints 0; the contest
  // settled this band 3/3. A 0.20 job present outranks it
  // (asserted below with floorJob).
  const amb = miner({
    miner: '5AmbSmall', model: 'qwen/qwen3-4b', minEscrowFlop: 0.10,
    maxDurationSeconds: 2400, cap_gflops: 240000, maxTurns: 12,
    endpoint: 'https://amb-small.example.com', calibrationActive: true,
  });
  const plan = servingJobPlan(amb, { escrowCap: 1.18, durationSeconds: 2400 });
  assert.equal(plan.turns, 12);
  assert.ok(Math.abs(plan.voucherEstimate - 0.10920432) < 1e-9);
  assert.equal(plan.plannedEscrow, 0.15);
  assert.equal(plan.closeMarginBlocks, 1200);
  const ranked = filterAndRankMiners([amb], {
    maxEscrow: 1.18, targetGn: 18_320_704, maxDuration: 3600,
    requireCalibration: true,
  });
  assert.deepEqual(ranked.map((m) => m.miner), ['5AmbSmall']);
  assert.equal(ranked[0].plannedEscrow, 0.15);
  assert.equal(ranked[0].gateVoucherFloor, 0.09);
  // Floor job: 22x4b = 0.2002 voucher, planned escrow
  // ceil(0.20/0.75*100)/100 = 0.27, accepted by default. No
  // model requirement: 3600 window at margin 1200, 4b, ft1.
  assert.equal(jobSizedEscrow({ voucherPotential: 0.20, minEscrow: 0.10, effectiveCap: 0.8 }), 0.27);
  const floorJob = miner({
    miner: '5Floor4b', model: 'qwen/qwen3-4b', minEscrowFlop: 0.10,
    maxDurationSeconds: 3600, cap_gflops: 240000, maxTurns: 22,
    endpoint: 'https://floor.example.com', calibrationActive: true,
    in_progress: 0, capacity_free_slots: 10, offerOnly: false,
  });
  const floorPlan = servingJobPlan(floorJob, { escrowCap: 1.18, durationSeconds: 3600 });
  assert.equal(floorPlan.turns, 22);
  assert.ok(floorPlan.voucherEstimate >= 0.20);
  assert.equal(floorPlan.plannedEscrow, 0.27);
  assert.deepEqual(filterAndRankMiners([floorJob], {
    maxEscrow: 1.18, targetGn: 18_320_704, maxDuration: 3600,
    requireCalibration: true,
  }).map((m) => m.miner), ['5Floor4b']);
  // 0.20 candidate present: fallback job never enters pool.
  const both = filterAndRankMiners([amb, floorJob], {
    maxEscrow: 1.18, targetGn: 18_320_704, maxDuration: 3600,
    requireCalibration: true,
  });
  assert.deepEqual(both.map((m) => m.miner), ['5Floor4b']);
  assert.equal(both[0].gateVoucherFloor, 0.20);
});

test('two-pass fallback: 0.10 passes alone, <0.09 and dead calibration reject', () => {
  const opts = { maxEscrow: 1.18, targetGn: 18_320_704,
    maxDuration: 3600, requireCalibration: true };
  // 11x4b voucher ~0.1001: fallback band, passes alone.
  const small = miner({
    miner: '5Fallback10', model: 'qwen/qwen3-4b', minEscrowFlop: 0.10,
    maxDurationSeconds: 2400, cap_gflops: 240000, maxTurns: 11,
    endpoint: 'https://fallback10.example.com',
    calibrationActive: true,
  });
  const plan = servingJobPlan(small, { escrowCap: 1.18, durationSeconds: 2400 });
  assert.ok(plan.voucherEstimate >= 0.10 && plan.voucherEstimate < 0.20,
    plan.voucherEstimate);
  assert.deepEqual(filterAndRankMiners([small], opts)
    .map((m) => m.miner), ['5Fallback10']);
  // 8x4b voucher 0.0728 < 0.09: rejects, idle beats fee burn.
  const tiny = miner({
    miner: '5TinyB', model: 'qwen/qwen3-4b', minEscrowFlop: 0.0,
    maxDurationSeconds: 1800, cap_gflops: 90000, maxTurns: 8,
    endpoint: 'https://tinyb.example.com', calibrationActive: true,
  });
  assert.deepEqual(filterAndRankMiners([tiny], opts), []);
  // Calibration inactive: core gate never loosens for fallback.
  const dead = { ...small, miner: '5DeadB', calibrationActive: false };
  assert.deepEqual(filterAndRankMiners([dead], opts), []);
});

test('ranking: small fast job beats big 1.18 long-allowance job', () => {
  // Small: 12x4b voucher 0.1092, planned escrow 0.15, allowance
  // 729 blocks (capEst 7500), force-open fee+tip 0.916137,
  // capital 1.066137, raw eff 0.1092/1.0661/0.3038h = 0.337.
  // Big: planned escrow 1.18 (minEscrow) replans at 1800 close
  // margin, so 9x14b voucher 0.2061, allowance 1718 blocks
  // (capEst 6000), capital 2.096137, raw eff
  // 0.2061/2.0961/0.7158h = 0.137. Big is miner-proven
  // ft4, small unknown ft1: bounded factor (1.0 vs 0.75) must
  // not overturn a >2x raw efficiency gap. Ranking isolated
  // with explicit 0.09 floor; the big job's planned 1.18 for
  // 0.206 voucher is disproportionate without strong adaptive
  // proof, so the EV gate now excludes it at any positive
  // floor and only the small job pools.
  const small = miner({
    miner: '5SmallFast', model: 'qwen/qwen3-4b', minEscrowFlop: 0.10,
    maxDurationSeconds: 2400, cap_gflops: 240000, maxTurns: 12,
    endpoint: 'https://small.example.com', calibrationActive: true,
    in_progress: 0, capacity_free_slots: 10, offerOnly: false,
    operator: 'small-op',
  });
  const big = miner({
    miner: '5BigSlow', model: 'qwen/qwen3-14b', minEscrowFlop: 1.18,
    maxDurationSeconds: 3600, cap_gflops: 192000, maxTurns: 40,
    endpoint: 'https://bigslow.example.com', calibrationActive: true,
    in_progress: 0, capacity_free_slots: 10, offerOnly: false,
    operator: 'big-op',
  });
  const outcomes = { miners: {
    '5BigSlow': { coopSettles: 1, lastCoopGn: 18_320_704 },
  }, operators: {} };
  const smallPlan = servingJobPlan(small, {
    escrowCap: 1.18, durationSeconds: 2400, outcomes, ratioMode: 'expected',
  });
  const bigPlan = servingJobPlan(big, {
    escrowCap: 1.18, durationSeconds: 3600, outcomes, ratioMode: 'expected',
  });
  assert.equal(smallPlan.plannedEscrow, 0.15);
  assert.equal(bigPlan.plannedEscrow, 1.18);
  assert.ok(Math.abs(smallPlan.capitalEstimate - 1.06613744657) < 1e-9);
  assert.ok(Math.abs(bigPlan.capitalEstimate - 2.09613744657) < 1e-9);
  assert.ok(smallPlan.rawEfficiencyScore > 2 * bigPlan.rawEfficiencyScore,
    `${smallPlan.rawEfficiencyScore} vs ${bigPlan.rawEfficiencyScore}`);
  assert.ok(smallPlan.rankingScore > bigPlan.rankingScore);
  const ranked = filterAndRankMiners([big, small], {
    maxEscrow: 1.18, targetGn: 18_320_704, maxDuration: 3600,
    requireCalibration: true, outcomes, minVoucherEstimate: 0.09,
  });
  assert.deepEqual(ranked.map((m) => m.miner), ['5SmallFast']);
  // Directory hint is tiebreak only: a huge credited/buyers hint
  // on the big job does not overturn the efficiency gap.
  const hinted = { ...big, vouchers: { credited: 9999, buyers: 99999 } };
  assert.deepEqual(filterAndRankMiners([hinted, small], {
    maxEscrow: 1.18, targetGn: 18_320_704, maxDuration: 3600,
    requireCalibration: true, outcomes, minVoucherEstimate: 0.09,
  }).map((m) => m.miner), ['5SmallFast']);
});

test('adaptive probability: conservative prior, decay, rehabilitation', () => {
  const now = 1_800_000_000_000;
  const row = miner({ miner: '5Adapt', operator: 'adapt-op' });
  const unknown = adaptiveOutcomeProbability(row, {}, now);
  // Unknown is not a free pass: pServe 0.4 x pClose 0.5 = 0.20.
  assert.ok(Math.abs(unknown.pServe - 0.4) < 1e-9);
  assert.ok(Math.abs(unknown.pClose - 0.5) < 1e-9);
  assert.ok(Math.abs(unknown.pSuccess - 0.20) < 1e-9);
  const ev = (kind, ageH, i = 0) => ({ kind, at: now - ageH * 3600_000,
    channelId: `0x${kind}${i}` });
  const settled = adaptiveOutcomeProbability(row, { miners: {
    '5Adapt': { events: [ev('coop-settle', 1)] } }, operators: {} }, now);
  assert.ok(settled.pSuccess > unknown.pSuccess, settled.pSuccess);
  const failed = adaptiveOutcomeProbability(row, { miners: {
    '5Adapt': { events: [ev('session-fail', 0.5)] } }, operators: {} }, now);
  assert.ok(failed.pSuccess < unknown.pSuccess, failed.pSuccess);
  assert.ok(failed.pServe < 0.32, failed.pServe); // prior 0.40
  // Same fail 48h ago decays back toward the prior (6h half-life).
  const oldFail = adaptiveOutcomeProbability(row, { miners: {
    '5Adapt': { events: [ev('session-fail', 48)] } }, operators: {} }, now);
  assert.ok(oldFail.pSuccess > failed.pSuccess);
  assert.ok(Math.abs(oldFail.pSuccess - unknown.pSuccess) < 0.02);
  // Later proven settles rehabilitate a recent failure.
  const rehab = adaptiveOutcomeProbability(row, { miners: {
    '5Adapt': { events: [ev('session-fail', 3),
      ev('coop-settle', 2, 1), ev('coop-settle', 1, 2)] } },
    operators: {} }, now);
  assert.ok(rehab.pSuccess > unknown.pSuccess, rehab.pSuccess);
  // Operator-only evidence counts at half weight vs own-miner.
  const own = adaptiveOutcomeProbability(row, { miners: {
    '5Adapt': { events: [ev('coop-settle', 1), ev('coop-settle', 1, 1)] } },
    operators: {} }, now);
  const viaOp = adaptiveOutcomeProbability(row, { miners: {},
    operators: { 'adapt-op': { events: [ev('coop-settle', 1),
      ev('coop-settle', 1, 1)] } } }, now);
  assert.ok(own.pSuccess > viaOp.pSuccess > unknown.pSuccess);
  // Recent operator session-fails penalize a fresh miner strongly.
  const opFail = adaptiveOutcomeProbability(row, { miners: {},
    operators: { 'adapt-op': { events: [ev('session-fail', 0.5),
      ev('session-fail', 0.5, 1)] } } }, now);
  assert.ok(opFail.pSuccess < unknown.pSuccess, opFail.pSuccess);
  // Legacy counter-only entries still read (back-compat), and a
  // fail after the last coop discounts the stale coop evidence.
  const legacy = adaptiveOutcomeProbability(row, { miners: {
    '5Adapt': { coopSettles: 2, lastCoopAt: now - 3600_000 } },
    operators: {} }, now);
  assert.ok(legacy.pSuccess > unknown.pSuccess);
  const legacyStale = adaptiveOutcomeProbability(row, { miners: {
    '5Adapt': { coopSettles: 2, sessionFails: 1,
      lastCoopAt: now - 20 * 3600_000, lastFailAt: now - 3600_000 } },
    operators: {} }, now);
  assert.ok(legacyStale.pSuccess < legacy.pSuccess);
  // Directory credited/buyers is only weak evidence.
  const hinted = adaptiveOutcomeProbability(
    { ...row, vouchers: { credited: 500, buyers: 400 } }, {}, now);
  assert.ok(hinted.pSuccess > unknown.pSuccess);
  assert.ok(hinted.pSuccess < settled.pSuccess);
  // Session success alone lifts pServe, not pClose.
  const sess = adaptiveOutcomeProbability(row, { miners: {
    '5Adapt': { events: [{ ...ev('session-success', 1), count: 0.5 }] } },
    operators: {} }, now);
  assert.ok(sess.pServe > unknown.pServe);
  assert.ok(Math.abs(sess.pClose - unknown.pClose) < 1e-9);
});

test('adaptive EV: proven miner outranks unknown on identical job', () => {
  const now = Date.now();
  const base = { model: 'qwen/qwen3-14b', cap_gflops: 300000,
    maxDurationSeconds: 3600, minEscrowFlop: 0.5, offerOnly: false,
    calibrationActive: true, waiting: 0, ready: true,
    in_progress: 2, capacity_free_slots: 8 };
  const outcomes = { miners: { '5ProvenEv': { events: Array.from(
    { length: 3 }, (_, i) => ({ kind: 'coop-settle',
      at: now - 3600_000, channelId: `0xp${i}` })) } }, operators: {} };
  const ranked = filterAndRankMiners([
    miner({ ...base, miner: '5UnknownEv', operator: 'u-op',
      endpoint: 'https://u-ev.example.com' }),
    miner({ ...base, miner: '5ProvenEv', operator: 'p-op',
      endpoint: 'https://p-ev.example.com' }),
  ], { maxEscrow: 1.18, targetGn: 1, maxDuration: 3600,
    minDuration: 1800, closeMarginBlocks: 900, outcomes });
  assert.deepEqual(ranked.map((m) => m.miner), ['5ProvenEv', '5UnknownEv']);
  assert.ok(ranked[0].pSuccess > ranked[1].pSuccess);
  assert.ok(ranked[0].expectedVoucher > ranked[1].expectedVoucher);
  assert.ok(Math.abs(ranked[1].pSuccess - 0.20) < 1e-9);
});

test('voucher-max ranking: proven big proportionate beats unknown small, sustainability bounded', () => {
  // Voucher/airdrop is primary; claim20-30 is fuel. Kikurage-like
  // unknown 4b: escrow0.32 voucher0.2366 P0.20 expected0.0473.
  // Proven 14b: escrow0.89 voucher0.6641 P~0.507 expected0.3368.
  const now = Date.now();
  const small = miner({ miner: '5SmallUnknown', operator: 'small-op',
    model: 'qwen/qwen3-4b', cap_gflops: 144128, minEscrowFlop: 0.10,
    endpoint: 'https://small-unknown.example.com',
    calibrationActive: true, in_progress: 11, capacity_free_slots: 21,
    offerOnly: false, signed_offer: true });
  const big = miner({ miner: '5BigProven', operator: 'big-op',
    model: 'qwen/qwen3-14b', cap_gflops: 600000, minEscrowFlop: 0.5,
    endpoint: 'https://big-proven.example.com',
    calibrationActive: true, in_progress: 2, capacity_free_slots: 8,
    offerOnly: false });
  const outcomes = { miners: { '5BigProven': { events: Array.from(
    { length: 3 }, (_, i) => ({ kind: 'coop-settle',
      at: now - 3600_000, channelId: `0xb${i}` })) } }, operators: {} };
  const opts = { maxEscrow: 1.18, targetGn: 1, maxDuration: 3600,
    minDuration: 1800, closeMarginBlocks: 900,
    requireCalibration: true, outcomes };
  const ranked = filterAndRankMiners([small, big], opts);
  assert.deepEqual(ranked.map((m) => m.miner),
    ['5BigProven', '5SmallUnknown']);
  assert.ok(ranked[0].expectedVoucherPerHour >
    5 * ranked[1].expectedVoucherPerHour);
  assert.ok(ranked[0].sustainabilityFactor >
    ranked[1].sustainabilityFactor);
  assert.ok(ranked[1].cycleNetEstimate < -0.9);
  // Small fallback still passes alone at the default floor.
  assert.deepEqual(filterAndRankMiners([small], opts)
    .map((m) => m.miner), ['5SmallUnknown']);
  // Sustainability is bounded secondary: escrow alone max +20%,
  // escrow 0 gives 0.825; parity spot values mirrored in Python.
  assert.ok(Math.abs(cycleSustainabilityFactor(0.32, 0.91613744657) -
    0.8620303046450271) < 1e-12);
  assert.ok(Math.abs(cycleSustainabilityFactor(1.0, 0.91613744657) -
    1.0293518937005) < 1e-12);
  assert.equal(cycleSustainabilityFactor(9, 0.91613744657), 1.20);
  assert.ok(Math.abs(cycleSustainabilityFactor(0, 0.91613744657) - 0.825) < 1e-12);
});

test('adaptive EV gate: disproportionate minEscrow needs proof', () => {
  // minEscrow 1.0, allowance-limited ~12 turns / 0.275 voucher:
  // capital ~2.23 signed-fee for 0.275 realistic voucher.
  const row = miner({ miner: '5DearWeak', cap_gflops: 300000,
    maxDurationSeconds: 2400, minEscrowFlop: 1.0,
    endpoint: 'https://dear-weak.example.com',
    calibrationActive: true });
  const plan = servingJobPlan(row, { escrowCap: 1.18,
    durationSeconds: 2400, closeMarginBlocks: 900,
    ratioMode: 'conservative' });
  assert.equal(plan.disproportionateMinEscrow, true);
  assert.equal(plan.evGateOk, false);
  assert.ok(plan.capitalEstimate > 2);
  const opts = { maxEscrow: 1.18, targetGn: 1, maxDuration: 3600,
    minDuration: 1800, closeMarginBlocks: 900,
    requireCalibration: true };
  assert.deepEqual(filterAndRankMiners([row], opts), []);
  // Fallback floor does not admit it either: disproportionate
  // downside binds at every positive floor.
  assert.deepEqual(filterAndRankMiners([row],
    { ...opts, minVoucherEstimate: 0.09 }), []);
  // Five recent proven coop-settles clear pSuccess/EV thresholds.
  const proven = { miners: { '5DearWeak': { events: Array.from(
    { length: 5 }, (_, i) => ({ kind: 'coop-settle',
      at: Date.now() - 3600_000, channelId: `0xd${i}` })) } },
    operators: {} };
  const provenPlan = servingJobPlan(row, { escrowCap: 1.18,
    durationSeconds: 2400, closeMarginBlocks: 900,
    ratioMode: 'conservative', outcomes: proven });
  assert.ok(provenPlan.pSuccess >= 0.50, provenPlan.pSuccess);
  assert.ok(provenPlan.expectedVoucherPerCapital >= 0.06,
    provenPlan.expectedVoucherPerCapital);
  assert.equal(provenPlan.evGateOk, true);
  assert.equal(filterAndRankMiners([row],
    { ...opts, outcomes: proven }).length, 1);
  // Ordinary floor job (minEscrow 0.45 / voucher ~0.206) is not
  // disproportionate despite the signed-offer fee.
  const floor = servingJobPlan(miner({ miner: '5FloorOk',
    cap_gflops: 240000, maxDurationSeconds: 2400,
    minEscrowFlop: 0.45 }), { escrowCap: 0.69,
    durationSeconds: 2400, closeMarginBlocks: 900,
    ratioMode: 'conservative' });
  assert.equal(floor.disproportionateMinEscrow, false);
  assert.equal(floor.evGateOk, true);
});


test('H7: null fallback floor fails closed, configured fallback still works', () => {
  // Junk miner: serving gate passes, but no canonical job plan
  // exists (unknown model). A null fallback used to admit it via
  // poolFor(null); every unconfigured fallback must reject it.
  const junk = miner({
    miner: '5JunkMinerNo', model: 'unknown-model', cap_gflops: 0,
    minEscrowFlop: 0.1, endpoint: 'https://junk.example.com',
  });
  const base = {
    maxEscrow: 1.18, minVoucherEstimate: 0.20,
    targetGn: 8_671_664, maxDuration: 3600, minDuration: 2400,
    closeMarginBlocks: 650, promptTokens: 31000, maxTurns: 40,
  };
  for (const fallbackMinVoucherEstimate of [null, undefined, NaN, 0, -0.09]) {
    assert.deepEqual(filterAndRankMiners([junk], {
      ...base, fallbackMinVoucherEstimate,
    }), [], `fallback=${fallbackMinVoucherEstimate}`);
  }
  // An unconfigured primary floor also fails closed.
  assert.deepEqual(filterAndRankMiners([junk], {
    ...base, minVoucherEstimate: null, fallbackMinVoucherEstimate: 0.09,
  }), []);
  // A real fallback-band job (11x4b, voucher ~0.10) is rejected
  // when the fallback is unconfigured, and admitted in pass 2
  // when it is configured at 0.09.
  const small = miner({
    miner: '5Fallback10H7', model: 'qwen/qwen3-4b', minEscrowFlop: 0.10,
    maxDurationSeconds: 2400, cap_gflops: 240000, maxTurns: 11,
    endpoint: 'https://fallback10h7.example.com', calibrationActive: true,
  });
  const opts = { maxEscrow: 1.18, targetGn: 18_320_704,
    maxDuration: 3600, requireCalibration: true };
  assert.deepEqual(filterAndRankMiners([small], {
    ...opts, minVoucherEstimate: 0.20, fallbackMinVoucherEstimate: null,
  }), []);
  assert.deepEqual(filterAndRankMiners([small], {
    ...opts, minVoucherEstimate: 0.20, fallbackMinVoucherEstimate: 0.09,
  }).map((m) => m.miner), ['5Fallback10H7']);
});

test('H8: natural prompt mode keeps targetGn and min-duration gate', () => {
  const natural = parseSpendArgs(['--prompt-mode', 'natural',
    '--prompt-tokens', '31000', '--turns', '40', '--min-turns', '8',
    '--min-duration', '2400']);
  assert.equal(natural.repeatPrompt, false);
  assert.ok(natural.targetGn > 0, natural.targetGn);
  assert.equal(natural.targetGn, recipeTargetGn({
    turns: 40, minTurns: 8, promptTokens: 31000, promptMode: 'natural',
  }));
  assert.equal(recipeTargetGn({
    turns: 8, promptTokens: 30000, promptMode: 'natural',
  }), recipeTargetGn({ turns: 8, promptTokens: 30000, repeatPrompt: true }));
  // A 1200s miner is rejected at min-duration 2400 even with no
  // Gn target, and with the natural target.
  for (const targetGn of [0, natural.targetGn]) {
    assert.equal(minerAllowanceGate(
      { cap_gflops: 500000, maxDurationSeconds: 1200 },
      { targetGn, maxDuration: 3600, minDuration: 2400, closeMarginBlocks: 650 },
    ).ok, false, `targetGn=${targetGn}`);
  }
  assert.equal(minerAllowanceGate(
    { cap_gflops: 500000, maxDurationSeconds: 2400 },
    { targetGn: 0, maxDuration: 3600, minDuration: 2400, closeMarginBlocks: 650 },
  ).ok, true);
  // End to end: the 1200s miner never enters the ranked pool
  // under the natural recipe; the same miner at 3600s does.
  const short = miner({
    miner: '5Short1200', maxDurationSeconds: 1200, cap_gflops: 500000,
    minEscrowFlop: 0.1, endpoint: 'https://short1200.example.com',
    calibrationActive: true,
  });
  const filterOpts = {
    maxEscrow: 1.18, minVoucherEstimate: 0.20,
    fallbackMinVoucherEstimate: 0.09, targetGn: natural.targetGn,
    maxDuration: 3600, minDuration: 2400, closeMarginBlocks: 650,
    promptTokens: 31000, maxTurns: 40, requireCalibration: true,
  };
  assert.deepEqual(filterAndRankMiners([short], filterOpts), []);
  assert.deepEqual(filterAndRankMiners(
    [{ ...short, miner: '5Long3600', maxDurationSeconds: 3600,
       endpoint: 'https://long3600.example.com' }], filterOpts,
  ).map((m) => m.miner), ['5Long3600']);
});


test('offer indexer parsing, dedupe, and signed-offer security filter', () => {
  assert.deepEqual(parseOfferIndexerUrls(undefined), [
    'https://mailbox.testnet.flop.network',
    'https://flopmesh.com',
    'https://hayesfloptribe.com',
  ]);
  assert.deepEqual(parseOfferIndexerUrls(
    'https://one.example/,http://plain.example,https://127.0.0.1,https://one.example,not-a-url'),
  ['https://one.example']);
  assert.deepEqual(parseOfferIndexerUrls(''), []);
  assert.deepEqual(getConfig({ FLOP_OFFER_INDEXER_URLS: 'https://idx.example' })
    .offerIndexerUrls, ['https://idx.example']);
  assert.deepEqual(parseSpendArgs([
    '--offer-indexer-urls', 'https://cli.example,https://cli.example',
  ]).offerIndexerUrls, ['https://cli.example']);

  const base = { miner: '5Miner', nonce: 7n, forward: false, precision: 2,
    minEscrow: 3n, maxDuration: 2400n, maxTurns: 24, expiry: 1100n };
  const signed = (offer) => ({ offer, minerSignature: new Uint8Array([1]) });
  const deduped = dedupeSignedOffers([
    signed(base), signed({ ...base }), signed({ ...base, nonce: 8n }),
    signed({ ...base, miner: '5Other' }), null, {},
  ]);
  assert.equal(deduped.length, 3);
  const merged = mergeSignedOffersBySource({
    direct: [signed({ ...base, nonce: 9n, expiry: 1200n })],
    mailbox: [signed({ ...base, nonce: 9n, expiry: 1300n }),
      signed({ ...base, nonce: 10n, expiry: 1400n })],
    indexer: [signed({ ...base, nonce: 11n, expiry: 1500n })],
  });
  assert.deepEqual(merged.map((x) => [x.offer.nonce, x.source]),
    [[9n, 'direct'], [11n, 'indexer'], [10n, 'mailbox']]);

  const match = (offer, extra = {}) => signedOfferMatches(offer, {
    sameMiner: true, sameModel: true, precision: 2,
    maxEscrowRaw: 5n, minDurationSeconds: 2400, minTurns: 8,
    headBlock: 1000n, expiryBufferBlocks: 32n, ...extra,
  });
  assert.equal(match(base), true);
  for (const bad of [
    { ...base, forward: true }, { ...base, precision: 3 },
    { ...base, minEscrow: 6n }, { ...base, maxDuration: 2399n },
    { ...base, maxTurns: 7 }, { ...base, expiry: 1032n },
  ]) assert.equal(match(bad), false);
  assert.equal(match(base, { sameMiner: false }), false);
  assert.equal(match(base, { sameModel: false }), false);
});

test('validateSessionInfoProof ready and model hash policy', () => {
  const hash = 'ab'.repeat(32);
  assert.equal(validateSessionInfoProof(
    { proof: { ready: true, model_identity: { model_hash: hash } } },
    `0x${hash.toUpperCase()}`).ok, true);
  assert.equal(validateSessionInfoProof(
    { ready: true, model_identity: { modelHash: hash } }, hash).ok, true);
  assert.equal(validateSessionInfoProof(
    { ready: false, model_identity: { model_hash: hash } }, hash).ok, false);
  assert.equal(validateSessionInfoProof(
    { ready: true, model_identity: { model_hash: 'cd'.repeat(32) } },
    hash).ok, false);
  assert.equal(validateSessionInfoProof(null, hash).ok, false);
  assert.equal(validateSessionInfoProof({}, hash).ok, false);
});

test('audit 926e792: proof skip, fail-soft mailbox offers', () => {
  // spend_multiturn.mjs runs main on import, so pin the candidate
  // catch contract at source level like the farm forwarding test.
  const spend = fs.readFileSync(
    new URL('../spend_multiturn.mjs', import.meta.url), 'utf8');
  // CRITICAL: a proof-rejected candidate returns null before the
  // channel-opened STOP, and refunds its offer probe.
  const proofGuard = spend.indexOf(
    "if (e?.code === 'SESSION_INFO_PROOF_REJECTED')");
  assert.ok(proofGuard > 0);
  assert.ok(proofGuard < spend.indexOf('STOP: Channel was already opened'));
  assert.ok(spend.includes(
    'offerProbesUsed = Math.max(0, offerProbesUsed - 1)'));
  // Explicit channelOpened=false (pre-open) never triggers STOP,
  // even when the reason contains "not ready".
  assert.ok(spend.includes(
    'e?.channelOpened || (e?.channelOpened !== false && ' +
    '/Channel dibuka|not ready|tidak kunjung/i.test(msg))'));
  // HIGH: mailbox offers are fail-soft inside the parallel fetch,
  // so one indexer error cannot cancel the other sources.
  assert.ok(spend.includes('rt.offers(identity).catch((e) => {'));
  assert.ok(spend.includes("debugLog('spend-mailbox-offers', e); return [];"));
});


test('long-haul turns: cap is 256 in plan and CLI parsing', () => {
  assert.equal(MAX_TURNS_LIMIT, 256);
  assert.deepEqual(
    adaptiveTurnPlan({ maxTurns: 256, minTurns: 128, offerMaxTurns: 200 }),
    { minTurns: 128, maxTurns: 256, effectiveMaxTurns: 200 });
  assert.equal(adaptiveTurnPlan({ maxTurns: 300, minTurns: 300 }).maxTurns, 256);
  const opts = parseSpendArgs(['--turns', '256', '--min-turns', '128']);
  assert.equal(opts.turns, 256);
  assert.equal(opts.minTurns, 128);
  assert.equal(parseSpendArgs(['--turns', '300']).turns, 256);
  assert.equal(
    parseSpendArgs(['--turns', '300', '--min-turns', '300']).minTurns, 256);
  // Existing recipes are unchanged.
  assert.equal(parseSpendArgs(['--turns', '24', '--min-turns', '8']).turns, 24);
});

test('serving max queue: default 12, bounded opt-in, synced filters', () => {
  assert.equal(DEFAULT_SERVING_MAX_QUEUE, 12);
  assert.equal(parseServingMaxQueueEnv({}), 12);
  assert.equal(parseServingMaxQueueEnv({ FLOP_SERVING_MAX_QUEUE: '' }), 12);
  assert.equal(parseServingMaxQueueEnv({ FLOP_SERVING_MAX_QUEUE: '1' }), 1);
  assert.equal(parseServingMaxQueueEnv({ FLOP_SERVING_MAX_QUEUE: '32' }), 32);
  assert.equal(parseServingMaxQueueEnv({ FLOP_SERVING_MAX_QUEUE: '128' }), 128);
  for (const bad of ['0', '129', '-1', '1.5', 'abc', '032']) {
    assert.throws(
      () => parseServingMaxQueueEnv({ FLOP_SERVING_MAX_QUEUE: bad }),
      /1\.\.128/, bad);
  }
  assert.equal(SERVING_GATE.maxQueue, parseServingMaxQueueEnv());
  assert.equal(SERVING_GATE.minFreeSlots, 3);
  assert.equal(SERVING_GATE.maxUtilisation, 0.75);
  // Queue 20: rejected at the default ceiling, admitted at 32 by
  // both the pre-sign gate and the enrichment filter.
  const busy = miner({ in_progress: 20, capacity_free_slots: 10 });
  assert.equal(minerServingGate(busy).ok, false);
  assert.equal(minerServingGate(busy, { maxQueue: 32 }).ok, true);
  assert.equal(minerCapCandidate(busy, { maxEscrow: 1 }), false);
  assert.equal(
    minerCapCandidate(busy, { maxEscrow: 1, maxQueue: 32 }), true);
  // The knob never loosens waiting/free/utilisation.
  for (const over of [
    { waiting: 1, in_progress: 20, capacity_free_slots: 10 },
    { in_progress: 20, capacity_free_slots: 2 },
    { in_progress: 20, capacity_free_slots: 3 },
  ]) {
    const row = miner(over);
    assert.equal(minerServingGate(row, { maxQueue: 128 }).ok, false);
    assert.equal(
      minerCapCandidate(row, { maxEscrow: 1, maxQueue: 128 }), false);
  }
  // Invalid ceilings fail closed in both filters.
  for (const maxQueue of [0, 129, 1.5, NaN]) {
    assert.equal(minerServingGate(miner({}), { maxQueue }).ok, false);
    assert.equal(
      minerCapCandidate(miner({}), { maxEscrow: 1, maxQueue }), false);
  }
});

test('max-parallel and slot CLI flags have no upper cap while keeping floor clamps', () => {
  for (const n of [1, 8, 10, 16, 100]) {
    assert.equal(parseSpendArgs(['--max-parallel', String(n)]).maxParallel, n);
  }
  assert.equal(parseSpendArgs(['--max-parallel', '12.9']).maxParallel, 12);
  assert.equal(parseSpendArgs(['--max-parallel', '0']).maxParallel, 1);
  assert.equal(parseSpendArgs(['--max-parallel', '-5']).maxParallel, 1);
  assert.equal(parseSpendArgs(['--max-parallel', 'abc']).maxParallel, null);

  for (const s of [0, 9, 63, 70, 200]) {
    assert.equal(parseSpendArgs(['--slot', String(s)]).slot, s);
  }
  assert.equal(parseSpendArgs(['--slot', '15.8']).slot, 15);
  assert.equal(parseSpendArgs(['--slot', '-1']).slot, 0);
  assert.equal(parseSpendArgs(['--slot', 'abc']).slot, null);
});

test('open-tip-max-flop CLI flag is optional and clamped to 0..5', () => {
  assert.equal(parseSpendArgs([]).openTipMaxFlop, null);
  assert.equal(parseSpendArgs(['--open-tip-max-flop', '0']).openTipMaxFlop, 0);
  assert.equal(parseSpendArgs(['--open-tip-max-flop', '1.20']).openTipMaxFlop, 1.2);
  assert.equal(parseSpendArgs(['--open-tip-max-flop', '5']).openTipMaxFlop, 5);
  assert.equal(parseSpendArgs(['--open-tip-max-flop', '9.5']).openTipMaxFlop, 5);
  assert.equal(parseSpendArgs(['--open-tip-max-flop', '-2']).openTipMaxFlop, 0);
  assert.equal(parseSpendArgs(['--open-tip-max-flop', 'bad']).openTipMaxFlop, null);
  // Must NOT be required by missingSpendOptions
  const missing = missingSpendOptions(parseSpendArgs([]));
  assert.equal(missing.includes('--open-tip-max-flop'), false);
});

test('min-planned-escrow and escrow-target CLI flags allow up to 50 FLOP', () => {
  assert.equal(parseSpendArgs(['--min-planned-escrow', '20']).minPlannedEscrow, 20);
  assert.equal(parseSpendArgs(['--min-planned-escrow', '50']).minPlannedEscrow, 50);
  assert.equal(parseSpendArgs(['--min-planned-escrow', '80']).minPlannedEscrow, 50);
  assert.equal(parseSpendArgs(['--escrow-target', '20']).escrowTarget, 20);
  assert.equal(parseSpendArgs(['--escrow-target', '50']).escrowTarget, 50);
  assert.equal(parseSpendArgs(['--escrow-target', '80']).escrowTarget, 50);
});

test('miner-caps stage trace keeps RPC hosts but drops paths and keys', () => {
  const lines = [];
  stageLogger((line) => lines.push(line))(
    '[rpc] wss://user:pw@rpc.example/v1/SECRET?k=SECRET unavailable; next');
  assert.match(lines[0], /^\[stage \+\d+ms\] \[rpc\] wss:\/\/rpc\.example unavailable; next\n$/);
});
