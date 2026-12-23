#!/usr/bin/env python3
"""FLOP testnet farm supervisor (24/7 orchestration).

Drives this repo's spend_multiturn.mjs / claim_async.mjs workers with
the recipe defaults: ~30k-token repeat prompt, adaptive 8-8 turns
(FLOP_MIN_TURNS-FLOP_TURNS), max_tokens 8
(+ /no_think in the prompt), adaptive escrow tiers
0.69 -> 0.96 -> 1.18 FLOP (lowest tier with a gate-passing miner
wins per new channel), up to 3 parallel
workers, a 5 FLOP balance reserve that is never spent, and a faucet
refill claim immediately after each settle. Miners are picked per
worker (minEscrow <= escrow and allowance cap sufficient for the
~8.67M Gn target with close margin) so workers do not pile onto one
miner. Each worker has its own write-ahead journal
(~/.flop/journal-wN.json); opens are staggered until the journal is
confirmed so account nonces never race. Claims run one at a time,
and reserve/retry claims re-check the balance inside the claim lock
so a stale queued claim never fires after another worker's claim
already restored the reserve.

Configuration is via environment variables — fill in your own:
  FLOP_ADDRESS           (required) your testnet SS58 address
  FLOP_REPO_DIR          repo checkout dir (default: this file's dir)
  FLOP_SUPERVISOR_DIR    state/log/segment/lock dir
                         (default: ~/.flop-supervisor)
  FLOP_HOME              journals/passphrase dir (default: ~/.flop)
  FLOP_PASSPHRASE_FILE   passphrase file read locally, passed to
                         children via stdin only
                         (default: $FLOP_HOME/passphrase)
  FLOP_ESCROW_TIERS      comma-separated adaptive escrow tiers,
                         ascending (default: 0.69,0.96,1.18). Each
                         new channel uses the lowest tier that has a
                         miner passing the full gate (minEscrow <=
                         tier, free slots, maxDuration >= 1800 (adaptive:
                         1800 allowed only when the allowance formula
                         passes with the same 650-block close margin),
                         floor(cap/32)*(maxDuration-650) >= targetGn).
                         Escrow is fully distributed at settle
                         (voucher to agent, remainder to miner/fees),
                         so a lower tier is better margin for the
                         same voucher.
  FLOP_ESCROW            legacy single escrow tier; honored as a
                         one-tier list when set explicitly and
                         FLOP_ESCROW_TIERS is unset
  FLOP_MAX_PARALLEL      parallel workers (default: 3)
  FLOP_RESERVE           untouchable balance reserve (default: 5.0)
  FLOP_TURNS             maximum turns per channel (default: 8)
  FLOP_MIN_TURNS         minimum turns the miner gate/offer filter
                         require (default: 8). With FLOP_TURNS=16 a
                         fast miner runs up to 16 turns while a slow
                         miner brakes at ~8 and settles safely.
Individual paths can also be overridden: FLOP_FARM_LOG,
FLOP_SUPERVISOR_LOG, FLOP_SEGMENT_DIR, FLOP_SUPERVISOR_STATE,
FLOP_SUPERVISOR_METRICS, FLOP_SUPERVISOR_LOCK.

Testnet only. The passphrase never leaves this machine: it is read
from your local file and fed to child processes over stdin.
"""
import json, os, re, subprocess, threading, time, urllib.request
try:
    import fcntl  # POSIX only; supervisor lock needs it
except ImportError:  # Windows: no fcntl, main() refuses with a clear message
    fcntl = None
from datetime import datetime, timezone

HOME = os.path.expanduser("~")
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
def _env(name, default):
    return os.path.expanduser(os.environ.get(name) or default)
REPO = _env("FLOP_REPO_DIR", BASE_DIR)
SUP_DIR = _env("FLOP_SUPERVISOR_DIR", f"{HOME}/.flop-supervisor")
FLOP_DIR = _env("FLOP_HOME", f"{HOME}/.flop")
LOG = _env("FLOP_FARM_LOG", f"{SUP_DIR}/farm.log")
SLOG = _env("FLOP_SUPERVISOR_LOG", f"{SUP_DIR}/supervisor.log")
SEG = _env("FLOP_SEGMENT_DIR", f"{SUP_DIR}/segments")
STATE = _env("FLOP_SUPERVISOR_STATE", f"{SUP_DIR}/supervisor-state.json")
METRICS = _env("FLOP_SUPERVISOR_METRICS", f"{SUP_DIR}/metrics.jsonl")
LOCK = _env("FLOP_SUPERVISOR_LOCK", f"{SUP_DIR}/supervisor.lock")
PASSPHRASE_FILE = _env("FLOP_PASSPHRASE_FILE", f"{FLOP_DIR}/passphrase")
ADDR = os.environ.get("FLOP_ADDRESS", "").strip()  # required, your own
RESERVE = float(os.environ.get("FLOP_RESERVE", "5.0"))
MAX_PARALLEL = int(os.environ.get("FLOP_MAX_PARALLEL", "3"))
def parse_escrow_tiers_env(env):
    """Adaptive escrow tiers: each new channel uses the lowest tier
    with a miner passing the full gate, so cheap miners are used at
    0.69 when they exist and the farm only pays 0.96/1.18 escrow
    when the market forces it (escrow is fully distributed at
    settle, so lower tier = better margin, same voucher).
    FLOP_ESCROW_TIERS wins; legacy FLOP_ESCROW explicit = one tier.
    Invalid values refuse to start."""
    def _one(raw, name):
        try:
            value = float(str(raw).strip())
        except ValueError:
            raise SystemExit(f"{name} harus angka FLOP positif, dapat: {raw!r}")
        if not 0 < value <= 10:
            raise SystemExit(f"{name} harus >0 dan <=10 FLOP, dapat: {raw!r}")
        return value
    raw_tiers = env.get("FLOP_ESCROW_TIERS")
    if raw_tiers is not None and str(raw_tiers).strip() != "":
        parts = str(raw_tiers).split(",")
        if len(parts) > 6 or any(part.strip() == "" for part in parts):
            raise SystemExit(
                f"FLOP_ESCROW_TIERS harus 1-6 angka terurut naik dipisah koma, dapat: {raw_tiers!r}")
        tiers = tuple(_one(part, "FLOP_ESCROW_TIERS") for part in parts)
        if any(b <= a for a, b in zip(tiers, tiers[1:])):
            raise SystemExit(
                f"FLOP_ESCROW_TIERS harus terurut naik tanpa duplikat, dapat: {raw_tiers!r}")
        return tiers
    raw_single = env.get("FLOP_ESCROW")
    if raw_single is not None and str(raw_single).strip() != "":
        return (_one(raw_single, "FLOP_ESCROW"),)
    return (0.69, 0.96, 1.18)

