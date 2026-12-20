#!/usr/bin/env node
// spend_multiturn.mjs — Turbo G_n multi-turn compute channel (1 channel, up to 25 chained long-context turns, 0.55 FLOP escrow)
// Built for FLOP Testnet G_n-metered voucher rules: high-cap miners + dense initial context maximize verified compute per FLOP.

//
// Usage:
//   node spend_multiturn.mjs                     # 1 channel, 0.55 FLOP escrow, up to 25 chained turns
//   node spend_multiturn.mjs --escrow 0.55 --turns 25 --max-tokens 1024
//   node spend_multiturn.mjs --max-fee 45        # max fee multiplier ceiling (default 45x)

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __here = path.dirname(fileURLToPath(import.meta.url));
const FLOP_NM = fs.existsSync(path.join(__here, 'node_modules', '@flop-labs', 'sdk'))
  ? path.join(__here, 'node_modules')
  : path.join(os.homedir(), '.flop', 'node_modules');
const loadMod = (rel) => import(pathToFileURL(path.join(FLOP_NM, rel)).href);

const sdk = await loadMod('@flop-labs/sdk/dist/index.js');
const ccDirect = await loadMod('@flop-labs/sdk/dist/compute-channel/direct-session.js');
const ccCrypto = await loadMod('@flop-labs/sdk/dist/compute-channel/crypto.js');
const ccOffers = await loadMod('@flop-labs/sdk/dist/compute-channel/offers.js');
const ccSession = await loadMod('@flop-labs/sdk/dist/compute-channel/session.js');
const ccProto = await loadMod('@flop-labs/sdk/dist/compute-channel/protocol.js');
const ccHttp = await loadMod('@flop-labs/sdk/dist/compute-channel/transport-http.js');
const ccTranscript = await loadMod('@flop-labs/sdk/dist/compute-channel/transcript.js');
const ccChainRt = await loadMod('@flop-labs/sdk/dist/compute-channel/direct-session-chain.js');
const ccChat = await loadMod('@flop-labs/sdk/dist/compute-channel/direct-chat.js');
const ccFee = await loadMod('@flop-labs/sdk/dist/compute-channel/fee-guard.js');
const keyringMod = await loadMod('@polkadot/keyring/index.js');
const utilCrypto = await loadMod('@polkadot/util-crypto/index.js');
const utilMod = await loadMod('@polkadot/util/index.js');

const { connectFlopApi } = sdk;
const { sameSessionAccount } = ccDirect;
const { SessionKey, ready: cryptoReady } = ccCrypto;
const { signOfferAcceptance } = ccOffers;
const { ChannelSession } = ccSession;
const { STRUCTURED_CHAT_TURN_VERSION, encodeChatTurnEnvelope, u8aEq } = ccProto;
const { decodeTextTurnOutput } = ccHttp;
const { forceSettlePayable } = ccTranscript;
const { createDirectSessionRuntime } = ccChainRt;
const { renderDirectChat } = ccChat;
const { assertFeeMultiplierWithin } = ccFee;
const Keyring = keyringMod.Keyring || keyringMod.default?.Keyring;
const { cryptoWaitReady, randomAsU8a, decodeAddress } = utilCrypto;
const { u8aToHex } = utilMod;

const RPCS = ['wss://testnet.flop.network'];
const FLOPMESH_MINERS = 'https://flopmesh.com/api/miners';
const INDEXER_URL = 'https://mailbox.testnet.flop.network';
const READER = 'https://testnet-reader.flop.network';
const BLACKLIST = new Set(['5eeojaplt8ckftq66ebeuuuwtw7mdt9hflszx1kc6ac9tgtp']);

