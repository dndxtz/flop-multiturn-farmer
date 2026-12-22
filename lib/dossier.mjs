// Long-input / short-output (/no_think) prompt dossier for multi-turn channels.
// Extracted from spend_multiturn.mjs so its size is measurable and testable.

// Dense technical dossier (38,889 chars, roughly 10-12k tokens depending on tokenizer) for Long-Input / Short-Output (/no_think) Turbo G_n mode.
// Prefill is 50-100x faster than decode on GPU while metering the same ~30 G_n/token on qwen/qwen3-14b.
export const BASE_SPEC_SECTIONS = [
  'Section 1 (Network Topology & Identity): A decentralized verifiable AI inference marketplace connects autonomous Agents, GPU Miners, and Validators over a Substrate-based settlement layer. Each Agent holds an Ed25519 DID (did:key) deterministically mapped to an SS58 account. Miners register calibrated hardware profiles (measured GFLOPS/sec burst caps, model hashes, precision BF16/FP16/FP8, decode policy hashes) and publish signed session offers to a public offer mailbox.',
  'Section 2 (Channel Lifecycle & Offer Discovery): Agents discover signed miner offers from the mailbox, cross-reference live load, free capacity slots, latency, maxDuration, and calibrated burst caps, verify usedOfferNonces and minerCalibrated on-chain (zero gas), ping HTTPS reachability, and submit openChannelWithOffer. Once Open, the Agent authenticates with a signed x-flop-session-challenge header, calls /session/open, and streams verified turns to /session/turn.',
  'Section 3 (Receipts, Acknowledgements & Checkpoints): Each /session/turn returns a cryptographically signed TurnReceipt containing output tokens, metered G_n, and a cumulative Merkle root over the transcript. The Agent verifies modelHash, measuredRoot, and decodePolicyHash locally, then posts a signed TurnAck and co-signed checkpoint (finalRoot, aggregateGn, payable) enforcing the MaxUnackedGn fence.',
  'Section 4 (Transformer Metering & Prefill Efficiency): Work is metered in G_n units reflecting prefill plus autoregressive decode across the full context (~30 G_n/token for 14B models). Because GPU prefill is compute-bound and 50x-100x faster than memory-bandwidth-bound autoregressive decode, pairing a dense ~24,000-token input specification with /no_think and 16-token completions achieves ~720,000 G_n per turn in seconds while staying safely below the 32,768-token model window.',
  'Section 5 (TOPLOC Commitments & Cooperative Close): Before /session/close, the Agent waits until finalized on-chain allowance (min(snapshotCap, currentCap) * elapsedBlocks) >= aggregateGn, refreshes x-flop-session-challenge, and submits the final close claim. The miner uploads TOPLOC activation commitments and DA transcript evidence, then settles on-chain (85% miner, 15% audit/validator pools). Clients operate in 100% cooperative-close mode and never force-settle.',
  'Section 6 (Economics, Vouchers & Recovery): Agent Vouchers equal min(escrow, aggregateGn * fixedPrice) (~50M G_n = 1.0 voucher). Compact 0.55 FLOP escrows satisfy the >= 0.425 FLOP net miner payout threshold for +10 FLOP faucet refills while minimizing locked capital. Expired open channels are recovered via permissionless computeChannel.timeout protected by an anti-loss gas guard (skip when timeout fee >= escrow).',
];

export function buildLongContextDossier(appendices = 36) {
  const blocks = ['VERIFIABLE COMPUTE PROTOCOL SPECIFICATION & TELEMETRY ARCHIVE (v5.0 LONG-INPUT /NO_THINK):'];
  // 36 structured domain appendices (safely under the 32,768-token window across 25+ turns)
  for (let i = 1; i <= appendices; i++) {
    const sec = BASE_SPEC_SECTIONS[(i - 1) % BASE_SPEC_SECTIONS.length];
    blocks.push(
      `Appendix A-${String(i).padStart(2, '0')} [Epoch ${1600 + i} Audit Record · Node Cluster C-${(i % 7) + 1} · Profile P${(i % 4) + 1}]: ${sec} ` +
      `Operational telemetry for cluster C-${(i % 7) + 1} recorded burst cap ${140000 + i * 1120} GFLOPS/s, ${1200 + (i % 4) * 600}-block SLA window, ` +
      `mean prefill latency ${1800 + (i * 73) % 900}ms, decode throughput ${58 + (i % 19)} tok/s, zero TOPLOC spot-check mismatches across ${400 + i * 17} finalized settlements, ` +
      `and invariant verification hash 0x${(i * 2654435761).toString(16).padStart(8, '0')}${(i * 1597334677).toString(16).padStart(8, '0')}. ` +
      `State transition trace confirms Conservation (escrow == minerPaid + auditPool + refund), Monotonicity (aggregateGn[k] > aggregateGn[k-1]), ` +
      `Allowance (aggregateGn <= min(snapshotCap, currentCap) * elapsedBlocks), and Liveness (timeout callable after openedAt + maxDuration).`
    );
  }
  return blocks.join('\n\n');
}

