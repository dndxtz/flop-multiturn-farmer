import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { journalDecision, isTerminalJournal } from '../lib/journal.mjs';

const spend = fs.readFileSync(new URL('../spend_multiturn.mjs', import.meta.url), 'utf8');
const minerCaps = fs.readFileSync(new URL('../lib/miner_caps.mjs', import.meta.url), 'utf8');

test('audit: candidate order keeps finishTier ranking, no durTier re-sort', () => {
  assert.doesNotMatch(spend, /durTier/);
  assert.match(spend, /candidateOrder\(miners,/);
});

test('audit: EXIT_UNKNOWN exitCode is not overwritten with 0', () => {
  assert.match(spend, /main\(\)\.then\(\(\) => process\.exit\(process\.exitCode \|\| 0\)\)/);
});

test('audit: ban/outcomes ledgers are written atomically', () => {
  assert.match(spend, /atomicWriteJson\(BAN_CACHE_PATH, j\)/);
  assert.match(spend, /atomicWriteJson\(OUTCOMES_PATH, outcomes\)/);
  assert.doesNotMatch(spend, /writeFileSync\(BAN_CACHE_PATH/);
  assert.doesNotMatch(spend, /writeFileSync\(OUTCOMES_PATH/);
});

test('audit: miner_caps CLI guard survives spaces/Windows paths', () => {
  assert.match(minerCaps, /pathToFileURL\(path\.resolve\(process\.argv\[1\]\)\)\.href/);
  assert.doesNotMatch(minerCaps, /`file:\/\/\$\{process\.argv\[1\]\}`/);
});

test('audit: close-unverified + channel closed is terminal, not unknown loop', () => {
  const journal = { state: 'close-unverified', txHash: '0x' + 'ab'.repeat(32), channelId: '0x' + 'cd'.repeat(32) };
  const d = journalDecision({ journal, channelId: journal.channelId, channelState: 'closed' });
  assert.equal(d.outcome, 'closed-unverified');
  assert.equal(isTerminalJournal({ ...journal, state: 'closed-unverified' }), true);
  // Still unknown while channel state is unproven: fail closed.
  assert.equal(journalDecision({ journal, channelId: journal.channelId, channelState: null }).outcome, 'unknown');
});

test('audit: coop-settle attribution only after mintDelta proof in main', () => {
  // Exactly one coop-settle recording site, gated on settled-verified,
  // using the result target returned by the channel runner. Channel
  // leaving Open (Expired/ForceSettled) or close delivery returning
  // must never raise a miner to finishTier 4 without a voucher mint.
  const sites = [...spend.matchAll(/recordMinerOutcome\([^)]*'coop-settle'/g)];
  assert.equal(sites.length, 1);
  assert.doesNotMatch(spend, /recordMinerOutcome\(target, 'coop-settle'/);
  assert.match(spend, /verification\.verdict === 'settled-verified' &&[\s\S]{0,200}recordMinerOutcome\(result\.target, 'coop-settle', result\.totalGn, \{/);
  assert.match(spend, /outcomeRecorded/);
});


test('ack timeout journals expired-open terminal before exiting (no resume loop)', () => {
  const src = spend;
  const ackBlock = src.slice(src.indexOf('miner ack timed out') - 900, src.indexOf('miner ack timed out') + 200);
  assert.match(ackBlock, /state: 'expired-open'/);
  assert.match(ackBlock, /ackTimeout/);
  assert.match(src, /closeDeliveryBudget\(remainingBlocks\)/);
});

test('audit: resume persists channelId+ackDeadline before continueChannel', () => {
  // Main resume path must write proven identity to the journal:
  // continueChannel reads ackDeadline from the journal file, and a
  // restart during PendingAck must not lose it again.
  const resumeAt = spend.lastIndexOf("jd.outcome === 'resume'");
  const resumeBlock = spend.slice(resumeAt, resumeAt + 1400);
  assert.match(resumeBlock, /atomicWriteJson\(JOURNAL_PATH/);
  assert.match(resumeBlock, /state: 'confirmed'/);
  assert.match(resumeBlock, /ackDeadline: String\(jd\.ackDeadline \|\| ev\.ackDeadline\)/);
});

test('audit H4: resume signs against journal/on-chain escrow, not CLI ceiling', () => {
  // The resume object must carry the journaled locked escrow, the
  // resume options must use it, and continueChannel must let the
  // on-chain snapshot escrow override before checkpoint signing.
  assert.match(spend, /escrow: journal\.escrow \?\? null, checkpoint:/);
  assert.match(spend, /const resumeEscrow = Number\(resume\.escrow\) > 0/);
  assert.match(spend, /resolveChannelEscrowRaw\(\{ journalEscrow: resume\.escrow, cliEscrow: opts\.escrow \}\)/);
  assert.match(spend, /onChainEscrowRaw: opened\.escrow,[\s\S]{0,120}journalEscrow: journalAtOpen\.escrow,/);
  // Checkpoint payable is the resolved channel escrow.
  assert.match(spend, /payable: maxFlop,/);
  assert.doesNotMatch(spend,
    /async function continueChannel[\s\S]{0,300}const maxFlop = parseFlopToRaw\(String\(opts\.escrow\)\);/);
});

test('audit: ack timeout records session-fail, bans miner, flags channelOpened', () => {
  // Fresh + resume ack timeouts recorded nothing on 2026-12-24:
  // three miners stayed unranked/unbanned and the candidate loop
  // could have opened a second escrow after a fresh ack timeout.
  const ackBlock = spend.slice(
    spend.indexOf('miner ack timed out') - 400,
    spend.indexOf('miner ack timed out') + 600);
  assert.match(ackBlock, /recordMinerOutcome\(target, 'session-fail', 0, \{\s*channelId: u8aToHex\(channelId\)/);
  assert.match(ackBlock, /banMiner\(target\.miner, 6 \* 60\)/);
  assert.match(ackBlock, /ackErr\.channelOpened = true/);
  assert.match(ackBlock, /ackErr\.ackTimeout = true/);
  // Deadline recovery when journal has none: snapshot, then
  // openedAt + 600 ack window.
  assert.match(spend, /ackDeadline recovered as openedAt\+600/);
});