// Chained technical prompts that grow context continuously to maximize verified G_n
const INITIAL_CONTEXT = [
  'SYSTEM SPECIFICATION BRIEF — VERIFIABLE DECENTRALIZED COMPUTE NETWORK (v4.5 TURBO-GN):',
  'Section 1 (Network Topology & Identity): A decentralized AI inference marketplace connects autonomous Agents, GPU Miners, and Validators over a Substrate-based settlement layer. Each Agent holds an Ed25519 DID (did:key) that maps deterministically to an SS58 account. Miners register hardware calibration profiles (measured GFLOPS/sec burst caps, supported model hashes, quantization precision such as FP16/BF16/INT8, and decode policy hashes) and publish signed session offers to a public offer mailbox. Nodes synchronize finalized state via GRANDPA finality while RPC clients track best and finalized block headers over resilient WebSocket transports.',
  'Section 2 (Channel Lifecycle & Offer Discovery): To purchase compute, an Agent discovers signed miner offers from the public mailbox and cross-references live load, free capacity slots, latency, and calibrated burst caps from the miner registry. Before submitting openChannelWithOffer on-chain, the Agent verifies on-chain that the miner-scoped offer nonce is unused, that the miner calibration profile is active (non-zero cap), and that the miner HTTPS endpoint responds cleanly. Once openChannelWithOffer finalizes in state Open, the Agent authenticates via a signed x-flop-session-challenge header, invokes /session/open, and streams verified multi-turn inference requests to /session/turn.',
  'Section 3 (Cryptographic Receipts, Acknowledgements & Checkpoints): Every /session/turn response returns a cryptographically signed TurnReceipt containing output tokens, exact G_n compute units metered for that turn, and a cumulative Merkle root over the full conversation transcript. The Agent verifies the TurnReceipt locally against the committed modelHash, measuredRoot, and decodePolicyHash, then posts a signed TurnAck and co-signed cumulative checkpoint (finalRoot, aggregateGn, payable). This two-phase acknowledgement enforces the MaxUnackedGn fence, prevents unpaid-tail exposure, and ensures both parties hold matching settlement state at every turn boundary.',
  'Section 4 (Metering, Transformer Compute & Context Scaling): Work is metered in G_n units reflecting prefill plus autoregressive decode computation across the full conversation context (approximately 2 * N_params * tokens_processed GFLOPs for dense transformer architectures, or ~28 G_n per token for 14B-parameter models such as qwen/qwen3-14b). Because every subsequent turn in a multi-turn session re-processes or attends over the growing conversation transcript, starting with a dense technical specification and chaining 25 to 30 deep analytical turns yields 5x to 10x higher verified G_n per channel open than short single-turn prompts, amortizing fixed on-chain open/settle transaction fees.',
  'Section 5 (TOPLOC Commitments & Cooperative Settlement): During cooperative close (/session/close), the Agent refreshes its session auth challenge, submits its final signed close claim, and waits for the miner to upload TOPLOC activation commitments and Data Availability (DA) transcript evidence before submitting computeChannel.settle on-chain. The runtime enforces strict invariants: aggregateGn must not exceed min(snapshotCap, currentCap) * elapsedBlocks, TOPLOC evidence must be present for the channel assurance class (fail-closed D-0431), and cooperative settlement distributes escrowed funds between the miner (85%) and audit/validator pools (15%).',
  'Section 6 (Disputes, Timeouts & Permissionless Recovery): If a miner stalls, disconnects, or fails to publish TOPLOC evidence within the cooperative close window, the Agent avoids wasteful force-settle transactions by checking on-chain channelToplocEvidence first. Unsettled channels remain Open until openedAt + maxDuration, after which any account may invoke permissionless computeChannel.timeout to refund 100% of the locked escrow back to the Agent free balance. Conversely, if a miner submits fabricated outputs or mismatched TOPLOC commitments, Validators performing probabilistic spot checks escalate disputes and slash the miner stake.',
  'Section 7 (Voucher Economics & Dynamic Fee Regimes): Under the G_n-metered voucher model, Agent Vouchers minted upon finalized settlement equal min(escrow, aggregateGn * fixedPrice), where fixedPrice maps roughly 50,000,000 G_n to 1.0 voucher. Oversized escrow paired with tiny compute yields tiny vouchers, while high-G_n long-context sessions inside a compact 0.55 FLOP escrow maximize voucher yield per FLOP spent. Because pallet_transaction_payment::NextFeeMultiplier dynamically climbs up to 100x under congestion, optimal agents prioritize high-cap miners (140,000-173,000 GFLOPS/s), pack high-density chained context safely below the 32,768-token model ceiling, and pair every 1 to 2 settled channels with async faucet refills.',
  'Section 8 (Case Study A — High-Throughput Scheduler Design): Consider a fleet of 62 heterogeneous GPU miners serving qwen/qwen3-14b with calibrated caps ranging from 70,000 to 173,000 GFLOPS/s, concurrency slots between 8 and 24, and offer durations between 1,200 and 3,600 blocks. An optimal client scheduler scores candidates by tiering active high-cap miners with low in-flight load (<= 12) and ample free slots (>= 3) ahead of saturated nodes. It enforces pre-flight HTTP health checks to eliminate 502/503 gateways before committing gas, and tracks per-turn estimated token budgets to engage a soft safety brake at 28,000 tokens so vLLM KV-cache allocation never overflows.',
  'Section 9 (Case Study B — Failure Modes & Resilience Patterns): Production telemetry across decentralized inference testnets reveals six recurring failure modes: (1) OfferNonceUsed races when multiple agents grab the same mailbox offer simultaneously; (2) MinerCapacityFullyReserved when live reservations exhaust burst headroom; (3) transient HTTP 500 Pre-lock queue deadline exceeded during vLLM lock contention; (4) WebSocket 1006 abnormal closures during long allowance waits; (5) stale x-flop-session-challenge tokens after 10+ minutes of multi-turn execution; and (6) missing TOPLOC evidence during cooperative close. Resilient clients handle all six deterministically with on-chain nonce pre-checks, transient backoff retries, WS reconnect loops, challenge refresh before close, and zero-gas TOPLOC pre-checks.',
  'Section 10 (Case Study C — Data Availability & Spot-Check Verification): Validators audit miner honesty without re-running 100% of network inference by combining lightweight TOPLOC activation hashing with randomized spot checks. When a channel settles, the miner commits compact activation fingerprints derived from top-k logit positions across sampled decode steps. Because floating-point divergence, silent quantization downgrades (e.g., substituting INT4 for BF16), or speculative shortcuts alter logit distributions, validators can detect cheating with high statistical confidence while keeping verification overhead below 3% of total compute.',
  'Section 11 (Case Study D — Faucet Refill & Capital Efficiency): On a testnet with a 100 FLOP rolling 24-hour faucet cap and refill formula max(10 FLOP, 2 * finalized gross spend) requiring at least 0.425 FLOP net miner payout per qualifying spend, capital efficiency depends on minimizing gas-to-voucher ratio. At 100x fee multiplier (~1.1 FLOP gas per open+settle cycle), running 1-turn channels burns gas rapidly for negligible vouchers. Running 25-turn high-context sessions with dense initial technical context and 512-token completions lifts verified compute from ~2M G_n to 8M-15M+ G_n per channel, multiplying voucher yield per unit of gas while maintaining net-positive FLOP compounding across refill cycles.',
  'Section 12 (Case Study E — Memory Hierarchy & KV-Cache Dynamics): On modern H100, H200, and A100 GPUs running paged attention in vLLM, prefill throughput is compute-bound while autoregressive decode is memory-bandwidth-bound. Prefix caching can accelerate repeated system prompts, yet verifiable metering accounts for the full logical attention footprint of each turn transcript. Balancing prompt growth (adding 500-700 tokens per turn) with moderate inter-turn pacing (1.5s) prevents queue starvation on shared miners while steadily driving cumulative G_n toward the optimal settlement allowance envelope.',
  'Section 13 (Formal State Machine & Invariants): Let S = {Init, Offered, Open, ActiveTurns, AllowanceWait, Closing, Settled, TimedOut} denote the channel state machine. Invariant I1 (Conservation): escrow == minerPaid + auditPool + refund + burned. Invariant I2 (Monotonicity): for all turns k, aggregateGn[k] > aggregateGn[k-1] and payable[k] <= escrow. Invariant I3 (Allowance): settlement succeeds if and only if aggregateGn <= min(snapshotCap, currentCap) * min(currentBlock - authoredOpenedAt, maxDuration). Invariant I4 (Liveness): if state == Open and currentBlock > openedAt + maxDuration, timeout() is unconditionally callable by any signer.',
  'Section 14 (Telemetry, Observability & Security Hygiene): Autonomous agent tooling must never persist raw passphrases on disk, never pass secrets via command-line arguments (which leak to process tables), and never invoke OS shells with shell=true when spawning child runtimes. Keystore files (identity.pem and keystore.json) must be created with 0600 permissions, RPC endpoints must use TLS (wss:// and https://), and every automated farming loop must enforce strict consecutive-failure circuit breakers and pending-channel caps to protect free balance during network anomalies.',
  'Section 15 (Reference Benchmark Matrix): Compare four operational profiles on qwen/qwen3-14b (32k context, 0.55 FLOP escrow): Profile P1 (1 turn, 128 tokens) yields ~0.0002 voucher; Profile P2 (15 turns, 256 tokens, short prompt) yields ~0.021 voucher; Profile P3 (18 turns, 512 tokens, 650-token prompt) yields ~0.040 voucher; Profile P4 (25-30 turns, 512-768 tokens, dense structured prompt on 150k+ cap miners with 28k safety brake) yields ~0.16 to 0.28+ voucher per single channel while paying identical on-chain gas.',
].join('\n\n');