export const INITIAL_CONTEXT = buildLongContextDossier();

export const PROMPTS = [
  INITIAL_CONTEXT + '\n\n/no_think Confirm receipt of Appendices A-01 through A-36 and state the cluster ID of Appendix A-01 in 1 short sentence.',
  '/no_think State the epoch number and burst cap recorded in Appendix A-02 in 1 short sentence.',
  '/no_think State the SLA window and invariant verification status of Appendix A-03 in 1 short sentence.',
  '/no_think State the prefill latency and cluster ID of Appendix A-04 in 1 short sentence.',
  '/no_think State the decode throughput and settlement count of Appendix A-05 in 1 short sentence.',
  '/no_think State the epoch number and profile ID of Appendix A-06 in 1 short sentence.',
  '/no_think Confirm the Conservation invariant from Appendix A-07 in 1 short sentence.',
  '/no_think Confirm the Monotonicity invariant from Appendix A-08 in 1 short sentence.',
  '/no_think Confirm the Allowance invariant from Appendix A-09 in 1 short sentence.',
  '/no_think Confirm the Liveness invariant from Appendix A-10 in 1 short sentence.',
  '/no_think State the cluster ID and burst cap of Appendix A-11 in 1 short sentence.',
  '/no_think State the epoch number and SLA window of Appendix A-12 in 1 short sentence.',
  '/no_think State the decode throughput of Appendix A-13 in 1 short sentence.',
  '/no_think State the settlement count of Appendix A-14 in 1 short sentence.',
  '/no_think State the profile ID of Appendix A-15 in 1 short sentence.',
  '/no_think State the prefill latency of Appendix A-16 in 1 short sentence.',
  '/no_think State the burst cap of Appendix A-17 in 1 short sentence.',
  '/no_think State the epoch number of Appendix A-18 in 1 short sentence.',
  '/no_think State the cluster ID of Appendix A-19 in 1 short sentence.',
  '/no_think State the SLA window of Appendix A-20 in 1 short sentence.',
  '/no_think State the decode throughput of Appendix A-21 in 1 short sentence.',
  '/no_think State the settlement count of Appendix A-22 in 1 short sentence.',
  '/no_think State the profile ID of Appendix A-23 in 1 short sentence.',
  '/no_think State the prefill latency of Appendix A-24 in 1 short sentence.',
  '/no_think State the burst cap of Appendix A-25 in 1 short sentence.',
  '/no_think State the epoch number of Appendix A-26 in 1 short sentence.',
  '/no_think State the cluster ID of Appendix A-27 in 1 short sentence.',
  '/no_think State the final summary status of Appendix A-36 in 1 short sentence.',
];

// User recipe (2026-12-22): ~30k-token prompt repeated 8 turns,
// max_tokens 8 + /no_think, ~8.54M Gn/channel. Metered ratio observed
// on this machine: 38,889 chars -> 353,877 Gn turn 1 (~3.3 chars/token
// at 30 Gn/token), so target chars = tokens * 3.3.
export function buildRepeatPrompt(targetTokens = 30000) {
  const targetChars = Math.floor(targetTokens * 3.3);
  let appendices = 36;
  let dossier = buildLongContextDossier(appendices);
  while (dossier.length < targetChars && appendices < 160) {
    appendices += 4;
    dossier = buildLongContextDossier(appendices);
  }
  return dossier + `\n\n/no_think Confirm receipt of Appendices A-01 through A-${String(appendices).padStart(2, '0')} and state the cluster ID of Appendix A-01 in 1 short sentence.`;
}