ESCROW_TIERS = parse_escrow_tiers_env(os.environ)
ESCROW = ESCROW_TIERS[0]  # lowest tier: defaults + claim gate cost

OPEN_FEE_EST = 1.17  # observed open fee ~1.16-1.17 FLOP (fee multiplier ~100x)
def channel_cost(escrow):
    # One channel costs escrow + open fee (escrow 0.69 -> ~1.86).
    return float(escrow) + OPEN_FEE_EST
def parse_turns_env(env):
    """Adaptive turns: FLOP_TURNS is the ceiling, FLOP_MIN_TURNS the
    floor (miner gate + offer filter). Defaults keep the proven fixed
    8-turn recipe; FLOP_TURNS=16 lets fast miners run longer while
    slow miners brake at the floor. Invalid values refuse to start."""
    def _parse(name, default):
        raw = env.get(name)
        if raw is None or str(raw).strip() == "":
            return default
        try:
            value = int(str(raw).strip())
        except ValueError:
            raise SystemExit(f"{name} harus integer 1..40, dapat: {raw!r}")
        if str(value) != str(raw).strip() or not 1 <= value <= 40:
            raise SystemExit(f"{name} harus integer 1..40, dapat: {raw!r}")
        return value
    max_turns = _parse("FLOP_TURNS", 8)
    min_turns = _parse("FLOP_MIN_TURNS", 8)
    if min_turns > max_turns:
        raise SystemExit(
            f"FLOP_MIN_TURNS ({min_turns}) tidak boleh > FLOP_TURNS ({max_turns})")
    return max_turns, min_turns

TURNS, MIN_TURNS = parse_turns_env(os.environ)
# Prompt 31k proven 2026-12-23: Gn/turn 1,145,044 (+5.6% vs 30k),
# no context error. Env override keeps older recipes reproducible.
PROMPT_TOKENS = int(os.environ.get("FLOP_PROMPT_TOKENS", "31000"))
GN_PER_TURN = 1_145_044 if PROMPT_TOKENS >= 31000 else 1_083_958
# Miner gate target is the MINIMUM turn count, never the ceiling, so
# slow miners are not rejected before the brake can settle them.
GN_TARGET = MIN_TURNS * GN_PER_TURN
SPEND_ARGS = ["--escrow", str(ESCROW), "--turns", str(TURNS),
              "--min-turns", str(MIN_TURNS), "--max-tokens", "8",
              "--max-fee", "105", "--safe-blocks", "1750",
              "--prompt-tokens", str(PROMPT_TOKENS), "--repeat-prompt",
              "--max-duration", "2400", "--min-duration", "1200",
              "--max-parallel", str(MAX_PARALLEL),
              "--target-gn", str(GN_TARGET), "--close-margin-blocks", "650"]
CLOSE_MARGIN_BLOCKS = 650  # allowance must land before this window
MIN_CHANNEL_DURATION = 1200  # 1200 ok only if allowance formula passes (cap>=~533k at 31k prompt)

state_lock = threading.RLock()  # RLock: save/load re-enter under callers holding it
claim_lock = threading.Lock()
open_lock = threading.Lock()  # stagger opens (account nonce)
log_lock = threading.Lock()
miner_cache_lock = threading.Lock()
_miner_cache = {"at": 0.0, "rows": None}

def now(): return datetime.now(timezone.utc).isoformat()
def log(msg):
    line = f"[{now()}] {msg}"
    with log_lock:
        print(line, flush=True)
        os.makedirs(os.path.dirname(SLOG) or ".", exist_ok=True)
        with open(SLOG, "a") as f: f.write(line + "\n")

def _read_state_file(path):
    with open(path) as f:
        st = json.load(f)
    if not isinstance(st, dict):
        raise ValueError("state is not a JSON object")
    return st