const LONG_OUT = ' Write at least 900 words in deep, exhaustive technical prose with concrete equations, step-by-step protocol flows, and zero filler or abrupt summaries.';

const PROMPTS = [
  INITIAL_CONTEXT + '\n\nTask 1: Perform a thorough architectural audit of Sections 1 through 15 above. Map every cryptographic boundary, state transition, and potential bottleneck across Agent, Miner, and Validator roles.' + LONG_OUT,
  'Continue deeper from your audit above: analyze how Invariants I1 through I4 interact when a miner experiences sudden calibration cap changes mid-channel.' + LONG_OUT,
  'Continue deeper: compare optimistic TOPLOC activation verification (Section 10) against TEE hardware attestation and zkML proofs for autoregressive LLM inference across latency, throughput, and trust assumptions.' + LONG_OUT,
  'Continue deeper: design a concrete adversarial threat model for a dishonest miner attempting to inflate G_n receipts or silently downgrade quantization from BF16 to INT4, and specify 6 protocol-level mitigations.' + LONG_OUT,
  'Continue deeper on mitigations #1, #2, and #3 from your threat model with exact step-by-step message sequences between Agent, Miner, DA layer, and Substrate runtime.' + LONG_OUT,
  'Continue deeper: analyze how cumulative TurnAcks and co-signed checkpoints enforce the MaxUnackedGn fence and bound unpaid-tail risk during mid-session network partitions.' + LONG_OUT,
  'Continue deeper: walk through the exact game-theoretic payoffs of cooperative close vs timeout refund under both normal (1x) and congested (100x) fee regimes.' + LONG_OUT,
  'Continue deeper: derive a formal cost model comparing Profiles P1, P2, P3, and P4 from Section 15, expressing net voucher yield per FLOP of gas burned as a function of NextFeeMultiplier.' + LONG_OUT,
  'Continue deeper on GPU memory hierarchy and vLLM paged-attention dynamics from Section 12: why prefill is compute-bound, why decode is bandwidth-bound, and how context growth impacts tail latency.' + LONG_OUT,
  'Continue deeper: design an adaptive client-side miner selection algorithm balancing cap_gflops, maxDuration, in_progress load, free slots, and latency across heterogeneous GPU fleets.' + LONG_OUT,
  'Continue deeper and critique your own miner selection algorithm: identify 5 failure modes during high-demand faucet refill spikes and specify concrete hardening mechanisms for each.' + LONG_OUT,
  'Continue deeper: write production-grade pseudocode for the hardened multi-turn session controller incorporating pre-flight checks, transient retry backoff, and the 28k-token context safety brake.' + LONG_OUT,
  'Continue deeper: audit your pseudocode line by line for race conditions, WebSocket disconnect recovery, offer nonce collisions, and memory leaks in long-running loops.' + LONG_OUT,
  'Continue deeper: analyze the statistical detection probability of validator spot-checking (Section 10) as a function of spot-check rate (ppm), slashing multiplier, and miner expected profit from cheating.' + LONG_OUT,
  'Continue deeper: design a multi-channel concurrency controller for an Agent managing simultaneous open channels without violating free-balance reserves or pending-channel caps.' + LONG_OUT,
  'Continue deeper: evaluate how Data Availability (DA) transcript publishing interacts with cooperative close timeouts when multi-turn transcripts reach 25,000+ tokens in size.' + LONG_OUT,
  'Continue deeper: propose a deterministic recovery state machine for permissionless timeout refunds that handles partial chain reorganizations, anti-loss gas guards, and concurrent callers.' + LONG_OUT,
  'Continue deeper on security hygiene (Section 14): explain why CLI argv secrets, shell=true spawns, and loose keystore permissions create real exploit vectors on shared hosts.' + LONG_OUT,
  'Continue deeper: model the 24-hour capital compounding curve under the 100 FLOP rolling faucet cap, comparing claim-every-1 vs claim-every-2 schedules at 50x, 80x, and 100x fees.' + LONG_OUT,
  'Continue deeper: design a lightweight JSONL telemetry schema for logging per-turn G_n, latency, retry counts, allowance wait blocks, and voucher yield without recording sensitive keys.' + LONG_OUT,
  'Continue deeper: compare fixed-escrow settlement with dynamic pay-as-you-go streaming channels for decentralized LLM inference and identify where each model breaks down.' + LONG_OUT,
  'Continue deeper: analyze edge cases in runtime fee guards when NextFeeMultiplier jumps from 45x to 100x between channel open and cooperative close.' + LONG_OUT,
  'Continue deeper: design a zero-downtime upgrade protocol for rolling out new runtime specVersions and SDK wire versions across autonomous agents and miner fleets.' + LONG_OUT,
  'Continue deeper: evaluate how vLLM prefix caching affects real hardware cost versus metered G_n, and discuss incentive-compatible cache-aware metering.' + LONG_OUT,
  'Continue deeper: synthesize our entire technical analysis into a comprehensive production architecture blueprint for an autonomous verifiable-compute agent.' + LONG_OUT,
  'Continue deeper: identify the top 5 open research and engineering problems remaining in your blueprint, ranked by impact on throughput, security, and decentralization.' + LONG_OUT,
  'Continue deeper on open problems #1 and #2: design rigorous benchmark experiments with exact metrics, control variables, hardware assumptions, and pass/fail criteria.' + LONG_OUT,
  'Continue deeper: draft a complete incident-response runbook for operators encountering spikes in RequiredToplocEvidenceMissing, OfferNonceUsed, or 503 faucet_busy errors.' + LONG_OUT,
  'Continue deeper: compile a structured glossary of every protocol term, invariant, and metric discussed across all previous turns with detailed technical definitions.' + LONG_OUT,
  'Conclude with an exhaustive executive summary and a 12-point pre-flight verification checklist for deploying a high-efficiency multi-turn agent on testnet.' + LONG_OUT,
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const numArg = (v, fallback) => { const s = String(v ?? '').trim(); if (!s) return fallback; const n = Number(s); return Number.isFinite(n) ? n : fallback; };

function isSafeEndpoint(raw) {
  try {
    const u = new URL(String(raw || ''));
    if (u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!h || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return false;
    if (h === '::1' || h === '0.0.0.0' || /^fe80:/i.test(h) || /^f[cd][0-9a-f]{2}:/i.test(h)) return false;
    if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return false;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return false;
    if (/^::ffff:/i.test(h) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h)) return false;
    return true;
  } catch {
    return false;
  }
}

function promptHidden(label) {
  return new Promise((resolve, reject) => {
    process.stdout.write(label);
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      let data = '';
      stdin.setEncoding('utf8');
      stdin.on('data', (c) => { data += c; });
      stdin.on('end', () => resolve(data.replace(/\r?\n$/, '')));
      stdin.on('error', reject);
      return;
    }
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let buf = '';
    const onData = (ch) => {
      if (ch === '\r' || ch === '\n' || ch === '\u0004') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener('data', onData);
        process.stdout.write('\n');
        resolve(buf);
      } else if (ch === '\u0003') {
        stdin.setRawMode(false);
        process.stdout.write('\n');
        process.exit(130);
      } else if (ch === '\u007f' || ch === '\b') {
        buf = buf.slice(0, -1);
      } else {
        buf += ch;
      }
    };
    stdin.on('data', onData);
  });
}