def load_state():
    """Baca state di bawah state_lock. File belum ada -> {} (start baru).
    File korup/0-byte TIDAK diam-diam jadi {} (itu mereset
    lastVoucherTotal/maxParallel/stopUntil): coba backup .bak terakhir
    yang valid; bila backup juga rusak, file korup dikarantina sebagai
    bukti dan state dimulai dari default env dengan log keras, supaya
    supervisor tidak crash-loop tanpa jalan keluar."""
    with state_lock:
        try:
            return _read_state_file(STATE)
        except FileNotFoundError:
            return {}
        except Exception as e:
            log(f"WARNING supervisor state korup ({e!r}); coba backup {STATE}.bak")
            try:
                st = _read_state_file(STATE + ".bak")
                log("supervisor state dipulihkan dari backup .bak")
                return st
            except Exception as e2:
                quarantine = f"{STATE}.corrupt-{int(time.time())}"
                try: os.replace(STATE, quarantine)
                except Exception: quarantine = "(gagal karantina)"
                log(f"WARNING state+backup korup ({e2!r}); dikarantina ke {quarantine}, "
                    "mulai dari default env (maxParallel/escrow dari env, voucher total dari 0)")
                return {"maxParallel": MAX_PARALLEL, "escrow": ESCROW,
                        "lastVoucherTotal": 0}
def save_state(st):
    """Tulis atomik: tmp ditutup+flush+fsync SEBELUM os.replace, dan
    state valid sebelumnya disalin ke .bak untuk pemulihan load_state."""
    with state_lock:
        os.makedirs(os.path.dirname(STATE) or ".", exist_ok=True)
        try:
            prev = _read_state_file(STATE)
            with open(STATE + ".bak", "w") as f:
                json.dump(prev, f, indent=1); f.flush(); os.fsync(f.fileno())
        except Exception:
            pass  # belum ada state valid sebelumnya
        tmp = STATE + ".tmp"
        with open(tmp, "w") as f:
            json.dump(st, f, indent=1); f.flush(); os.fsync(f.fileno())
        os.replace(tmp, STATE)
def metric(rec):
    rec["at"] = now()
    with log_lock:
        os.makedirs(os.path.dirname(METRICS) or ".", exist_ok=True)
        with open(METRICS, "a") as f: f.write(json.dumps(rec) + "\n")

def journal_path(slot): return f"{FLOP_DIR}/journal-w{slot}.json"
def journal_pending(slot):
    # slot 0 juga menghormati journal lama open-journal.json
    paths = [journal_path(slot)] + ([f"{FLOP_DIR}/open-journal.json"] if slot == 0 else [])
    for p in paths:
        try:
            with open(p) as f:
                j = json.load(f)
            if j.get("state") not in ("dead", "settled", "retired-cap0") and j.get("txHash"):
                return p
        except FileNotFoundError:
            continue
        except Exception:
            # Journal ada tapi tidak terbaca: outcome open belum terbukti,
            # fail-closed anggap pending (resume akan rekonsiliasi/stop),
            # jangan buka escrow kedua.
            return p
    return None

def external_process(script, needle=None):
    """PID proses script yang BUKAN child supervisor ini (orphan dari
    supervisor sebelumnya yang direstart). Restart supervisor tidak
    membunuh child spend/claim (kill PID supervisor saja); tanpa guard
    ini supervisor baru akan resume journal yang sama secara dobel
    sementara orphan masih allowance/close (observed 2026-12-22)."""
    if not os.path.isdir("/proc"):
        return None  # macOS/non-Linux: tidak ada /proc, guard eksternal nonaktif
    me = os.getpid()
    for name in os.listdir("/proc"):
        if not name.isdigit() or int(name) == me:
            continue
        try:
            with open(f"/proc/{name}/cmdline", "rb") as f:
                cmd = f.read().replace(b"\0", b" ").decode(errors="replace")
            if script not in cmd or (needle and needle not in cmd):
                continue
            with open(f"/proc/{name}/stat") as f:
                stat = f.read().rsplit(") ", 1)[-1].split()
            if int(stat[1]) == me:  # child sendiri
                continue
            return int(name)
        except Exception:
            continue
    return None

def run_segment(kind, cmd, timeout):
    os.makedirs(SEG, exist_ok=True)
    seg = f"{SEG}/{kind}-{int(time.time()*1000)}.log"
    log(f"run {kind}: {' '.join(cmd)}")
    with open(PASSPHRASE_FILE, "rb") as pw, open(seg, "wb") as out:
        env = {**os.environ, "FLOP_PASSPHRASE_STDIN": "1"}
        try:
            p = subprocess.run(cmd, cwd=REPO, stdin=pw, stdout=out,
                               stderr=subprocess.STDOUT, env=env, timeout=timeout)
            ec = p.returncode
        except subprocess.TimeoutExpired:
            ec = 124
    with open(seg, errors="replace") as f: text = f.read()
    with log_lock:
        os.makedirs(os.path.dirname(LOG) or ".", exist_ok=True)
        with open(LOG, "a") as f:
            f.write(f"=== supervisor {kind} {now()} exit={ec} ===\n{text}\n")
    log(f"{kind} exit={ec}")
    return ec, text