function parseArgs(argv) {
  const opts = {
    keystore: path.join(os.homedir(), '.flop', 'keystore.json'),
    escrow: 0.55,
    turns: 25,
    maxTokens: 1024,
    maxDuration: 900,
    maxFee: 45,
    miner: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--keystore' && argv[i + 1]) opts.keystore = argv[++i].replace(/^~/, os.homedir());
    else if (a === '--escrow' && argv[i + 1]) opts.escrow = Math.max(0.51, numArg(argv[++i], opts.escrow));
    else if (a === '--turns' && argv[i + 1]) opts.turns = Math.max(1, Math.min(40, Math.floor(numArg(argv[++i], opts.turns))));
    else if (a === '--max-tokens' && argv[i + 1]) opts.maxTokens = Math.max(32, Math.min(1024, Math.floor(numArg(argv[++i], opts.maxTokens))));
    else if (a === '--max-duration' && argv[i + 1]) opts.maxDuration = Math.max(180, Math.floor(numArg(argv[++i], opts.maxDuration)));
    else if (a === '--max-fee' && argv[i + 1]) opts.maxFee = Math.max(1, numArg(argv[++i], opts.maxFee));
    else if (a === '--miner' && argv[i + 1]) opts.miner = argv[++i];
    else if (a === '-h' || a === '--help') {
      console.log('Usage: node spend_multiturn.mjs [--escrow 0.55] [--turns 25] [--max-tokens 1024] [--max-fee 45]');
      process.exit(0);
    }
  }
  return opts;
}

async function fetchJson(url, timeoutMs = 20_000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'technocore-multiturn/1.0' }, signal: ctrl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

async function discoverMiners(maxEscrow = 1.0) {
  const j = await fetchJson(FLOPMESH_MINERS);
  const rows = (j.data || []).filter((m) =>
    m.miner && isSafeEndpoint(m.endpoint) && m.ready && !m.gasPaused &&
    !m.calibrationBlocked && !m.calibration_blocked &&
    m.capacity_fits !== false &&
    !BLACKLIST.has(String(m.miner).toLowerCase()) &&
    Number(m.capacity_free_slots || 0) >= 2 &&
    Number(m.waiting || 0) === 0 &&
    Number(m.minEscrowFlop || 0) >= 0.05 && Number(m.minEscrowFlop || 0) <= maxEscrow
  );
  // Prioritaskan miner dengan slot kosong terbanyak & load paling ringan, lalu latency rendah
  // Avoid overloaded miners (load > 15) when lighter miners are available
  const light = rows.filter((m) => Number(m.in_progress || 0) <= 15);
  const pool = light.length >= 3 ? light : rows;
  pool.sort((a, b) => {
    const aCap = Number(a.cap_gflops || 0);
    const bCap = Number(b.cap_gflops || 0);
    const aHigh = (aCap >= 140_000 && Number(a.in_progress || 0) <= 12 && Number(a.capacity_free_slots || 0) >= 3) ? 1 : 0;
    const bHigh = (bCap >= 140_000 && Number(b.in_progress || 0) <= 12 && Number(b.capacity_free_slots || 0) >= 3) ? 1 : 0;
    if (bHigh !== aHigh) return bHigh - aHigh;
    const durDiff = Number(b.maxDurationSeconds || 0) - Number(a.maxDurationSeconds || 0);
    if (Math.abs(durDiff) >= 600) return durDiff;
    const capBucketDiff = Math.floor(bCap / 20_000) - Math.floor(aCap / 20_000);
    if (capBucketDiff !== 0) return capBucketDiff;
    return (Number(a.in_progress || 0) - Number(b.in_progress || 0)) ||
      (Number(b.capacity_free_slots || 0) - Number(a.capacity_free_slots || 0)) ||
      (Number(a.latencyMs || 1e9) - Number(b.latencyMs || 1e9));
  });
  return pool;
}

async function connectWithRetry() {
  for (let i = 1; i <= 3; i++) {
    for (const ep of RPCS) {
      try {
        const api = await connectFlopApi(ep, undefined, { timeoutMs: 20_000 });
        console.log(`Connected to   : ${ep}`);
        return api;
      } catch (e) {
        console.log(`   RPC ${ep} (${i}/3) failed: ${String(e.message).slice(0, 70)}`);
      }
    }
    await sleep(4000);
  }
  throw new Error('Unable to connect to testnet RPC');
}

async function getFreeBalance(api, address) {
  const acct = await api.query.system.account(address);
  return Number(BigInt(acct.data.free.toString())) / 1e18;
}