def balance():
    # ADDR lewat argv, bukan interpolasi string ke kode JS.
    js = ("import('@polkadot/api').then(async({ApiPromise,HttpProvider})=>{"
          "const api=await ApiPromise.create({provider:new HttpProvider('https://testnet.flop.network')});"
          "try{const a=await api.query.system.account(process.argv[1]);"
          "console.log(Number(BigInt(a.data.free.toString()))/1e18)}"
          "finally{await api.disconnect().catch(()=>{});process.exit(0)}})"
          ".catch(()=>process.exit(1))")
    try:
        r = subprocess.run(["node", "-e", js, ADDR], cwd=REPO, capture_output=True, text=True, timeout=60)
        return float(r.stdout.strip().splitlines()[-1])
    except Exception as e:
        log(f"balance check failed: {e}"); return None

def parse_spend(text):
    turns = re.findall(r"Turn\s+(\d+)/\d+ OK \| turn_Gn=(\d+) \| total_Gn=(\d+)", text)
    cap = re.search(r"phase=open .*snapshotCap=(\d+)", text)
    vouch = re.search(r"Total Vouchers : ([\d.]+) units \((\d+) mints\)", text)
    bal = re.search(r"Balance\s+: ([\d.]+) -> ([\d.]+) FLOP", text)
    settle = re.search(r"Settle TX\s+: (0x[0-9a-f]+)", text)
    chan = re.search(r"Channel ID\s+: (0x[0-9a-f]+)", text)
    return {
        "turnsOk": int(turns[-1][0]) if turns else 0,
        "turnGn": [int(t[1]) for t in turns],
        "totalGn": int(turns[-1][2]) if turns else 0,
        "snapshotCap": int(cap.group(1)) if cap else None,
        "voucherTotal": float(vouch.group(1)) if vouch else None,
        "mints": int(vouch.group(2)) if vouch else None,
        "balanceBefore": float(bal.group(1)) if bal else None,
        "balanceAfter": float(bal.group(2)) if bal else None,
        "settleTx": settle.group(1) if settle else None,
        "channelId": chan.group(1) if chan else None,
        "pendingStop": "open channels exceeds maxParallel" in text,
        "closeFailed": "Cooperative close" in text and "failed" in text.lower(),
        "allowanceImpossible": "cannot cover total_Gn" in text,
        "allMinersFailed": "All candidate miners failed" in text,
        "noMiners": "No ready miners" in text,
    }

def claim_state_pending(path=None):
    """Receipt pending tersimpan = kewajiban resume, bukan claim baru.
    Terdampar 2026-12-23: proses claim mati kena restart runtime,
    receipt masih pending, claimRetry false, gate retry skip karena
    saldo cukup -> refill tidak pernah resume sendiri. Deteksi dari
    claim-state: receipt valid, belum finalized, alamat cocok."""
    try:
        with open(path or f"{FLOP_DIR}/claim-state.json") as f:
            st = json.load(f)
        if st.get("finalized"):
            return False
        if st.get("address") and ADDR and st["address"] != ADDR:
            return False
        return bool(re.fullmatch(r"0x[0-9a-f]{32}", str(st.get("receipt") or "")))
    except Exception:
        return False

def claim_gate_decision(reason, bal, escrow, pending=False):
    """Keputusan murni boleh/tidaknya sesi claim jalan.

    Jalur "settle" (resep: settle langsung claim) selalu jalan.
    Jalur "reserve"/"retry" hanya jalan bila saldo TERBUKTI di bawah
    gate reserve+cost saat gilirannya tiba: worker bisa antre lama di
    claim_lock berdasarkan saldo lama, dan claim worker lain mungkin
    sudah menaikkan saldo (observed 2026-12-22: saldo 2,8195 -> claim
    sukses 12,8195, worker antre tetap menembak claim kedua sehingga
    paralel 3 tidak terisi). Saldo tak terbaca = jangan claim buta;
    worker loop akan menilai ulang reserve gate-nya sendiri.
    """
    if pending:
        return "run"  # receipt pending wajib di-resume walau saldo cukup
    if reason == "settle":
        return "run"
    if bal is None:
        return "skip_unknown"
    if bal - channel_cost(escrow) >= RESERVE:
        return "skip_sufficient"
    return "run"

def claim_now(reason):
    """Settle langsung claim: satu sesi 40 tries; gagal -> antre retry."""
    with claim_lock:
        st = load_state()
        if time.time() < st.get("claimPauseUntil", 0):
            log(f"claim ({reason}) skip: ip budget pause"); return False
        pending = claim_state_pending()
        if pending:
            log(f"claim ({reason}): receipt pending terdeteksi, resume wajib")
        if reason != "settle":
            # Re-check saldo DI DALAM claim_lock: keputusan need_claim
            # worker dibuat sebelum antre, bisa basi oleh claim sukses
            # worker lain. Bila saldo sudah cukup, batalkan claim dan
            # biarkan worker lanjut buka channel (return True supaya
            # tidak kena sleep 300 di jalur need_claim).
            escrow = ESCROW_TIERS[0]  # claim gate: biaya tier terendah, konsisten
            bal = balance()
            decision = claim_gate_decision(reason, bal, escrow, pending=pending)
            if decision == "skip_sufficient":
                log(f"claim ({reason}) skip: balance={bal:.4f} >= reserve {RESERVE}"
                    f"+cost {channel_cost(escrow):.2f} (escrow {escrow}); lanjut buka channel")
                if not pending:
                    with state_lock:
                        st = load_state(); st["claimRetry"] = False; save_state(st)
                return True
            if decision == "skip_unknown":
                log(f"claim ({reason}) skip: balance tidak terbaca, tidak claim buta")
                return False
        ext = external_process("claim_async.mjs")
        if ext:
            log(f"claim ({reason}) skip: claim eksternal pid={ext} masih jalan"); return False
        ec, text = run_segment("claim", ["node", "claim_async.mjs", "--tries", "40"], timeout=1500)
        ok = "CLAIM SUCCEEDED" in text
        m = re.search(r"CLAIM SUCCEEDED! \+([\d.]+) FLOP", text)
        metric({"kind": "claim", "ok": ok, "reason": reason,
                "amount": float(m.group(1)) if m else None,
                "ipBudget": "ip_daily_budget" in text, "exit": ec})
        with state_lock:
            st = load_state()
            if ok: st["claimsOk"] = st.get("claimsOk", 0) + 1; st["claimRetry"] = False
            elif "ip_daily_budget" in text:
                st["claimPauseUntil"] = time.time() + 6 * 3600; st["claimRetry"] = False
                log("claim ip_daily_budget: pause 6 jam")
            else: st["claimRetry"] = True
            save_state(st)
        log(f"claim ({reason}) ok={ok}")
        return ok

def claim_retry_loop():
    last = 0.0
    while True:
        st = load_state()
        pending = claim_state_pending()
        due = (pending or st.get("claimRetry")) and \
            time.time() >= st.get("claimPauseUntil", 0) and \
            time.time() - last >= 300
        if due:
            last = time.time()
            claim_now("pending" if pending else "retry")
            last = time.time()
        time.sleep(60)


def _model_params_b(model):
    """Model size in billions from a directory model string
    ('qwen/qwen3-14b' -> 14.0); 0 when unknown."""
    import re
    m = re.search(r"(\d+(?:\.\d+)?)\s*b\b", str(model or ""), re.I)
    return float(m.group(1)) if m else 0.0