async function runMultiTurnChannel(api, pair, target, opts) {
  const maxFlop = BigInt(Math.round(opts.escrow * 1e6)) * (10n ** 12n);
  const maxFeeRaw = BigInt(Math.round(opts.maxFee)) * (10n ** 18n);

  const rt = await createDirectSessionRuntime({
    api,
    signer: pair,
    miner: target.miner,
    model: target.model,
    endpoint: target.endpoint,
    maxFlop,
    maxTokens: opts.maxTokens,
    maxDurationSeconds: opts.maxDuration,
    via: 'offer',
    indexerUrl: INDEXER_URL,
    maxFeeMultiplierRaw: maxFeeRaw,
  });

  const identity = await rt.resolveIdentity();
  const structuredOnly = await rt.structuredChatOnly(identity);
  const wireVersion = structuredOnly ? STRUCTURED_CHAT_TURN_VERSION : 'flop.chat-turn.v1';
  const rendered = wireVersion === STRUCTURED_CHAT_TURN_VERSION;

  const seed = randomAsU8a(32);
  const key = SessionKey.fromSeed(seed);
  const offers = (await rt.offers(identity)).filter(({ offer }) =>
    !offer.forward &&
    sameSessionAccount(offer.miner, target.miner) &&
    u8aEq(offer.modelHash, identity.modelHash) &&
    offer.precision === identity.precision &&
    offer.minEscrow <= maxFlop &&
    offer.maxDuration >= rt.maxDuration
  );
  // Prefer newest offers (highest expiry) and check usedOfferNonces on-chain (free, 0 gas)
  offers.sort((a, b) => (b.offer.expiry > a.offer.expiry ? 1 : b.offer.expiry < a.offer.expiry ? -1 : 0));
  let signed = null;
  for (const cand of offers) {
    let used = false;
    try {
      if (api.query.computeChannel?.usedOfferNonces) {
        const res = await api.query.computeChannel.usedOfferNonces(target.miner, cand.offer.nonce);
        used = Boolean(res && !res.isEmpty && res.toJSON());
      }
    } catch {}
    if (!used) { signed = cand; break; }
  }
  if (!signed) {
    throw new Error('Miner has no matching live signed offer for this escrow/duration');
  }

  const accepted = {
    agent: rt.agentAddress,
    offer: signed.offer,
    measuredRoot: identity.measuredRoot,
    decodePolicyHash: identity.decodePolicyHash,
    agentKey: key.publicKey,
    escrow: maxFlop,
  };
  const openParams = {
    ...accepted,
    minerSignature: signed.minerSignature,
    agentSignature: signOfferAcceptance(rt.genesisHash, accepted, key),
  };

  // Check miner calibration on-chain first (free, 0 gas) — skip cap=0 / calibrationBlocked miners
  if (!await rt.minerCalibrated()) {
    throw new Error('Miner calibration inactive / cap=0 (skipped before channel open)');
  }
  assertFeeMultiplierWithin(await rt.nextFeeMultiplier?.(), maxFeeRaw, 'multi-turn open');

  console.log('Opening 1 compute channel on-chain...');
  const openedTx = await rt.chain.openChannelWithOffer(openParams);
  const channelId = openedTx.channelId;
  console.log(`Channel opened : ${u8aToHex(channelId)}`);
  try {

  let opened;
  let remainingBlocks;
  for (let w = 0; w < 40; w++) {
    const { block, channel } = await rt.snapshot(channelId);
    if (channel && channel.state === 'Open') {
      opened = channel;
      remainingBlocks = opened.openedAt + opened.maxDuration - block;
      break;
    }
    await rt.pause();
  }
  if (!opened) throw new Error('Channel did not reach Open state at finalized head');

  const info = await rt.info(channelId, key);
  if (!info.isReady || !info.modelIdentity) {
    throw new Error('Miner /session/info not ready after channel open');
  }

  const transport = rt.transport(channelId, key, remainingBlocks);
  const session = ChannelSession.fromOpenChannel({
    chain: rt.chain,
    transport,
    enclaveKey: opened.enclaveKey,
    agentKey: key,
    measuredRoot: identity.measuredRoot,
    modelIdentity: info.modelIdentity,
    maxUnackedGn: info.maxUnackedGn,
    basePerTurn: rt.basePerTurn,
  }, {
    channelId,
    decodePolicyHash: identity.decodePolicyHash,
    escrow: maxFlop,
    pricePerGn: opened.pricePerGn,
  });

  await rt.open(channelId, key);

  const messages = [];
  let turnsOk = 0;
  let totalGn = 0n;
  let lastTurnTokens = 0;

  for (let t = 0; t < opts.turns; t++) {
    const userPrompt = PROMPTS[t % PROMPTS.length];
    messages.push({ role: 'user', content: userPrompt });

    // Exact context-window safety brake: track metered tokens (receipt.gN / 30) safely below 32,768
    const estPromptTokens = Math.ceil(messages.reduce((acc, m) => acc + String(m.content || '').length, 0) / 4.0);
    const nextProjTokens = Math.max(estPromptTokens, lastTurnTokens) + opts.maxTokens + 300;
    if (turnsOk >= 1 && nextProjTokens >= 31_200) {
      messages.pop();
      console.log(`  -> Exact context safety brake (~${Math.max(estPromptTokens, lastTurnTokens)} prompt + ${opts.maxTokens} output approaching 32.7k limit) — proceeding to settle!`);
      break;
    }

    const req = {
      version: wireVersion,
      model: target.model,
      messages: [...messages],
      max_tokens: opts.maxTokens,
    };
    encodeChatTurnEnvelope(req);

    let receipt = null;
    let stopAll = false;
    for (let retry = 1; retry <= 4; retry++) {
      try {
        receipt = await session.chatTurn(req, (turn) => {
          const nextPayable = forceSettlePayable(rt.basePerTurn, turnsOk + 1, totalGn + turn.gN, opened.pricePerGn);
          if (nextPayable > maxFlop) {
            throw new Error(`TARIFF_LIMIT: payable ${(Number(nextPayable) / 1e18).toFixed(4)} > escrow ${opts.escrow}`);
          }
          if (rendered) renderDirectChat(turn, req);
        });
        break;
      } catch (turnErr) {
        const m = String(turnErr?.message || turnErr);
        const isUnknownChan = /unknown channel|session\/open/i.test(m);
        const isTransient = isUnknownChan || /500|502|503|429|Pre-lock|queue|AbortError|timeout|ECONNRESET/i.test(m);
        if (isTransient && retry < 4) {
          console.log(`  [Turn #${t + 1} retry ${retry}/3] ${isUnknownChan ? 'Re-open /session/open...' : 'Miner momentarily busy'} — waiting 6s before retry...`);
          await sleep(6000);
          if (isUnknownChan) { try { await rt.open(channelId, key); } catch {} }
          continue;
        }
        messages.pop();
        if (/TARIFF_LIMIT|exceeds escrow|TURN_TOO_LARGE|context length|too many tokens|maximum context/i.test(m)) {
          console.log(`  -> Stopped at turn ${turnsOk}: ${m.slice(0, 120)}. Proceeding to settle!`);
          stopAll = true;
          break;
        }
        if (turnsOk >= 1) {
          console.log(`  -> Turn #${t + 1} failed after ${retry}x (${m.slice(0, 120)}), keeping ${turnsOk} verified turns — proceeding to settle!`);
          stopAll = true;
          break;
        }
        throw turnErr;
      }
    }
    if (stopAll || !receipt) break;

    const replyText = rendered
      ? renderDirectChat(receipt, req).content
      : new TextDecoder().decode(decodeTextTurnOutput(receipt.output));

    messages.push({ role: 'assistant', content: replyText });
    turnsOk++;
    totalGn = session.aggregateGn();
    lastTurnTokens = Math.ceil(Number(receipt.gN || 0) / 30);
    const payable = forceSettlePayable(rt.basePerTurn, turnsOk, totalGn, opened.pricePerGn);
    const pct = Number((payable * 100n) / maxFlop);
    console.log(`  Turn ${String(turnsOk).padStart(2, ' ')}/${opts.turns} OK | turn_Gn=${receipt.gN} | total_Gn=${totalGn} | tariff=${(Number(payable) / 1e18).toFixed(4)}/${opts.escrow} FLOP (${pct}%)`);

    if (pct >= 75) {
      console.log('  -> Cumulative tariff reached ~75%+ of escrow — proceeding to settle!');
      break;
    }
    const snapCap = opened.snapshotCap ?? 0n;
    const maxSafeBlk = opened.maxDuration ? (BigInt(opened.maxDuration) * 3n) / 4n : 1200n;
    const capBlocks = maxSafeBlk < 1200n ? maxSafeBlk : 1200n;
    if (snapCap > 0n && totalGn >= snapCap * capBlocks) {
      console.log(`  -> total_Gn (${totalGn}) reached optimal cap target (${snapCap}/block x ${capBlocks} blocks) — proceeding to settle!`);
      break;
    }
    await sleep(1500);
  }

  if (turnsOk === 0) {
    throw new Error('No turns succeeded before settlement');
  }

  // Tunggu sampai allowance kalibrasi on-chain (cap * dur) BENAR-BENAR >= totalGn!
  // PENTING: Jangan pernah panggil closeCooperative sebelum totalGn <= cap * dur,
  // kalau terlalu cepat blockchain akan menolak settle miner!
  console.log(`\nWaiting for finalized settlement allowance for ${turnsOk} turns (total_Gn=${totalGn})...`);
  let scanFrom;
  let lastLogAt = 0;
  for (;;) {
    let snap;
    try {
      snap = await rt.snapshot(channelId);
    } catch (wsErr) {
      console.log(`   [allowance] WS reconnect (${String(wsErr?.message || wsErr).slice(0, 60)}) — waiting 6s...`);
      await sleep(6000);
      continue;
    }
    const { block, channel } = snap;
    if (!channel || channel.state !== 'Open') throw new Error('Channel is no longer Open before settlement');
    const cap = channel.snapshotCap === null || channel.currentCap === null
      ? 0n : (channel.snapshotCap < channel.currentCap ? channel.snapshotCap : channel.currentCap);
    if (block > channel.openedAt + channel.maxDuration || (totalGn > 0n && (cap <= 0n || totalGn > cap * channel.maxDuration))) {
      throw new Error(`Miner calibration allowance (cap=${cap} * maxDur=${channel.maxDuration}) cannot cover total_Gn=${totalGn}`);
    }
    const elapsed = block > channel.authoredOpenedAt ? block - channel.authoredOpenedAt : 1n;
    const dur = elapsed < channel.maxDuration ? elapsed : channel.maxDuration;
    const allowance = cap * dur;
    if (totalGn <= allowance) {
      console.log(`   Allowance satisfied! (${allowance} >= ${totalGn} G_n at block ${block})`);
      scanFrom = block;
      break;
    }
    const now = Date.now();
    if (now - lastLogAt >= 15_000) {
      const needBlocks = cap > 0n ? (totalGn - allowance + cap - 1n) / cap : 0n;
      console.log(`   [allowance] ${allowance} / ${totalGn} G_n (cap=${cap}, ~${needBlocks} blocks remaining)...`);
      lastLogAt = now;
    }
    await sleep(6000);
  }

  // Refresh session auth challenge before /session/close (important after long multi-turn runs)
  try {
    await rt.info(channelId, key);
  } catch (reInfoErr) {
    console.log(`   Pre-close info refresh failed (${String(reInfoErr.message).slice(0, 80)}), continuing to close...`);
  }

  console.log('Closing & settling channel (cooperative close)...');
  let settlement;
  try {
    settlement = await session.closeCooperative(async (claim) => {
      // Kirim /session/close dan tampilkan status aslinya (tidak ditelan diam-diam!)
      let timer;
      try {
        const res = await Promise.race([
          rt.close(claim, key, scanFrom),
          new Promise((_, rej) => {
            timer = setTimeout(() => rej(new Error('cooperative close timeout 600s')), 600_000);
            timer.unref?.();
          }),
        ]);
        if (!res) throw new Error('miner has no cooperative submitter');
        return res;
      } catch (closeErr) {
        if (closeErr?.cause) {
          console.log(`   Close error detail: ${String(closeErr.cause?.message || closeErr.cause).slice(0, 200)}`);
        }
        throw closeErr;
      } finally {
        if (timer) clearTimeout(timer);
      }
    });
  } catch (coopErr) {
    console.log(`   Cooperative close failed (${String(coopErr.message).slice(0, 90)}), checking on-chain channel state...`);
    const snap = await rt.snapshot(channelId).catch(() => null);
    if (snap?.channel && snap.channel.state !== 'Open') {
      console.log(`   Channel is already ${snap.channel.state} on-chain!`);
      settlement = { txHash: '(settled-by-miner)' };
    } else {
      throw new Error('Cooperative close did not finalize within 600s — skipping force-settle (cooperative-only mode to avoid RequiredToplocEvidenceMissing & wasted gas)');
    }
  }

  return { channelId: u8aToHex(channelId), turnsOk, totalGn, settleTx: settlement.txHash };
  } catch (afterOpenErr) {
    afterOpenErr.channelOpened = true;
    throw afterOpenErr;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(opts.keystore)) {
    console.error(`Keystore not found: ${opts.keystore}`);
    process.exit(1);
  }

  let pass = process.env.FLOP_KPASS || '';
  if (!pass) {
    pass = await promptHidden(`Keystore password (${opts.keystore}): `);
  }

  await cryptoWaitReady();
  await cryptoReady();
  const kr = new Keyring({ type: 'ed25519' });
  const pair = kr.addFromJson(JSON.parse(fs.readFileSync(opts.keystore, 'utf8')));
  try {
    pair.decodePkcs8(pass);
  } catch (e) {
    console.error(`Failed to unlock keystore (${e.message}) — check your password.`);
    process.exit(1);
  }

  const address = pair.address;
  console.log(`SS58 Address   : ${address}`);
  console.log(`Target         : 1 channel · escrow ${opts.escrow} FLOP · max ${opts.turns} chained turns · max_tokens ${opts.maxTokens}`);

  // Cek pending channel
  try {
    const chRes = await fetchJson(`${READER}/api/compute-channels?agent=${address}`);
    const openRows = Array.isArray(chRes?.data) ? chRes.data.filter((c) => c.status === 'open') : [];
    const sixHoursAgo = Date.now() - 6 * 3600 * 1000;
    const recentPend = openRows.filter((c) => !c.updatedAt || Number(c.updatedAt) >= sixHoursAgo).length;
    const pend = openRows.length;
    if (recentPend >= 3) {
      console.error(`STOP: ${recentPend} recent (<6h) open pending channels detected (>= 3). Recover them first with recover.mjs.`);
      process.exit(1);
    }
    if (pend > 0) {
      console.log(`Note: ${pend} older open channel(s) awaiting expiry (will auto-refund after maxDuration). Proceeding...`);
    }
  } catch { /* lanjut jika reader sibuk */ }

  const api = await connectWithRetry();
  try {
    const mult = await api.query.transactionPayment.nextFeeMultiplier();
    const multNum = Number(BigInt(String(mult))) / 1e18;
    const balStart = await getFreeBalance(api, address);
    console.log(`Fee multiplier : ${multNum.toFixed(2)}x (ceiling ${opts.maxFee}x)`);
    console.log(`Start balance  : ${balStart.toFixed(4)} FLOP`);

    if (balStart < opts.escrow + 0.15) {
      console.error(`Balance ${balStart.toFixed(4)} FLOP is insufficient for ${opts.escrow} FLOP escrow + fee buffer.`);
      process.exit(1);
    }
    if (multNum > opts.maxFee) {
      console.error(`Fee multiplier ${multNum.toFixed(2)}x exceeds ceiling ${opts.maxFee}x. Wait or raise --max-fee.`);
      process.exit(1);
    }

    const miners = await discoverMiners(opts.escrow);
    if (!miners.length) throw new Error('No ready miners found with >= 2 free slots');

    let result = null;
    const candidates = opts.miner ? miners.filter((x) => x.miner === opts.miner) : miners.slice(0, 5);
  for (const target of candidates) {
      // Pre-flight HTTP ping ke endpoint miner (0 FLOP!) — langsung skip kalau 502/503/504/timeout
      try {
        const pingCtrl = new AbortController();
        const pt = setTimeout(() => pingCtrl.abort(), 6000);
        const pr = await fetch(target.endpoint, { method: 'GET', signal: pingCtrl.signal }).finally(() => clearTimeout(pt));
        if (pr.status >= 502 && pr.status <= 504) {
          console.log(`   Skip miner ${target.miner.slice(0, 14)}… (endpoint HTTP ${pr.status})`);
          continue;
        }
      } catch (pe) {
        console.log(`   Skip miner ${target.miner.slice(0, 14)}… (endpoint unreachable: ${String(pe.message).slice(0, 50)})`);
        continue;
      }
      console.log(`\nTrying miner   : ${target.miner.slice(0, 14)}… | load=${target.in_progress} | free=${target.capacity_free_slots} | minEscrow=${target.minEscrowFlop} | ${target.model}`);
      try {
        result = await runMultiTurnChannel(api, pair, target, opts);
        break;
      } catch (e) {
        const msg = String(e?.message || e);
        console.log(`   Failed on this miner: ${msg.slice(0, 200)}`);
        if (e?.channelOpened || /Channel dibuka|not ready|tidak kunjung/i.test(msg)) {
          console.error('STOP: Channel was already opened — stopping to avoid opening a second channel.');
          process.exit(1);
        }
      }
    }

    if (!result) throw new Error('All candidate miners failed before opening a channel');

    await sleep(6000);
    const balEnd = await getFreeBalance(api, address);
    let vou = null;
    try { vou = await fetchJson(`${READER}/api/accounts/${address}/vouchers`); } catch {}

    console.log('\n================ MULTI-TURN SUMMARY ================');
    console.log(`SS58 Address   : ${address}`);
    console.log(`Channel ID     : ${result.channelId}`);
    console.log(`Turns completed: ${result.turnsOk} chained turns`);
    console.log(`Total G_n      : ${result.totalGn}`);
    console.log(`Settle TX      : ${result.settleTx}`);
    console.log(`Balance        : ${balStart.toFixed(4)} -> ${balEnd.toFixed(4)} FLOP`);
    if (vou) {
      const units = (vou.streams || []).reduce((a, s) => a + Number(BigInt(s.totalUnits || 0)) / 1e18, 0);
      const mints = (vou.streams || []).reduce((a, s) => a + Number(s.mints || 0), 0);
      console.log(`Total Vouchers : ${units.toFixed(6)} units (${mints} mints)`);
    }
    console.log('======================================================');
  } finally {
    await api.disconnect().catch(() => {});
  }
}

main().catch((e) => { console.error('ERROR:', e?.message || e); process.exit(1); });