def miner_passes_gate(m, tier, banned=()):
    """Gate penuh satu miner untuk satu tier escrow: ready, slot
    bebas, tidak diban, minEscrow <= tier, window maxDuration >= 1800
    (adaptif: 1800 hanya lolos bila formula allowance di bawah lolos
    dengan margin tutup 650 yang sama; 1200 tetap ditolak),
    dan allowance cap cukup: floor(cap_gflops/32) * (maxDuration-650)
    >= targetGn min-turn. Miner murah window pendek TIDAK lolos,
    jadi tidak memicu tier rendah yang channel-nya expire."""
    try:
        if not m.get("ready") or m.get("gasPaused"):
            return False
        if m.get("capacity_free_slots", 0) < 2 or m.get("waiting", 0) != 0:
            return False
        if str(m.get("miner", "")).lower() in banned:
            return False
        if float(m.get("minEscrowFlop", 9)) > tier:
            return False
        max_dur = int(m.get("maxDurationSeconds", 0))
        if max_dur < MIN_CHANNEL_DURATION:
            return False
        # Directory maxTurns below the recipe floor can never run the
        # minimum turns; counting it would trigger a low tier whose
        # channel cannot open (forceOpenPlan rejects it pre-open).
        max_turns = m.get("maxTurns")
        if max_turns is not None and int(max_turns) < MIN_TURNS:
            return False
        # Recipe requests at most 2400s even from a 3600 miner.
        eff_dur = min(max_dur, 2400)
        return (int(m.get("cap_gflops") or 0) // 32) * (eff_dur - CLOSE_MARGIN_BLOCKS) >= GN_TARGET
    except Exception:
        return False

def select_escrow_tier(miners, tiers, banned=()):
    """Tier terendah yang punya miner lolos gate penuh.
    Return (tier, pool_terurut_cap, tier_lebih_rendah_yang_dilewati).
    Tidak ada yang lolos -> (None, [], semua tier): tunggu pasar.
    Offer live diverifikasi spend sebelum escrow lock; bila offer
    gagal, retry berikutnya mengevaluasi ulang pasar/tier dari awal,
    tidak terkunci tier tinggi."""
    skipped = []
    for tier in tiers:
        pool = [m for m in miners if miner_passes_gate(m, tier, banned)]
        if pool:
            # Fewer turns to target Gn first: Gn/turn scales with
            # model size (14b 1,083,958 vs 8b 649,706 observed), and
            # every extra turn is another ack that can truncate the
            # channel. Cap breaks ties within a model class.
            pool.sort(key=lambda m: (-_model_params_b(m.get("model")),
                                     -(m.get("cap_gflops") or 0),
                                     -m.get("maxDurationSeconds", 0)))
            return tier, pool, skipped
        skipped.append(tier)
    return None, [], skipped

def next_tier_offset(offset, tiers):
    """Offer-failure tier escalation: a gate-passing pool whose miners
    have no live signed offer (observed 2026-12-23: 2 miners at tier
    0.69, both offerless, while 20 miners passed at 1.18) must not
    trap the worker retrying the lowest tier forever. Each pre-open
    offer failure moves one tier up; after the top tier it wraps back
    to the lowest so a recovered cheap market is used again."""
    if not tiers:
        return 0
    return offset + 1 if offset + 1 < len(tiers) else 0

def _enrich_miner_caps(rows):
    """Directory schema 2026-12-23 dropped cap_gflops from every row
    (463 miners, cheap 2400/3600 rows included), so the cap gate
    rejected the whole market. Enrich gate candidates from on-chain
    hwCalibration.benchmarkBurstCaps via lib/miner_caps.mjs
    (read-only, no passphrase). Failure keeps the raw rows: the gate
    then waits instead of guessing a cap."""
    try:
        needs = any(
            m.get("cap_gflops") is None and m.get("ready")
            and not m.get("gasPaused")
            and m.get("capacity_free_slots", 0) >= 2
            and m.get("waiting", 0) == 0
            and int(m.get("maxDurationSeconds", 0)) >= MIN_CHANNEL_DURATION
            and float(m.get("minEscrowFlop", 9)) <= ESCROW_TIERS[-1]
            for m in rows)
        if not needs:
            return rows
        payload = json.dumps({"rows": rows, "maxEscrow": ESCROW_TIERS[-1],
                              "minDuration": MIN_CHANNEL_DURATION})
        r = subprocess.run(["node", "lib/miner_caps.mjs"], cwd=REPO,
                           input=payload, capture_output=True, text=True,
                           timeout=90)
        if r.returncode == 0 and r.stdout.strip():
            enriched = json.loads(r.stdout)
            if isinstance(enriched, list) and enriched:
                return enriched
    except Exception:
        pass
    return rows

def fetch_miners():
    # urllib berulang kena IncompleteRead dari flopmesh (teramati
    # 2026-12-22 tiap run watchdog) sehingga gate supervisor selalu
    # gagal dan miner tidak ter-pin. curl membaca respons yang sama
    # dengan utuh; urllib tetap jadi fallback. Cached 60s under a
    # lock: 5 workers gate-checking at once must not spawn 5 chain
    # cap enrichments for the same directory snapshot. ?all=1 matters:
    # the bare endpoint returned only an 86-miner subset (lowest
    # minEscrow 2.8) while ?all=1 returned 830 rows / 533 ready
    # including gate-passing miners at escrow 0.10-1.18 (2026-12-23).
    with miner_cache_lock:
        if _miner_cache["rows"] is not None and time.time() - _miner_cache["at"] < 60:
            return _miner_cache["rows"]
        rows = None
        try:
            r = subprocess.run(["curl", "-sS", "-m", "25", "--retry", "2",
                                "-H", "user-agent: flop-supervisor/1.0",
                                "https://flopmesh.com/api/miners?all=1"],
                               capture_output=True, text=True, timeout=60)
            if r.returncode == 0 and r.stdout.strip():
                rows = json.loads(r.stdout).get("data", [])
        except Exception:
            pass
        if rows is None:
            req = urllib.request.Request("https://flopmesh.com/api/miners?all=1",
                headers={"user-agent": "flop-supervisor/1.0"})
            rows = json.load(urllib.request.urlopen(req, timeout=20)).get("data", [])
        rows = _enrich_miner_caps(rows)
        _miner_cache.update({"at": time.time(), "rows": rows})
        return rows

def spend_args(escrow=None, max_turns=None, min_turns=None):
    if escrow is None:
        escrow = ESCROW_TIERS[0]
    max_turns = TURNS if max_turns is None else max_turns
    min_turns = MIN_TURNS if min_turns is None else min_turns
    return ["--escrow", str(escrow), "--turns", str(max_turns),
            "--min-turns", str(min_turns), "--max-tokens", "8",
            "--max-fee", "105", "--safe-blocks", "1750",
            "--prompt-tokens", str(PROMPT_TOKENS), "--repeat-prompt",
            "--max-duration", "2400", "--min-duration", "1200",
              "--max-parallel", str(MAX_PARALLEL),
            "--target-gn", str(min_turns * GN_PER_TURN),
            "--close-margin-blocks", "650"]
def journal_escrow(slot):
    """Escrow channel berjalan/resume dari jurnalnya sendiri; tier
    adaptif hanya untuk channel BARU, tidak mengubah yang berjalan."""
    try:
        with open(journal_path(slot)) as f:
            return float(json.load(f)["escrow"])
    except Exception:
        return ESCROW_TIERS[0]

def spend_cmd(slot, miner=None, escrow=None):
    if escrow is None:
        escrow = journal_escrow(slot)
    cmd = ["node", "spend_multiturn.mjs", *spend_args(escrow), "--slot", str(slot), "--journal", journal_path(slot)]
    if miner: cmd += ["--miner", miner]
    return cmd

def worker(slot):
    attempt = 0
    tier_offset = 0  # offer-failure escalation, see next_tier_offset
    while True:
        attempt += 1
        try:
            st = load_state()
            if slot >= int(st.get("maxParallel", 1)):
                time.sleep(60); continue
            ext = external_process("spend_multiturn.mjs", journal_path(slot))
            if ext:
                log(f"w{slot} spend eksternal pid={ext} masih jalan (orphan supervisor lama); tunggu, tidak resume dobel")
                time.sleep(30); continue
            pending = journal_pending(slot)
            # Circuit breaker pauses NEW opens only; a journal-proven
            # channel must keep resuming or it expires unsettled
            # (observed 2026-12-22 w2 blocked behind stopUntil).
            if not pending and time.time() < st.get("stopUntil", 0):
                time.sleep(300); continue
            if pending:
                # Resume close segera; journal lama slot0 tanpa --journal custom
                cmd = spend_cmd(slot) if pending == journal_path(slot) else \
                    ["node", "spend_multiturn.mjs", *spend_args()]
                ec, text = run_segment(f"resume-w{slot}", cmd, timeout=3600)
                r = parse_spend(text); r.update({"kind": "resume", "slot": slot, "exit": ec})
                settled = bool(r["settleTx"]) and ec == 0
                with state_lock:
                    st = load_state()
                    if settled and r["voucherTotal"] is not None:
                        r["voucherThisChannel"] = round(r["voucherTotal"] - st.get("lastVoucherTotal", 0), 6)
                        st["lastVoucherTotal"] = r["voucherTotal"]
                        st["channelsSettled"] = st.get("channelsSettled", 0) + 1
                        st["consecFail"] = 0
                    save_state(st)
                metric(r)
                if settled:
                    log(f"w{slot} resume settle Gn={r['totalGn']} voucherTotal={r['voucherTotal']}")
                    claim_now("settle")
                    continue
                if r["allowanceImpossible"]:
                    log(f"w{slot} channel expired allowance impossible: clear journal")
                    run_segment(f"clear-w{slot}", cmd + ["--clear-pending", "--dry-run"], timeout=300)
                    with state_lock:
                        st = load_state()
                        st["channelsFailed"] = st.get("channelsFailed", 0) + 1
                        st["consecFail"] = st.get("consecFail", 0) + 1
                        if st["consecFail"] >= 2:
                            st["stopUntil"] = time.time() + 3600; st["consecFail"] = 0
                            log("circuit breaker: pause opens 1 jam")
                        save_state(st)
                    continue
                log(f"w{slot} resume belum settle, retry 60s")
                time.sleep(60); continue
            # Escrow adaptif: tier terendah yang punya miner lolos
            # gate penuh. Offer gagal pre-open menaikkan tier satu
            # tingkat per retry (pool murah tanpa signed offer tidak
            # boleh menjebak worker), lalu wrap ke tier terendah.
            escrow = ESCROW_TIERS[0]
            chosen_miner = None
            try:
                data = fetch_miners()
                try:
                    with open(f"{FLOP_DIR}/miner-bans.json") as bf: bans = json.load(bf)
                except Exception:
                    bans = {}
                now_ms = time.time() * 1000
                banned = {k.lower() for k, v in bans.items()
                          if isinstance(v, (int, float)) and v > now_ms}
                tier, pool, skipped = select_escrow_tier(data, ESCROW_TIERS[tier_offset:], banned)
                ready = [m for m in data if m.get("ready") and not m.get("gasPaused")]
                lowest = min((float(m.get("minEscrowFlop", 9)) for m in ready), default=None)
                if tier is None:
                    log(f"w{slot} tidak ada miner lolos gate di tier {list(ESCROW_TIERS)} "
                        f"(minEscrow terendah={lowest}); tunggu 10m")
                    metric({"kind": "miner-gate", "escrowTiers": list(ESCROW_TIERS),
                            "lowestMinEscrow": lowest, "ready": len(ready)})
                    time.sleep(600); continue
                escrow = tier
                pick = pool[(slot + attempt) % len(pool)]
                chosen_miner = pick.get("miner")
                skip_note = (f"tier {skipped} dilewati: 0 miner lolos gate; "
                             if skipped else "")
                log(f"w{slot} escrow tier {escrow} dipilih; {skip_note}"
                    f"miner {pick.get('endpoint')} minEscrow={pick.get('minEscrowFlop')} "
                    f"cap={pick.get('cap_gflops')} maxDur={pick.get('maxDurationSeconds')} "
                    f"({len(pool)} miner lolos gate tier {escrow})")
            except Exception as e:
                # Pasar tak terbaca: coba tier terendah tanpa pin miner;
                # filter spend tetap enforce minEscrow/offer sebelum lock.
                log(f"w{slot} miner gate check gagal ({e}); coba tier terendah {escrow} via filter spend")
            # Reserve gate + stagger open
            with open_lock:
                bal = balance()
                if bal is None:
                    time.sleep(120); continue
                cost = channel_cost(escrow)
                if bal - cost < RESERVE:
                    log(f"w{slot} reserve gate: balance={bal:.4f} < reserve {RESERVE}+cost {cost:.2f} (escrow {escrow}); claim dulu")
                    need_claim = True
                else:
                    need_claim = False
                    log(f"w{slot} open channel balance={bal:.4f} reserve={RESERVE}")
                    # Jalankan spend di thread ini tapi lepas open_lock setelah
                    # journal confirmed terdeteksi oleh monitor thread.
                    proc_holder = {}
                    def run_spend():
                        proc_holder["res"] = run_segment(f"spend-w{slot}", spend_cmd(slot, chosen_miner, escrow), timeout=5400)
                    t = threading.Thread(target=run_spend, daemon=True); t.start()
                    # Tunggu journal confirmed / proses selesai sebelum open
                    # berikutnya, tanpa batas waktu: melepas lock saat open
                    # outcome belum terbukti melanggar invariant nonce
                    # (observed 2026-12-22, open unknown >240s).
                    while True:
                        if not t.is_alive(): break
                        try:
                            with open(journal_path(slot)) as jf: j = json.load(jf)
                            if j.get("state") == "confirmed" and j.get("channelId"):
                                log(f"w{slot} channel open {j['channelId']} miner={j.get('endpoint')} "
                                    f"escrow={j.get('escrow')} balance={bal:.4f}")
                                metric({"kind": "channel-open", "slot": slot,
                                        "channelId": j["channelId"], "miner": j.get("miner"),
                                        "endpoint": j.get("endpoint"), "escrow": j.get("escrow"),
                                        "balance": round(bal, 4)})
                                break
                        except Exception: pass
                        time.sleep(5)
            if need_claim:
                if not claim_now("reserve"):
                    time.sleep(300)
                continue
            t.join()
            ec, text = proc_holder["res"]
            r = parse_spend(text); r.update({"kind": "spend", "slot": slot, "exit": ec,
                "recipe": f"30k-repeat-{MIN_TURNS}-{TURNS}turn-max8"})
            settled = bool(r["settleTx"]) and ec == 0
            with state_lock:
                st = load_state()
                if settled and r["voucherTotal"] is not None:
                    r["voucherThisChannel"] = round(r["voucherTotal"] - st.get("lastVoucherTotal", 0), 6)
                    st["lastVoucherTotal"] = r["voucherTotal"]
                    st["channelsSettled"] = st.get("channelsSettled", 0) + 1
                    st["consecFail"] = 0
                save_state(st)
            metric(r)
            if settled:
                tier_offset = 0
                log(f"w{slot} settle channel={r.get('channelId')} turns={r['turnsOk']} Gn={r['totalGn']} voucherThis={r.get('voucherThisChannel')} total={r['voucherTotal']} bal {r['balanceBefore']}->{r['balanceAfter']}")
                claim_now("settle")
                time.sleep(30); continue
            if r.get("pendingStop"):
                log(f"w{slot} pending-channel guard (reader lag/paralel penuh), transient retry 180s")
                time.sleep(180); continue
            if r["allMinersFailed"] or r["noMiners"]:
                tier_offset = next_tier_offset(tier_offset, ESCROW_TIERS)
                log(f"w{slot} pre-open gagal (offer/miner) escrow={escrow}; "
                    f"retry 120s dari tier {ESCROW_TIERS[tier_offset]}")
                time.sleep(120); continue
            if journal_pending(slot):
                log(f"w{slot} spend gagal journal pending: loop resume"); continue
            with state_lock:
                st = load_state()
                st["channelsFailed"] = st.get("channelsFailed", 0) + 1
                st["consecFail"] = st.get("consecFail", 0) + 1
                if st["consecFail"] >= 2:
                    st["stopUntil"] = time.time() + 3600; st["consecFail"] = 0
                    log("circuit breaker: pause opens 1 jam")
                save_state(st)
            time.sleep(300)
        except Exception as e:
            log(f"w{slot} error: {e!r}"); time.sleep(120)

def main():
    if not re.fullmatch(r"[1-9A-HJ-NP-Za-km-z]{32,64}", ADDR):
        raise SystemExit("FLOP_ADDRESS wajib diisi alamat SS58 testnet kamu "
                         "sendiri, mis. FLOP_ADDRESS=5... python3 supervisor.py")
    if not os.path.exists(PASSPHRASE_FILE):
        raise SystemExit(f"passphrase file tidak ditemukan: {PASSPHRASE_FILE} "
                         "(isi FLOP_PASSPHRASE_FILE, file lokal 0600)")
    if os.name == "posix" and (os.stat(PASSPHRASE_FILE).st_mode & 0o077) != 0:
        raise SystemExit(f"passphrase file {PASSPHRASE_FILE} terbaca group/other; "
                         "wajib chmod 600 sebelum supervisor jalan")
    if fcntl is None:
        raise SystemExit("supervisor.py butuh Linux/POSIX (fcntl untuk lock); "
                         "di Windows jalankan lewat WSL")
    os.makedirs(os.path.dirname(LOCK) or ".", exist_ok=True)
    lockf = open(LOCK, "w")
    try: fcntl.flock(lockf, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print("supervisor already running"); return
    with state_lock:
        st = load_state()
        st.setdefault("maxParallel", MAX_PARALLEL)
        st["escrowTiers"] = list(ESCROW_TIERS)
        st["escrow"] = ESCROW_TIERS[0]  # tier terendah; per-channel bisa naik adaptif
        st.setdefault("lastVoucherTotal", 0)
        save_state(st)
    log(f"supervisor v2 start maxParallel={st['maxParallel']} escrowTiers={list(ESCROW_TIERS)} reserve={RESERVE} recipe={PROMPT_TOKENS//1000}k/{MIN_TURNS}-{TURNS}turn/max8")
    threading.Thread(target=claim_retry_loop, daemon=True).start()
    threads = [threading.Thread(target=worker, args=(i,), daemon=True) for i in range(MAX_PARALLEL)]
    for t in threads: t.start()
    for t in threads: t.join()

if __name__ == "__main__":
    main()
