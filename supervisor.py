"""FLOP testnet farm supervisor (24/7 orchestration).

Strategy configuration is intentionally not bundled with a ready-made
setup. Every operator must choose and explicitly configure the values
below for their own balance, risk tolerance, miner pool, and current
network conditions. Missing strategy values fail closed before any
worker or claim starts; placeholders in the README are not defaults.

Required strategy environment variables:
  FLOP_ADDRESS, FLOP_ESCROW_TIERS (or FLOP_ESCROW),
  FLOP_MAX_PARALLEL, FLOP_RESERVE, FLOP_MIN_VOUCHER_EST,
  FLOP_FALLBACK_MIN_VOUCHER_EST, FLOP_MIN_PLANNED_ESCROW,
  FLOP_TURNS, FLOP_MIN_TURNS, FLOP_CLOSE_MARGIN_BLOCKS,
  FLOP_PROMPT_MODE, FLOP_PROMPT_TOKENS, FLOP_MAX_TOKENS,
  FLOP_MAX_DURATION, FLOP_MIN_DURATION, FLOP_SAFE_BLOCKS,
  FLOP_MAX_FEE, FLOP_OPEN_ERA_PERIOD, FLOP_OPEN_TIP_FLOP,
  FLOP_QUALITY_TARGET_TURNS, FLOP_GN_PER_TURN_REFERENCE,
  FLOP_UNKNOWN_MINER_MAX_ESCROW, FLOP_CLAIM_TARGET_REFILL,
  FLOP_CLAIM_BACKGROUND_BALANCE,
  FLOP_CLAIM_BACKGROUND_RUNWAY_BALANCE,
  FLOP_CLAIM_BACKGROUND_DURATION_SEC, FLOP_CLAIM_BACKGROUND_TRIES.
Optional per-slot targets also require their duration/finish-tier
settings when used. Paths and safety mechanisms retain local defaults.

Testnet only. The passphrase never leaves this machine: it is read
from your local file and fed to child processes over stdin.
"""
import concurrent.futures
import functools, json, math, os, re, subprocess, threading, time, urllib.request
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
OPEN_PAUSED_FILE = _env("FLOP_OPEN_PAUSED_FILE", f"{SUP_DIR}/OPEN_PAUSED")
def open_paused(path=None):
    """Operator brake for a pool that keeps locking escrow
    (ack/session failures) or a host restarting mid-ack:
    pause new opens, never resume/close of proven channels."""
    return os.path.exists(path or OPEN_PAUSED_FILE)
def wait_while_paused(limit=300, step=5, sleep=time.sleep):
    """Wait until OPEN_PAUSED is removed, at most `limit` seconds."""
    for _ in range(int(limit / step)):
        if not open_paused():
            return
        sleep(step)
ADDR = os.environ.get("FLOP_ADDRESS", "").strip()  # required, your own
RESERVE = float(os.environ.get("FLOP_RESERVE") or 0)
MAX_PARALLEL = int(os.environ.get("FLOP_MAX_PARALLEL") or 0)
def parse_skip_slots_env(env, max_parallel):
    """Slots a manual watcher owns; supervisor must not resume/open
    them. Invalid or skip-everything values refuse to start."""
    raw = str(env.get("FLOP_SKIP_SLOTS") or "").strip()
    if not raw:
        return frozenset()
    slots = set()
    for part in raw.split(","):
        part = part.strip()
        if not part.isdigit():
            raise SystemExit(f"FLOP_SKIP_SLOTS must be a comma-separated list of slots, got: {raw!r}")
        slot = int(part)
        if not 0 <= slot < max_parallel:
            raise SystemExit(f"FLOP_SKIP_SLOTS slot {slot} is outside 0..{max_parallel - 1}")
        slots.add(slot)
    if len(slots) >= max_parallel:
        raise SystemExit("FLOP_SKIP_SLOTS must not skip every slot")
    return frozenset(slots)
SKIP_SLOTS = parse_skip_slots_env(os.environ, MAX_PARALLEL) if MAX_PARALLEL > 0 else frozenset()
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
            raise SystemExit(f"{name} must be a positive FLOP amount, got: {raw!r}")
        if not 0 < value <= 50:
            raise SystemExit(f"{name} must be >0 and <=50 FLOP, got: {raw!r}")
        return value
    raw_tiers = env.get("FLOP_ESCROW_TIERS")
    if raw_tiers is not None and str(raw_tiers).strip() != "":
        parts = str(raw_tiers).split(",")
        if len(parts) > 12 or any(part.strip() == "" for part in parts):
            raise SystemExit(
                f"FLOP_ESCROW_TIERS must be 1-12 comma-separated numbers in ascending order, got: {raw_tiers!r}")
        tiers = tuple(_one(part, "FLOP_ESCROW_TIERS") for part in parts)
        if any(b <= a for a, b in zip(tiers, tiers[1:])):
            raise SystemExit(
                f"FLOP_ESCROW_TIERS must be in ascending order without duplicates, got: {raw_tiers!r}")
        return tiers
    raw_single = env.get("FLOP_ESCROW")
    if raw_single is not None and str(raw_single).strip() != "":
        return (_one(raw_single, "FLOP_ESCROW"),)
    return ()

ESCROW_TIERS = parse_escrow_tiers_env(os.environ)
ESCROW = ESCROW_TIERS[0] if ESCROW_TIERS else 0

# Open-path fee estimates at fee multiplier ~100x / spec 1014058
# (verified partialFee via payment_queryInfo, 2026-12-25). Ranking
# prices the expected path; reserve/claim accounting prices the
# worst path (signed offer + tip) so the reserve cannot be breached
# by landing on the dearer extrinsic. Mirror lib/common.mjs.
FORCE_OPEN_FEE_EST = 0.85113744657
SIGNED_OFFER_FEE_EST = 1.16653694749
OPEN_FEE_EST = SIGNED_OFFER_FEE_EST  # worst-path partial fee
def open_fee_estimate(m):
    signed = m.get("signed_offer") is True or m.get("signedOffer") is True
    if signed or m.get("offerOnly") is not False:
        return SIGNED_OFFER_FEE_EST
    return FORCE_OPEN_FEE_EST
def channel_cost(escrow):
    # Worst-path capital: escrow + signed-offer fee + tip. With the
    # adaptive tip on, spend may pay up to OPEN_TIP_MAX_FLOP, so the
    # reserve gate prices that ceiling, not the quiet-mempool base.
    tip = max(float(OPEN_TIP_FLOP), float(OPEN_TIP_MAX_FLOP or 0))
    return float(escrow) + SIGNED_OFFER_FEE_EST + tip
MAX_TURNS_LIMIT = 320
def parse_turns_env(env):
    """Adaptive turns: FLOP_TURNS is the ceiling, FLOP_MIN_TURNS the
    floor (miner gate + offer filter). The long-haul ceiling is
    MAX_TURNS_LIMIT (320), mirrored by MAX_TURNS_LIMIT in
    lib/common.mjs; defaults are unchanged, operators opt in by
    configuring more turns. Allowance/window/tariff brakes still
    stop weaker channels near the floor. Invalid values refuse
    to start."""
    def _parse(name, default):
        raw = env.get(name)
        if raw is None or str(raw).strip() == "":
            return default
        try:
            value = int(str(raw).strip())
        except ValueError:
            raise SystemExit(f"{name} must be an integer in 1..{MAX_TURNS_LIMIT}, got: {raw!r}")
        if str(value) != str(raw).strip() or not 1 <= value <= MAX_TURNS_LIMIT:
            raise SystemExit(f"{name} must be an integer in 1..{MAX_TURNS_LIMIT}, got: {raw!r}")
        return value
    max_turns = _parse("FLOP_TURNS", 0)
    min_turns = _parse("FLOP_MIN_TURNS", 0)
    if min_turns > max_turns:
        raise SystemExit(
            f"FLOP_MIN_TURNS ({min_turns}) must not exceed FLOP_TURNS ({max_turns})")
    return max_turns, min_turns

TURNS, MIN_TURNS = parse_turns_env(os.environ)
def parse_serving_max_queue_env(env):
    """Optional serving-queue ceiling (waiting + in_progress).

    Default 12 preserves the original gate. Mirrors
    parseServingMaxQueueEnv in lib/common.mjs and the enrichment
    filter in lib/miner_caps.mjs so supervisor picks, calibration
    enrichment and the spend pre-sign gate cannot flap against
    each other. waiting == 0, free >= 3, utilisation <= 75% and
    the Flopscan gate are not loosened by this knob. Invalid
    values refuse to start."""
    raw = env.get("FLOP_SERVING_MAX_QUEUE")
    if raw is None or str(raw).strip() == "":
        return 12
    try:
        value = int(str(raw).strip())
    except ValueError:
        raise SystemExit(
            f"FLOP_SERVING_MAX_QUEUE must be an integer in 1..128, got: {raw!r}")
    if str(value) != str(raw).strip() or not 1 <= value <= 128:
        raise SystemExit(
            f"FLOP_SERVING_MAX_QUEUE must be an integer in 1..128, got: {raw!r}")
    return value
def parse_close_margin_env(env):
    """Base close margin. Default 1200 is the safe recipe; an
    operator may deliberately lower it to adapt to a thin pool,
    accepting less time for cooperative close. Invalid values
    refuse to start."""
    raw = env.get("FLOP_CLOSE_MARGIN_BLOCKS")
    if raw is None or str(raw).strip() == "":
        return 0
    try:
        value = int(str(raw).strip())
    except ValueError:
        raise SystemExit(
            f"FLOP_CLOSE_MARGIN_BLOCKS must be an integer 0..2000, got: {raw!r}")
    if str(value) != str(raw).strip() or not 0 <= value <= 2000:
        raise SystemExit(
            f"FLOP_CLOSE_MARGIN_BLOCKS must be an integer 0..2000, got: {raw!r}")
    return value
CLOSE_MARGIN_BLOCKS = parse_close_margin_env(os.environ)
def parse_open_transport_env(env):
    """Open era/tip for congested pools. Era 64/tip 0 died unincluded
    repeatedly at ~5k pending extrinsics (2026-12-24); era 256 + tip
    0.25 FLOP got a force-open included (block 232 of the era) and
    mint-verified. Since spec 1014062 priority keeps rising with the
    tip, so this is only the floor for a quiet pool; set
    FLOP_OPEN_TIP_MAX_FLOP to let lib/auto-tip.mjs raise it under
    congestion. Tip is paid only on inclusion. Invalid values
    refuse to start rather than silently signing a bad era/tip."""
    raw_era = str(env.get("FLOP_OPEN_ERA_PERIOD") or "0").strip() or "0"
    try:
        era = int(raw_era)
    except ValueError:
        raise SystemExit(f"FLOP_OPEN_ERA_PERIOD must be a power of two in 4..1024, got: {raw_era!r}")
    if era != 0 and (era < 4 or era > 1024 or (era & (era - 1)) != 0):
        raise SystemExit(f"FLOP_OPEN_ERA_PERIOD must be a power of two in 4..1024, got: {raw_era!r}")
    raw_tip = str(env.get("FLOP_OPEN_TIP_FLOP") or "").strip()
    try:
        tip = float(raw_tip) if raw_tip else 0
    except ValueError:
        raise SystemExit(f"FLOP_OPEN_TIP_FLOP must be a number in 0..2, got: {raw_tip!r}")
    if raw_tip and not 0 <= tip <= 2:
        raise SystemExit(f"FLOP_OPEN_TIP_FLOP must be a number in 0..2, got: {raw_tip!r}")
    return era, (("%g" % tip) if raw_tip else "")
OPEN_ERA_PERIOD, OPEN_TIP_FLOP = parse_open_transport_env(os.environ)
def parse_open_tip_max_env(env, name="FLOP_OPEN_TIP_MAX_FLOP"):
    raw = str(env.get(name) or "").strip()
    if not raw:
        return ""
    try:
        value = float(raw)
    except ValueError:
        raise SystemExit(f"{name} must be a number in 0..12, got: {raw!r}")
    if not math.isfinite(value) or not 0 <= value <= 12:
        raise SystemExit(f"{name} must be a number in 0..12, got: {raw!r}")
    return "%g" % value
OPEN_TIP_MAX_FLOP = parse_open_tip_max_env(os.environ)
def parse_min_voucher_est_env(env):
    """First-pass voucher floor, default 0.20. Only when no
    candidate passes the core gate in the same scan does the
    fallback floor 0.09 open (contest-proven small-job band:
    voucher 0.091/0.137/0.109 settled 3/3); idle mints 0.
    FLOP_MIN_VOUCHER_EST overrides the first-pass floor;
    <=0.09 single-pass, 0 disables; invalid refuses to start.
    Mirror MIN_VOUCHER_ESTIMATE/FALLBACK in lib/common.mjs."""
    raw = str(env.get("FLOP_MIN_VOUCHER_EST") or "").strip()
    if not raw:
        return -1.0
    try:
        value = float(raw)
    except ValueError:
        raise SystemExit(f"FLOP_MIN_VOUCHER_EST must be a number in 0..2, got: {raw!r}")
    if not 0 <= value <= 2:
        raise SystemExit(f"FLOP_MIN_VOUCHER_EST must be a number in 0..2, got: {raw!r}")
    return value
MIN_VOUCHER_EST = parse_min_voucher_est_env(os.environ)


def parse_fallback_min_voucher_est_env(env, first_pass=None):
    """Second-pass voucher floor, default 0.09.

    The fallback exists so a healthy balance does not idle while
    waiting for a first-pass job. Operators whose data shows tiny
    jobs are fee-dominated can raise it (for example 0.15) and
    make medium jobs the permanent minimum serving band without
    making the first pass stricter. Invalid values refuse to
    start; a fallback above the first pass is a configuration
    error, not a silent single-pass change.
    """
    first = MIN_VOUCHER_EST if first_pass is None else float(first_pass)
    raw = str(env.get("FLOP_FALLBACK_MIN_VOUCHER_EST") or "").strip()
    if not raw:
        return -1.0
    try:
        value = float(raw)
    except ValueError:
        raise SystemExit(
            f"FLOP_FALLBACK_MIN_VOUCHER_EST must be a number 0..2, got: {raw!r}")
    if not 0 <= value <= 2:
        raise SystemExit(
            f"FLOP_FALLBACK_MIN_VOUCHER_EST must be a number 0..2, got: {raw!r}")
    if first > 0 and value > first:
        raise SystemExit(
            "FLOP_FALLBACK_MIN_VOUCHER_EST must not exceed "
            "FLOP_MIN_VOUCHER_EST")
    return value


FALLBACK_MIN_VOUCHER_EST = parse_fallback_min_voucher_est_env(os.environ)


def parse_min_planned_escrow_env(env):
    """Optional planned-escrow floor, default 0 (disabled).

    Escrow tiers are ceilings and job sizing can still lock a
    small escrow under a large ceiling. Operators who need each
    settled channel to clear the fixed open fee through the
    2x-gross-escrow refill can set this floor; the canonical
    planned escrow must reach it in supervisor selection and in
    spend fresh pre-sign. Invalid values refuse to start.
    """
    raw = str(env.get("FLOP_MIN_PLANNED_ESCROW") or "").strip()
    if not raw:
        return -1.0
    try:
        value = float(raw)
    except ValueError:
        raise SystemExit(
            f"FLOP_MIN_PLANNED_ESCROW must be a number 0..50, got: {raw!r}")
    if not 0 <= value <= 50:
        raise SystemExit(
            f"FLOP_MIN_PLANNED_ESCROW must be a number 0..50, got: {raw!r}")
    return value


MIN_PLANNED_ESCROW = parse_min_planned_escrow_env(os.environ)


def parse_slot_escrow_targets_env(env, max_parallel, min_planned_escrow=0.0):
    """Per-slot exact escrow targets; default disabled.

    Empty entries keep the normal tier profile for that slot. A
    positive entry is an exact planned-escrow test profile, not a
    ceiling: supervisor planning and spend pre-sign both force the
    planned escrow to that amount. Invalid shapes refuse to start
    so a typo cannot silently turn every slot into a large bet.
    """
    raw = env.get("FLOP_SLOT_ESCROW_TARGETS")
    if raw is None or str(raw).strip() == "":
        return tuple(0.0 for _ in range(max_parallel))
    parts = str(raw).split(",")
    if len(parts) > max_parallel:
        raise SystemExit(
            "FLOP_SLOT_ESCROW_TARGETS must have at most "
            f"{max_parallel} comma-separated entries, got: {raw!r}")
    targets = []
    for part in parts:
        text = part.strip()
        if text == "":
            targets.append(0.0)
            continue
        try:
            value = float(text)
        except ValueError:
            raise SystemExit(
                "FLOP_SLOT_ESCROW_TARGETS entries must be numbers "
                f"0..50, got: {raw!r}")
        if not 0 <= value <= 50:
            raise SystemExit(
                "FLOP_SLOT_ESCROW_TARGETS entries must be numbers "
                f"0..50, got: {raw!r}")
        if 0 < value < float(min_planned_escrow or 0):
            raise SystemExit(
                "FLOP_SLOT_ESCROW_TARGETS positive entries must be "
                "at least FLOP_MIN_PLANNED_ESCROW")
        targets.append(value)
    return tuple(targets + [0.0] * (max_parallel - len(targets)))


SLOT_ESCROW_TARGETS = parse_slot_escrow_targets_env(
    os.environ, MAX_PARALLEL, MIN_PLANNED_ESCROW)


def parse_flopscan_shadow_env(env):
    """Log-only Flopscan shadow configuration.

    Shadow mode is on by default because it is fail-soft, cached,
    timeout-bounded, and cannot affect gate/ranking/picks. Invalid
    values refuse to start rather than silently changing behavior.
    """
    raw_enabled = str(env.get("FLOP_FLOPSCAN_SHADOW") or "1").strip()
    if raw_enabled not in ("0", "1"):
        raise SystemExit(
            f"FLOP_FLOPSCAN_SHADOW must be 0 or 1, got: {raw_enabled!r}")
    def _flag(name):
        raw = str(env.get(name) or "0").strip()
        if raw not in ("0", "1"):
            raise SystemExit(f"{name} must be 0 or 1, got: {raw!r}")
        return raw == "1"
    # Optional hard gate on the shadow evidence. Default off:
    # log-only, picks unchanged. Fail-closed (reject miners whose
    # Flopscan record is unavailable) is a separate opt-in;
    # default fail-soft keeps them.
    gate_enabled = _flag("FLOP_FLOPSCAN_GATE")
    gate_fail_closed = _flag("FLOP_FLOPSCAN_GATE_FAIL_CLOSED")
    base_url = str(env.get("FLOP_FLOPSCAN_URL")
                   or "https://testnet.flopscan.io").strip().rstrip("/")
    if not base_url.startswith(("https://", "http://")):
        raise SystemExit(
            f"FLOP_FLOPSCAN_URL must be an http(s) URL, got: {base_url!r}")
    def _bounded(name, default, low, high):
        raw = str(env.get(name) or "").strip()
        if not raw:
            return default
        try:
            value = float(raw)
        except ValueError:
            raise SystemExit(f"{name} must be a number {low}..{high}, got: {raw!r}")
        if not low <= value <= high:
            raise SystemExit(f"{name} must be a number {low}..{high}, got: {raw!r}")
        return value
    return {
        "enabled": raw_enabled == "1",
        "gateEnabled": gate_enabled,
        "gateFailClosed": gate_fail_closed,
        "baseUrl": base_url,
        "cacheSeconds": _bounded(
            "FLOP_FLOPSCAN_SHADOW_CACHE_SECONDS", 600, 60, 1800),
        "timeoutSeconds": _bounded(
            "FLOP_FLOPSCAN_SHADOW_TIMEOUT_SECONDS", 4, 1, 10),
        # On-chain 6h stats thresholds. Crossing one logs a
        # would-skip reason; it changes the pick only when the
        # optional hard gate above is explicitly enabled.
        "minSample6h": _bounded(
            "FLOP_FLOPSCAN_SHADOW_MIN_SAMPLE_6H", 5, 0, 500),
        "minPaid6h": _bounded(
            "FLOP_FLOPSCAN_SHADOW_MIN_PAID_6H", 5, 0, 500),
        "minLongPaid6h": _bounded(
            "FLOP_FLOPSCAN_SHADOW_MIN_LONG_PAID_6H", 3, 0, 500),
        "maxStaleLockedRatio": _bounded(
            "FLOP_FLOPSCAN_SHADOW_MAX_STALE_LOCKED_RATIO", 0.34, 0, 1),
        "staleLockedAgeMinutes": _bounded(
            "FLOP_FLOPSCAN_SHADOW_STALE_LOCKED_AGE_MINUTES", 90, 0, 360),
        # 0 disables the recency check.
        "maxLastLongPaidAgeMinutes": _bounded(
            "FLOP_FLOPSCAN_SHADOW_MAX_LAST_LONG_PAID_AGE_MINUTES",
            120, 0, 360),
        "maxBadEndRatio": _bounded(
            "FLOP_FLOPSCAN_SHADOW_MAX_BAD_END_RATIO", 0.34, 0, 1),
        "minMedianVoucher": _bounded(
            "FLOP_FLOPSCAN_SHADOW_MIN_MEDIAN_VOUCHER", 0.10, 0, 10),
    }


FLOPSCAN_SHADOW = parse_flopscan_shadow_env(os.environ)


def parse_auto_recover_env(env):
    """Optional fee-checked auto-recover configuration.

    Default off preserves manual recovery. Invalid values refuse
    to start rather than silently enabling value-moving sweeps.
    """
    raw_enabled = str(env.get("FLOP_AUTO_RECOVER") or "0").strip()
    if raw_enabled not in ("0", "1"):
        raise SystemExit(
            f"FLOP_AUTO_RECOVER must be 0 or 1, got: {raw_enabled!r}")
    raw_interval = str(
        env.get("FLOP_AUTO_RECOVER_INTERVAL_SECONDS") or "300").strip()
    try:
        interval = int(raw_interval)
    except ValueError:
        raise SystemExit(
            "FLOP_AUTO_RECOVER_INTERVAL_SECONDS must be an integer "
            f"60..3600, got: {raw_interval!r}")
    if not 60 <= interval <= 3600:
        raise SystemExit(
            "FLOP_AUTO_RECOVER_INTERVAL_SECONDS must be an integer "
            f"60..3600, got: {raw_interval!r}")
    return {"enabled": raw_enabled == "1", "intervalSeconds": interval}


AUTO_RECOVER = parse_auto_recover_env(os.environ)
_auto_recover_lock = threading.Lock()

TESTNET_GENESIS = (
    "0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800")
DEFAULT_RPC_URLS = (
    "wss://testnet.flop.network",
    "wss://flop-testnet-rpc.publicnode.com",
    "wss://flop-testnet-rpc.rubynodes.io",
    "https://testnet.flop.network",
    "https://flop-testnet-rpc.publicnode.com",
    "https://flop-testnet-rpc.rubynodes.io",
)


def _env_list(env, names, default):
    for name in names:
        raw = str(env.get(name) or "").strip()
        if raw:
            return tuple(x.strip().rstrip("/") for x in raw.split(",")
                         if x.strip())
    return tuple(default)


RPC_URLS = _env_list(
    os.environ, ("FLOP_RPC_URLS", "FLOP_RPC_URL"), DEFAULT_RPC_URLS)
HTTPS_RPC_URLS = tuple(u for u in RPC_URLS if u.startswith("https://")) or tuple(
    "https://" + u[len("wss://"):] for u in RPC_URLS
    if u.startswith("wss://"))
READER_URLS = _env_list(
    os.environ, ("FLOP_READER_URLS", "FLOP_READER_URL"),
    ("https://testnet-reader.flop.network",
     "https://testnet.flopscan.io"))
FLOPMESH_MINERS_URL = str(
    os.environ.get("FLOP_FLOPMESH_MINERS_URL")
    or "https://flopmesh.com/api/miners?all=1")
FAUCET_URL = str(os.environ.get("FLOP_FAUCET_URL")
                 or "https://faucet.flop.network").rstrip("/")

PROMPT_MODE = str(os.environ.get("FLOP_PROMPT_MODE") or "").lower()
if PROMPT_MODE and PROMPT_MODE not in ("repeat", "natural"):
    raise SystemExit("FLOP_PROMPT_MODE must be repeat or natural")
PROMPT_TOKENS = int(os.environ.get("FLOP_PROMPT_TOKENS") or 0)
MAX_TOKENS = int(os.environ.get("FLOP_MAX_TOKENS") or 0)
MAX_DURATION = int(os.environ.get("FLOP_MAX_DURATION") or 0)
MIN_DURATION = int(os.environ.get("FLOP_MIN_DURATION") or 0)
SAFE_BLOCKS = int(os.environ.get("FLOP_SAFE_BLOCKS") or 0)
def spend_timeout_seconds(max_duration=None):
    """Subprocess budget for one spend/resume session.

    A long-haul channel may run for the full configured
    maxDuration and still needs allowance + cooperative-close
    time afterwards, so the budget is at least maxDuration plus
    a one-hour close allowance (and never below the historical
    5400s floor). Killing spend at a fixed 5400/3600s would
    truncate a healthy long session mid-close."""
    duration = MAX_DURATION if max_duration is None else max_duration
    try:
        duration = int(duration)
    except (TypeError, ValueError):
        duration = 0
    if duration < 1:
        duration = 3600
    return max(5400, int(duration * 2.5) + 3600)
MAX_FEE = float(os.environ.get("FLOP_MAX_FEE") or 0)
GN_PER_TURN = int(os.environ.get("FLOP_GN_PER_TURN_REFERENCE") or 0)
# Miner gate quality target: at least 16 turns of allowance potential.
# Gating only on MIN_TURNS (8) traps the farm in the cheapest tier even
# when that pool is 3 weak miners (amb maxTurns=8, 8b low-cap) while a
# higher tier has 50+ cap-650k duration-2400 miners (2026-12-23).
# MIN_TURNS still floors the offer filter and the settle brake.
QUALITY_TARGET_TURNS = int(os.environ.get("FLOP_QUALITY_TARGET_TURNS") or 0)
GN_TARGET = QUALITY_TARGET_TURNS * GN_PER_TURN
SPEND_ARGS = ["--escrow", str(ESCROW), "--turns", str(TURNS),
              "--min-turns", str(MIN_TURNS), "--max-tokens", str(MAX_TOKENS),
              "--max-fee", str(MAX_FEE), "--safe-blocks", str(SAFE_BLOCKS),
              "--prompt-tokens", str(PROMPT_TOKENS), "--repeat-prompt",
              "--prompt-mode", PROMPT_MODE,
              "--max-duration", str(MAX_DURATION), "--min-duration", str(MIN_DURATION),
              "--max-parallel", str(MAX_PARALLEL),
              "--target-gn", str(GN_TARGET), "--close-margin-blocks", str(CLOSE_MARGIN_BLOCKS),
              "--min-voucher-est", str(MIN_VOUCHER_EST),
              "--fallback-min-voucher-est", str(FALLBACK_MIN_VOUCHER_EST),
              "--min-planned-escrow", str(MIN_PLANNED_ESCROW),
              "--open-era-period", str(OPEN_ERA_PERIOD),
              "--open-tip-flop", OPEN_TIP_FLOP]
if OPEN_TIP_MAX_FLOP and float(OPEN_TIP_MAX_FLOP) > 0:
    SPEND_ARGS.extend(["--open-tip-max-flop", OPEN_TIP_MAX_FLOP])
# Parallel3 failure 2026-12-25: a 39-turn escrow-1.18 channel on a
# 2400-block window had allowance satisfied with ~1236 blocks left,
# then a hung close delivery + repeated machine restarts consumed
# the whole window and it expired unsettled. High-escrow jobs now
# plan/brake with an 1800-block close buffer. On a 3600 window that
# still fits the full 39/40-turn job; on 2400 it deliberately
# shrinks the job (see short-duration floor below) instead of
# betting 1.18 escrow + ~1.1 fee/tip on a clean close.
# Threshold is 1.10, not the 1.18 tier top: a job-sized
# planned escrow of 1.17 is the same close bet as 1.18, so the
# 1800 buffer must not cliff off just below the tier.
HIGH_ESCROW_THRESHOLD = 1.10
HIGH_ESCROW_CLOSE_MARGIN_BLOCKS = 1800
HIGH_ESCROW_SHORT_DURATION_MIN_TURNS = 16
HIGH_ESCROW_SHORT_DURATION_MIN_VOUCHER = 0.30
# Adaptive ecosystem survival (2026-12-25), mirror of the
# ADAPTIVE_* constants in lib/common.mjs: decayed posterior
# P(serve) x P(coop close) replaces stale finish-tier/history
# multipliers in ranking; a minEscrow-forced disproportionate
# capital bet needs proven recent success probability.
ADAPTIVE_SERVE_HALF_LIFE_MS = 6 * 3600_000
ADAPTIVE_CLOSE_HALF_LIFE_MS = 12 * 3600_000
ADAPTIVE_PRIOR = {"serveAlpha": 1.2, "serveBeta": 1.8,
                  "closeAlpha": 1.5, "closeBeta": 1.5}
ADAPTIVE_DISPROPORTIONATE_MIN_ESCROW = 0.6
ADAPTIVE_DISPROPORTIONATE_VOUCHER_RATIO = 0.35
ADAPTIVE_DISPROPORTIONATE_CAPITAL_MULTIPLE = 10
ADAPTIVE_DISPROPORTIONATE_MIN_P_SUCCESS = 0.50
ADAPTIVE_DISPROPORTIONATE_MIN_EV_PER_CAPITAL = 0.06
# Voucher is the score (airdrop weight), claim refill is fuel.
# Bounded secondary sustainability factor, mirror of
# cycleSustainabilityFactor in lib/common.mjs: net cycle cash per
# settle approx escrow - (fee+tip) if refill 2x gross escrow pays.
# Clamped [0.75, 1.20] (effective min 0.825 at escrow 0); never overrides the disproportionate
# gate, escrow alone earns at most +20%.
ADAPTIVE_SUSTAINABILITY_WEIGHT = 0.35
def _cycle_sustainability_factor(escrow, fee_tip):
    e = float(escrow or 0)
    f = max(0.0, float(fee_tip or 0))
    cycle_net = e - f
    scale = f if f > 0 else 0.91613744657
    raw = 1 + ADAPTIVE_SUSTAINABILITY_WEIGHT * (
        cycle_net / (abs(cycle_net) + scale))
    return min(1.20, max(0.75, raw))
# Expired resume park: past openedAt+maxDuration with repeated
# session/info 401 or session/open 409 retirement/capacity, probe
# exponentially 5m -> 10m -> 20m -> 30m cap instead of every 60s.
# Journal/evidence preserved; never terminal/refunded without
# on-chain proof, never force-settle/recover. A settled resume or
# a resume that reaches turns/checkpoint clears the park state.
EXPIRED_RESUME_PARK_BASE_SECONDS = 300
EXPIRED_RESUME_PARK_MAX_SECONDS = 1800
def close_margin_for_tier(tier):
    try:
        return (HIGH_ESCROW_CLOSE_MARGIN_BLOCKS
                if float(tier) >= HIGH_ESCROW_THRESHOLD
                else CLOSE_MARGIN_BLOCKS)
    except Exception:
        return CLOSE_MARGIN_BLOCKS
MIN_CHANNEL_DURATION = MIN_DURATION
# Candidate quality floors (soak 2026-12-24: three force-open ack
# timeouts, escrow 3.16 locked, voucher 0). A gate-passing miner is
# not automatically worth escrow: the job must fit at least
# 4 substantive turns and expect at least this voucher, and an
# UNKNOWN miner
# (finishTier 1: never acked+coop-settled with us, no directory
# proof) may only be probed at planned escrow <= 0.8, never 1.18.
# Escape hatch: FLOP_ALLOW_UNKNOWN_HIGH_ESCROW=1. Voucher
# floor: first pass MIN_VOUCHER_EST (default 0.20), fallback
# FALLBACK_MIN_VOUCHER_EST 0.09 same scan only when nothing
# serves at 0.20. Idle beats burning escrow on an unproven ack,
# but a small job-sized escrow beats idling at voucher 0.
UNKNOWN_MINER_MAX_ESCROW = float(os.environ.get("FLOP_UNKNOWN_MINER_MAX_ESCROW") or 0)
ALLOW_UNKNOWN_HIGH_ESCROW = os.environ.get(
    "FLOP_ALLOW_UNKNOWN_HIGH_ESCROW", "").strip() == "1"
def parse_open_mode_env(env):
    """Native open mode: offer (signed offer only) or force
    (offer-first with force-open fallback, the default). Legacy
    FLOP_OFFER_ONLY=1 maps to offer when FLOP_OPEN_MODE is unset."""
    raw = str(env.get("FLOP_OPEN_MODE") or "").strip().lower()
    if raw:
        aliases = {"offer": "offer", "offer-only": "offer",
                   "signed": "offer", "force": "force",
                   "force-open": "force", "fallback": "force"}
        if raw not in aliases:
            raise SystemExit(
                f"FLOP_OPEN_MODE must be offer or force, got: {raw!r}"
                + (" (use FLOP_DIRECT_SLOTS for direct opens)"
                   if raw == "direct" else ""))
        return aliases[raw]
    return "offer" if str(env.get("FLOP_OFFER_ONLY") or "").strip() == "1" else "force"
OPEN_MODE = parse_open_mode_env(os.environ)
OFFER_ONLY = OPEN_MODE == "offer"


def parse_min_free_memory_mb(env):
    """RAM that must stay free before a new open; 0 turns the check off."""
    raw = str(env.get("FLOP_MIN_FREE_MEMORY_MB") or "").strip() or "500"
    if not re.fullmatch(r"[0-9]{1,6}", raw):
        raise SystemExit(
            f"FLOP_MIN_FREE_MEMORY_MB must be a whole number of MB, got: {raw!r}")
    return int(raw)


MIN_FREE_MEMORY_MB = parse_min_free_memory_mb(os.environ)


def free_memory_mb(path="/proc/meminfo"):
    """Available RAM minus swap in use, in MB. None when unknown.

    Swap counts against it: with most of the spends swapped out,
    MemAvailable still looked healthy while they stalled on memory
    (2 GB WSL, six channels, 2027-01-01)."""
    try:
        with open(path) as f:
            kb = {k: int(v.split()[0]) for k, v in
                  (line.split(":", 1) for line in f if ":" in line)}
        return (kb["MemAvailable"] - kb.get("SwapTotal", 0)
                + kb.get("SwapFree", 0)) // 1024
    except (OSError, KeyError, ValueError, IndexError):
        return None


def memory_too_low():
    """Free MB when a new open must wait for memory, else None."""
    if not MIN_FREE_MEMORY_MB:
        return None
    free = free_memory_mb()
    return free if free is not None and free < MIN_FREE_MEMORY_MB else None


def parse_direct_env(env, max_parallel, targets):
    """Slots that open long channels with a bare openChannel.

    Off unless FLOP_DIRECT_SLOTS lists slot numbers. Those slots only
    open on FLOP_DIRECT_MINERS, in that order, with the slot's escrow
    target as the exact escrow; the runtime converts it to a window
    (lib/direct-open.mjs). Durations are BLOCKS. Any invalid value
    refuses to start: a typo must not turn into a 10 FLOP bet."""
    raw = str(env.get("FLOP_DIRECT_SLOTS") or "").strip()
    if not raw:
        return None

    def number(name, default, low, high, kind=int):
        try:
            value = kind(str(env.get(name) or default).strip())
        except ValueError:
            value = None
        if value is None or not low <= value <= high:
            raise SystemExit(f"{name} must be a number {low}..{high}, "
                             f"got: {env.get(name)!r}")
        return value
    try:
        slots = frozenset(int(part) for part in raw.split(","))
    except ValueError:
        slots = frozenset({-1})
    if any(not 0 <= s < max_parallel or not targets[s] for s in slots):
        raise SystemExit(
            "FLOP_DIRECT_SLOTS must list slot numbers that have a "
            f"FLOP_SLOT_ESCROW_TARGETS entry, got: {raw!r}")

    def miner_list(name):
        miners = tuple(dict.fromkeys(
            m.strip() for m in str(env.get(name) or "").split(",")
            if m.strip()))
        if not miners or any(
                not re.fullmatch(r"[1-9A-HJ-NP-Za-km-z]{47,48}", m)
                for m in miners):
            raise SystemExit(
                f"{name} must list miner addresses, comma separated")
        return miners
    miners = miner_list("FLOP_DIRECT_MINERS")
    # FLOP_DIRECT_MINERS_W<slot> replaces the shared list for one slot,
    # so a larger escrow only goes to miners that can use it.
    slot_miners = {}
    for name in env:
        match = re.fullmatch(r"FLOP_DIRECT_MINERS_W(.*)", name)
        if not match:
            continue
        if match[1] not in {str(s) for s in slots}:
            raise SystemExit(f"{name} must name a FLOP_DIRECT_SLOTS slot")
        slot_miners[int(match[1])] = miner_list(name)
    cfg = {
        "slots": slots, "miners": miners, "slotMiners": slot_miners,
        "maxDuration": number("FLOP_DIRECT_MAX_DURATION", 12000, 600, 14400),
        "minDuration": number("FLOP_DIRECT_MIN_DURATION", 10000, 600, 14400),
        "turns": number("FLOP_DIRECT_TURNS", 240, 1, MAX_TURNS_LIMIT),
        "minVoucher": number("FLOP_DIRECT_MIN_VOUCHER_EST", 2.0, 0, 2, float),
        # Base tip; the adaptive tip can still go above it.
        "tip": number("FLOP_DIRECT_OPEN_TIP_FLOP",
                      env.get("FLOP_OPEN_TIP_FLOP") or 0, 0, 2, float),
        "wait": number("FLOP_DIRECT_WAIT_SECONDS", 240, 0, 900),
    }
    if cfg["minDuration"] > cfg["maxDuration"]:
        raise SystemExit("FLOP_DIRECT_MIN_DURATION exceeds the maximum")
    return cfg


DIRECT = parse_direct_env(os.environ, MAX_PARALLEL, SLOT_ESCROW_TARGETS)
DIRECT_CANDIDATES = 64  # spend's --miner-candidates limit


def direct_slot(slot):
    """True for a new direct open: configured, and its escrow target not
    disabled by the slot stop-loss."""
    return bool(DIRECT and slot in DIRECT["slots"]
                and active_slot_escrow_target(slot))


DIRECT_STOP_LOSS_HOLD_SECONDS = 6 * 3600


def direct_slot_held(slot):
    """True while the stop-loss holds a direct slot. It opens nothing
    then: a normal open would earn a small voucher instead."""
    return bool(DIRECT and slot in DIRECT["slots"]
                and not active_slot_escrow_target(slot))


def direct_spend_args():
    """Appended after spend_args(): the last value of a flag wins."""
    return ["--open-mode", "direct",
            "--max-duration", str(DIRECT["maxDuration"]),
            "--min-duration", str(DIRECT["minDuration"]),
            "--turns", str(DIRECT["turns"]),
            "--min-voucher-est", str(DIRECT["minVoucher"]),
            # A stale open can only land on a miner that filled up.
            "--open-era-period", str(min(128, OPEN_ERA_PERIOD)),
            "--open-tip-flop", str(DIRECT["tip"]),
            "--direct-wait", str(DIRECT["wait"])]


def direct_candidates(rows, escrow, excluded, slot=None):
    """Listed miners this slot may watch, in configured order. Room is
    not checked here: it lasts seconds, so spend watches the chain
    itself (openDirect in spend_multiturn.mjs)."""
    by_miner = {m.get("miner"): m for m in rows}

    def usable(m):
        try:
            return (m.get("ready") and not m.get("gasPaused")
                    and float(m.get("minEscrowFlop")) <= escrow)
        except (TypeError, ValueError):
            return False
    miners = DIRECT["slotMiners"].get(slot, DIRECT["miners"])
    return [by_miner[m] for m in miners
            if m in by_miner and m.lower() not in excluded
            and usable(by_miner[m])][:DIRECT_CANDIDATES]
def _parse_bounded_int_env(env, name, default, low, high):
    raw = env.get(name)
    if raw is None or str(raw).strip() == "":
        return default
    try:
        value = int(str(raw).strip())
    except ValueError:
        raise SystemExit(f"{name} must be an integer {low}..{high}, got: {raw!r}")
    if str(value) != str(raw).strip() or not low <= value <= high:
        raise SystemExit(f"{name} must be an integer {low}..{high}, got: {raw!r}")
    return value
SLOT_ESCROW_TARGET_MIN_FINISH_TIER = _parse_bounded_int_env(
    os.environ, "FLOP_SLOT_ESCROW_TARGET_MIN_FINISH_TIER", -1, 0, 4)
SLOT_ESCROW_TARGET_DURATION = _parse_bounded_int_env(
    os.environ, "FLOP_SLOT_ESCROW_TARGET_DURATION", 0, 180, 7200)
SLOT_ESCROW_TARGET_STOP_LOSS_FAILURES = 2
TERMINAL_FAIL_STATES = ("expired-open", "close-unknown",
                        "closed-unverified", "retired-cap0",
                        "retired-session")
def terminal_resume_backoff_seconds(state, text=""):
    """Backoff before a terminal resume slot scans for a refill.

    Closed/retired channels are already terminal on chain, so a
    five-minute sleep only idles the slot. Applicable breaker and
    operator outcome penalties are recorded separately. Ack
    timeouts and ambiguous/expired
    closes keep the longer backoff because replacement evidence
    is weaker and rapid reopens can repeat the same loss.
    """
    if "ack timed out" in str(text or "").lower():
        return 300
    if state in ("closed-unverified", "retired-cap0",
                 "retired-session"):
        return 60
    return 300


# Pre-sign SERVING gate (user rule 2026-12-23): "Check the miner
# before you sign. Calibration active on-chain, waiting plus
# in_progress low enough to finish, third-party miner. Announcement
# is not capacity, serving is." Directory ready/free/cap/signed_offer
# are announcements. Busy miners accepted then failed after escrow
# opened (m48 in_progress=16 gpu_busy, m60 in_progress=14 free=2
# session-open 409, anguschen queue 29, lecca queue 26). Mirrors
# SERVING_GATE in lib/common.mjs; spend re-checks fresh queue +
# session challenge latency immediately before signing.
SERVING_MAX_QUEUE = parse_serving_max_queue_env(os.environ)  # waiting + in_progress
SERVING_MIN_FREE_SLOTS = 3
SERVING_MAX_UTILISATION = 0.75  # in_progress / (in_progress + free)
# P0 audit 2026-12-24: serving windows flap in minutes; a 10-minute
# no-candidate sleep (and 60s directory cache) slept through whole
# qualifying windows the 25s proof watcher caught. Idle scan is 25s;
# backoff stays long only for breaker/balance/RPC-error paths.
SCAN_INTERVAL_SECONDS = 25
MINER_CACHE_TTL_SECONDS = 25
# Strict-flap cooldown (live 2026-12-25 08:55 WIB): supervisor
# directory data said a miner passed, spend's fresh pre-sign gate
# said no, supervisor re-picked the SAME miner 25s later at every
# tier and looped spawning spend processes that could never sign.
# No escrow moved, but the slot idled and churned. Remember the
# flap per miner for 10 minutes: serving windows flap in minutes
# (queue/calibration/challenge), so 10 min is long enough for the
# window to actually change, short enough not to blacklist a
# miner that recovers. During cooldown the miner is excluded
# from picks exactly like a ban; other miners still pick, and if
# it was the only candidate the slot idle-scans every 25s WITHOUT
# spawning spend until cooldown expires. Spend gate unchanged.
STRICT_FLAP_COOLDOWN_SECONDS = 600
STRICT_FLAP_MAX_COOLDOWN_SECONDS = 3600
STRICT_FLAP_HISTORY_SECONDS = 6 * 3600
STRICT_FLAP_ESCALATION_WINDOW_SECONDS = 2 * 3600
_strict_flap_until = {}  # miner.lower() -> epoch expiry (cache)
_strict_flap_lock = threading.Lock()


def _strict_flap_entries(state):
    """Normalize persisted strict-flap entries from supervisor state."""
    raw = state.get("strictFlapCooldowns") if isinstance(state, dict) else None
    entries = {}
    if not isinstance(raw, dict):
        return entries
    for miner, value in raw.items():
        key = str(miner or "").strip().lower()
        if not key:
            continue
        if isinstance(value, dict):
            try:
                until = float(value.get("until") or 0)
                failures = max(1, int(value.get("failures") or 1))
                last_at = float(value.get("lastAt") or 0)
            except (TypeError, ValueError):
                continue
        else:
            try:
                until = float(value or 0)
            except (TypeError, ValueError):
                continue
            failures = 1
            last_at = max(0.0, until - STRICT_FLAP_COOLDOWN_SECONDS)
        if until > 0 or last_at > 0:
            entries[key] = {
                "until": until,
                "failures": failures,
                "lastAt": last_at,
            }
    return entries


def _prune_strict_flap_entries(entries, ts):
    """Drop stale history; expired cooldowns stay for escalation."""
    stale = [
        key for key, entry in entries.items()
        if entry["until"] <= ts
        and entry["lastAt"] < ts - STRICT_FLAP_HISTORY_SECONDS
    ]
    for key in stale:
        del entries[key]
    return bool(stale)


def record_strict_flap(miners, now_ts=None, min_cooldown_seconds=0):
    """Persist a strict-flap cooldown, escalating repeated flaps.

    The cooldown must survive supervisor restarts: an in-memory-only
    cooldown let the same pre-sign-flapping miner be picked again
    immediately after every restart. Repeated failures inside two
    hours double the cooldown up to one hour; a proven channel open
    clears the history. No escrow is involved in any of these paths.
    """
    ts = time.time() if now_ts is None else float(now_ts)
    recorded = []
    with state_lock:
        state = load_state()
        entries = _strict_flap_entries(state)
        _prune_strict_flap_entries(entries, ts)
        with _strict_flap_lock:
            for miner in miners or []:
                key = str(miner or "").strip().lower()
                if not key:
                    continue
                previous = entries.get(key)
                if previous and ts - previous["lastAt"] <= \
                        STRICT_FLAP_ESCALATION_WINDOW_SECONDS:
                    failures = previous["failures"] + 1
                else:
                    failures = 1
                cooldown = min(
                    STRICT_FLAP_MAX_COOLDOWN_SECONDS,
                    max(int(min_cooldown_seconds or 0),
                        STRICT_FLAP_COOLDOWN_SECONDS * (2 ** (failures - 1))),
                )
                until = ts + cooldown
                entries[key] = {
                    "until": until,
                    "failures": failures,
                    "lastAt": ts,
                }
                _strict_flap_until[key] = until
                recorded.append(key)
        if recorded:
            state["strictFlapCooldowns"] = entries
            save_state(state)
    return recorded


def strict_flap_cooldown_miners(now_ts=None):
    """Miner keys (lowercase) still in strict-flap cooldown.

    Persisted entries are authoritative after a restart. Expired
    cooldowns become pickable again on the first scan after expiry;
    their recent failure history remains for escalation."""
    ts = time.time() if now_ts is None else float(now_ts)
    with state_lock:
        state = load_state()
        entries = _strict_flap_entries(state)
        changed = _prune_strict_flap_entries(entries, ts)
        with _strict_flap_lock:
            for key, until in list(_strict_flap_until.items()):
                if until > ts and key not in entries:
                    entries[key] = {
                        "until": until,
                        "failures": 1,
                        "lastAt": max(
                            0.0, until - STRICT_FLAP_COOLDOWN_SECONDS),
                    }
                    changed = True
            cooling = {
                key for key, entry in entries.items()
                if entry["until"] > ts
            }
            _strict_flap_until.clear()
            _strict_flap_until.update({
                key: entries[key]["until"] for key in cooling
            })
        if changed:
            state["strictFlapCooldowns"] = entries
            save_state(state)
        return cooling


def clear_strict_flap(miner):
    """A miner that just opened a channel is serving again."""
    key = str(miner or "").strip().lower()
    if not key:
        return
    with state_lock:
        state = load_state()
        entries = _strict_flap_entries(state)
        removed = entries.pop(key, None) is not None
        with _strict_flap_lock:
            removed = _strict_flap_until.pop(key, None) is not None or removed
        if removed:
            state["strictFlapCooldowns"] = entries
            save_state(state)
OFFER_PROBE_CANDIDATES = 5
ENDPOINT_BLACKLIST = tuple(
    d.strip().lower().lstrip(".")
    for d in os.environ.get("FLOP_ENDPOINT_BLACKLIST", "").split(",") if d.strip())

def endpoint_host_blocked(endpoint):
    try:
        from urllib.parse import urlparse
        host = (urlparse(str(endpoint)).hostname or "").lower()
    except Exception:
        return False
    return any(host == d or host.endswith("." + d) for d in ENDPOINT_BLACKLIST)

state_lock = threading.RLock()  # RLock: save/load re-enter under callers holding it
claim_lock = threading.Lock()
class QueuedLock:
    """threading.Lock that knows whether anyone is waiting. A direct
    watch can hold open_lock for minutes, so direct slots start one
    only when no other opener or sweep is queued."""

    def __init__(self):
        self._lock = threading.Lock()
        self._count_lock = threading.Lock()
        self._waiting = 0

    def acquire(self, blocking=True, timeout=-1):
        with self._count_lock:
            self._waiting += 1
        try:
            return self._lock.acquire(blocking, timeout)
        finally:
            with self._count_lock:
                self._waiting -= 1

    def release(self):
        self._lock.release()

    def locked(self):
        return self._lock.locked()

    def waiting(self):
        return self._waiting > 0

    def __enter__(self):
        self.acquire()
        return self

    def __exit__(self, *_exc):
        self.release()


open_lock = QueuedLock()
log_lock = threading.Lock()
miner_cache_lock = threading.Lock()
_miner_cache = {"at": 0.0, "rows": None}

def now(): return datetime.now(timezone.utc).isoformat()
def rotate_supervisor_logs(now=None):
    """Bound supervisor-owned log growth.

    Segment logs older than 14 days are pruned. Metrics and farm
    log rotate to a single .1 generation above 10 MiB. Supervisor
    stdout itself is owned by the launcher/redirection, so it is
    not renamed underneath a running process here.
    """
    now = time.time() if now is None else float(now)
    try:
        if os.path.isdir(SEG):
            cutoff = now - 14 * 24 * 3600
            for name in os.listdir(SEG):
                path = os.path.join(SEG, name)
                try:
                    if os.path.isfile(path) and os.path.getmtime(path) < cutoff:
                        os.unlink(path)
                except OSError:
                    pass
    except OSError:
        pass
    for path in (METRICS, LOG):
        try:
            if os.path.isfile(path) and os.path.getsize(path) > 10 * 1024 * 1024:
                os.replace(path, f"{path}.1")
        except OSError:
            pass
    with log_lock:
        try:
            if os.path.isfile(SLOG) and os.path.getsize(SLOG) > 10 * 1024 * 1024:
                os.replace(SLOG, f"{SLOG}.1")
        except OSError:
            pass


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
    """Read state under state_lock. A missing file yields {} (fresh start).
    A corrupt or zero-byte file must NOT silently become {} (that would
    reset lastVoucherTotal/maxParallel/stopUntil): try the last valid
    .bak backup; if the backup is also corrupt, quarantine the corrupt
    file as evidence and start from environment defaults with a loud
    log line, so the supervisor does not crash-loop with no way out."""
    with state_lock:
        try:
            return _read_state_file(STATE)
        except FileNotFoundError:
            return {}
        except Exception as e:
            log(f"WARNING supervisor state is corrupt ({e!r}); trying backup {STATE}.bak")
            try:
                st = _read_state_file(STATE + ".bak")
                log("supervisor state restored from .bak backup")
                return st
            except Exception as e2:
                quarantine = f"{STATE}.corrupt-{int(time.time())}"
                try: os.replace(STATE, quarantine)
                except Exception: quarantine = "(quarantine failed)"
                log(f"WARNING state and backup are corrupt ({e2!r}); quarantined to {quarantine}, "
                    "starting from environment defaults (maxParallel/escrow from env, voucher total from 0)")
                return {"maxParallel": MAX_PARALLEL, "escrow": ESCROW,
                        "lastVoucherTotal": 0}
def save_state(st):
    """Write atomically: close, flush, and fsync the tmp file BEFORE
    os.replace, and copy the previous valid state to .bak so
    load_state can recover from it."""
    with state_lock:
        os.makedirs(os.path.dirname(STATE) or ".", exist_ok=True)
        try:
            prev = _read_state_file(STATE)
            with open(STATE + ".bak", "w") as f:
                json.dump(prev, f, indent=1); f.flush(); os.fsync(f.fileno())
        except Exception:
            pass  # no previous valid state yet
        tmp = STATE + ".tmp"
        with open(tmp, "w") as f:
            json.dump(st, f, indent=1); f.flush(); os.fsync(f.fileno())
        os.replace(tmp, STATE)
def configured_slot_escrow_target(slot):
    try:
        return float(SLOT_ESCROW_TARGETS[int(slot)])
    except Exception:
        return 0.0


def slot_escrow_target_state(slot, state=None):
    state = load_state() if state is None else state
    entries = state.get("slotEscrowTargetStopLoss") or {}
    entry = entries.get(str(slot)) if isinstance(entries, dict) else None
    return dict(entry) if isinstance(entry, dict) else {}


def active_slot_escrow_target(slot, state=None):
    """Exact target for a new open, or 0 when disabled/stop-loss hit."""
    target = configured_slot_escrow_target(slot)
    if target <= 0:
        return 0.0
    entry = slot_escrow_target_state(slot, state)
    if entry.get("disabled"):
        # A held direct slot has no other way to earn the settle that
        # clears the stop-loss, so it gets one new try after the hold.
        # Another failure starts a new hold.
        if (DIRECT and slot in DIRECT["slots"]
                and time.time() - float(entry.get("lastOutcomeAt") or 0)
                >= DIRECT_STOP_LOSS_HOLD_SECONDS):
            return target
        return 0.0
    return target


def record_slot_escrow_outcome(slot, escrow, settled, channel_id=None,
                               reason="", now_ts=None):
    """Persist the target-slot stop-loss counter.

    Only terminal outcomes for a channel that actually locked the
    configured target count. Success resets the streak; two
    consecutive terminal failures disable only that slot's target
    profile (the slot then returns to normal tiers). Channel-id
    dedupe makes supervisor restarts safe. A direct slot is held
    instead (direct_slot_held).
    """
    target = configured_slot_escrow_target(slot)
    try:
        locked = float(escrow or 0)
    except Exception:
        locked = 0.0
    if target <= 0 or locked + 1e-9 < target:
        return False
    now_ts = time.time() if now_ts is None else float(now_ts)
    changed = False
    disabled_now = False
    with state_lock:
        st = load_state()
        entries = st.get("slotEscrowTargetStopLoss")
        if not isinstance(entries, dict):
            entries = {}
        entry = entries.get(str(slot))
        if not isinstance(entry, dict):
            entry = {}
        if channel_id and entry.get("lastChannelId") == channel_id:
            return bool(entry.get("disabled"))
        failures = int(entry.get("consecutiveFailures") or 0)
        if settled:
            failures = 0
            disabled = False
        else:
            failures += 1
            disabled = failures >= SLOT_ESCROW_TARGET_STOP_LOSS_FAILURES
            disabled_now = disabled and not entry.get("disabled")
        entries[str(slot)] = {
            "target": target,
            "consecutiveFailures": failures,
            "disabled": disabled,
            "lastChannelId": channel_id,
            "lastOutcome": "settled" if settled else "failed",
            "lastReason": str(reason or ""),
            "lastOutcomeAt": now_ts,
        }
        st["slotEscrowTargetStopLoss"] = entries
        save_state(st)
        changed = True
    if changed:
        log(f"w{slot} escrow-target outcome target={target} "
            f"escrow={locked} settled={str(bool(settled)).lower()} "
            f"consecutiveFailures={failures} "
            f"disabled={str(disabled).lower()}"
            + ("" if not disabled_now else
               "; stop-loss reached, "
               + ("direct slot held" if DIRECT and slot in DIRECT["slots"]
                  else "slot returns to normal tiers")))
    return disabled


def metric(rec):
    rec["at"] = now()
    with log_lock:
        os.makedirs(os.path.dirname(METRICS) or ".", exist_ok=True)
        with open(METRICS, "a") as f: f.write(json.dumps(rec) + "\n")

def journal_path(slot): return f"{FLOP_DIR}/journal-w{slot}.json"
def known_journal_slots():
    """Return every slot index that may hold a live/orphan journal or
    open-intent: at least 0..max(8, MAX_PARALLEL)-1, plus any higher
    slot with an existing journal-w<N>.json or open-intent-w<N>.json."""
    base = max(8, MAX_PARALLEL)
    extras = set()
    try:
        for name in os.listdir(FLOP_DIR):
            m = re.match(r"^(?:journal|open-intent)-w(\d+)\.json$", name)
            if m:
                idx = int(m.group(1))
                if idx >= base:
                    extras.add(idx)
    except Exception:
        pass
    if not extras:
        return range(base)
    return list(range(base)) + sorted(extras)
def journal_pending(slot):
    # slot 0 also honors the legacy open-journal.json
    paths = [journal_path(slot)] + ([f"{FLOP_DIR}/open-journal.json"] if slot == 0 else [])
    for p in paths:
        try:
            with open(p) as f:
                j = json.load(f)
            if j.get("state") not in ("dead", "settled", "retired-cap0", "retired-session", "closed-unverified", "close-unknown", "expired-open") and j.get("txHash"):
                return p
        except FileNotFoundError:
            continue
        except Exception:
            # Journal exists but is unreadable: the open outcome is
            # unproven, so fail closed and treat it as pending (resume
            # will reconcile or stop); never open a second escrow.
            return p
    return None

def open_tx_dispatch_cooldown_miner(parsed, journal, journal_is_pending):
    """Miner to cool down after a fee-burning dispatch failure.

    Only the terminal all-candidates-failed path may take this
    shortcut. In a multi-candidate run an earlier dispatch failure
    can be followed by a later candidate opening (and then failing)
    a channel; that run must fall through to journal_pending /
    record_channel_failure (stop-loss), and the journal then names
    the later miner, not the dispatch-failed one. Spend bans the
    exact dispatch-failed miner itself in that case. Likewise a
    startup-reconcile dispatch-dead journal followed by another
    candidate must not shortcut channel-failure accounting.
    """
    if not (parsed.get("openTxDispatchFailed")
            and parsed.get("allMinersFailed")
            and not journal_is_pending):
        return None
    if not isinstance(journal, dict) or journal.get("state") != "dead":
        return None
    return journal.get("miner") or None

def dispatch_cooldown_seconds(journal):
    """Minimum cooldown after a dispatch failure; 0 = the base one."""
    return 0 if (journal or {}).get("openVia") == "direct" else 1800


def external_process(script, needle=None):
    """PID of a script process that is NOT a child of this supervisor
    (an orphan from a restarted supervisor). Restarting the supervisor
    does not kill spend/claim children (only the supervisor PID is
    killed); without this guard the new supervisor would resume the
    same journal twice while the orphan is still in allowance/close
    (observed 2026-12-22)."""
    if not os.path.isdir("/proc"):
        return None  # macOS/non-Linux: no /proc, external guard disabled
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
            if int(stat[1]) == me:  # our own child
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
        env.pop("FLOP_KPASS", None)
        env.pop("TECHNOCORE_PASS", None)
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
    # Address and provider list travel via argv, never string
    # interpolation into JS. lib/rpc.mjs verifies genesis/finality
    # and fails over across independent HTTPS providers.
    js = (
        "import('./lib/rpc.mjs').then(async({connectVerifiedRpc})=>{"
        "const urls=JSON.parse(process.argv[2]);"
        "const {api}=await connectVerifiedRpc(urls,{timeoutMs:20000});"
        "try{const a=await api.query.system.account(process.argv[1]);"
        "console.log(Number(BigInt(a.data.free.toString()))/1e18)}"
        "finally{await api.disconnect().catch(()=>{});process.exit(0)}})"
        ".catch(()=>process.exit(1))")
    try:
        r = subprocess.run(
            ["node", "--input-type=module", "-e", js, ADDR,
             json.dumps(list(HTTPS_RPC_URLS))],
            cwd=REPO, capture_output=True, text=True, timeout=90)
        return float(r.stdout.strip().splitlines()[-1])
    except Exception as e:
        log(f"balance check failed: {e}"); return None


def parse_spend(text):
    turns = re.findall(r"Turn\s+(\d+)/\d+ OK \| turn_Gn=(\d+) \| total_Gn=(\d+)", text)
    cap = re.search(r"phase=open .*snapshotCap=(\d+)", text)
    vouch = re.search(r"Total Vouchers : ([\d.]+) units \((\d+) mints\)", text)
    bal = re.search(r"Balance\s+: ([\d.]+) -> ([\d.]+) FLOP", text)
    settle = re.search(r"Settle TX\s+: (0x[0-9a-f]+)", text)
    verify = re.search(r"\[onchain-verify\] verdict=(\S+) mintDelta=([\d.]+|unknown) aggregateGnFromMint=(\d+|unknown)", text)
    chan = re.search(r"Channel ID\s+: (0x[0-9a-f]+)", text)
    windows = list(re.finditer(
        r"\[channel-window\][^\n]*block=(\d+)[^\n]*"
        r"openedAt=(\d+|null)[^\n]*maxDuration=(\d+|null)"
        r"[^\n]*state=(\S+)", text))
    win = windows[-1] if windows else None
    def _win_int(i):
        if not win or win.group(i) == "null":
            return None
        return int(win.group(i))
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
        # Verify on-chain, not from the client (user 2026-12-23):
        # mint delta / 2e-8 = aggregateGn; zero delta = not settled
        # even if session/client looked finished.
        "verifyVerdict": verify.group(1) if verify else None,
        "mintDelta": float(verify.group(2)) if verify and verify.group(2) != "unknown" else None,
        "aggregateGnFromMint": int(verify.group(3)) if verify and verify.group(3) != "unknown" else None,
        "channelId": chan.group(1) if chan else None,
        "pendingStop": bool(re.search(
            r"(?m)^STOP:\s*\d+\s+active\s+\(<2h\)\s+open channels exceeds maxParallel\b",
            text)),
        # Pre-open exits: no channel was opened and no escrow moved,
        # so these must never count toward the channel circuit
        # breaker (audit H12). The worker additionally requires the
        # journal to be unchanged before treating them as pre-open.
        "preflightStop": "STOP [preflight]" in text,
        "feeCeilingStop": bool(re.search(
            r"Fee multiplier [\d.]+x exceeds ceiling", text)),
        "lowBalanceStop": bool(re.search(
            r"Balance [\d.]+ FLOP is insufficient for", text)),
        "closeFailed": "Cooperative close" in text and "failed" in text.lower(),
        "allowanceImpossible": bool(re.search(
            r"(?m)^(?:ERROR:\s*|Error:\s*)?Miner calibration allowance \(cap=\d+ \* maxDur=\d+\) cannot cover total_Gn=\d+",
            text)),
        "allMinersFailed": "All candidate miners failed" in text,
        # Match the skip line spend actually prints; the matching
        # exception message is swallowed by its no-offer handler and
        # never reaches stdout, so it cannot drive the cooldown.
        "offerOnlyNoOffer": ("[offers] offer-only: skip miner=" in text
                             or "offer-only: no matching live signed offer" in text),
        # Pre-open proof skip line spend actually prints; drives the
        # same 10-minute candidate cooldown as offer-only no-offer
        # so a proof-rejecting miner cannot hot-loop every scan.
        "sessionInfoProofRejected":
            "[session-info-proof] skip miner=" in text,
        "strictMinerFailed": "did not pass the pre-sign serving gate" in text
            and "no escrow opened, no fallthrough" in text,
        "endpointUnreachable": bool(re.search(
                r"endpoint (?:unreachable|http 50[234])", text, re.I)),
        "preSignGateSkip": "(pre-sign serving gate:" in text,
        "freshPlanBelowFloor": "(fresh canonical job plan below floor:" in text,
        "capacityFullyReserved": bool(re.search(
                r"capacity reservation (?:fully_reserved|no_cap|too_many_reservations|does not fit)", text)),
        "openTxDispatchFailed": bool(re.search(r"tx dispatch failed (?:on chain|in finalized block)", text, re.I)),
        "noMiners": "No ready miners" in text,
        # Expired-resume park evidence (2026-12-25 w0/w1: Open past
        # openedAt+maxDuration, /session/info 401 every 60s for
        # hours). Window line is spend's own snapshot evidence.
        "channelWindowBlock": _win_int(1),
        "channelOpenedAt": _win_int(2),
        "channelMaxDuration": _win_int(3),
        "channelWindowState": win.group(4) if win else None,
        "sessionInfo401": bool(re.search(
            r"session/info[^\n]*\b401\b", text, re.I)),
        "sessionOpen409": bool(re.search(
            r"(409[^\n]*(retirement|capacity reservation)"
            r"|(retirement|capacity reservation)[^\n]*409)",
            text, re.I)),
    }

def expired_resume_park_decision(journal, parsed, prior_failures=0):
    """Pure decision: park an expired journal whose miner session
    keeps rejecting resume, instead of retrying every 60s forever.

    Park only with primary evidence: current block (spend's
    channel-window snapshot) past openedAt+maxDuration, or past
    ackDeadline with zero verified turns, AND session/info 401 or
    session/open 409 retirement/capacity in the same resume log.
    Never marks the journal terminal/refunded and never triggers
    recover/force-settle; it only spaces probes exponentially
    300s -> 600s -> 1200s -> 1800s cap. Turns/checkpoint progress
    or settle clears it (caller)."""
    journal = journal or {}
    parsed = parsed or {}
    if parsed.get("turnsOk"):
        return {"park": False, "failures": 0, "sleepSeconds": 60,
                "reason": "turns-progress"}
    if not (parsed.get("sessionInfo401")
            or parsed.get("sessionOpen409")):
        return {"park": False, "failures": int(prior_failures or 0),
                "sleepSeconds": 60, "reason": "no-session-rejection"}
    block = parsed.get("channelWindowBlock")
    opened = journal.get("openedAt") or parsed.get("channelOpenedAt")
    duration = journal.get("maxDuration") or \
        parsed.get("channelMaxDuration")
    expiry = None
    try:
        if opened and duration:
            expiry = int(opened) + int(duration)
    except Exception:
        expiry = None
    ack_deadline = None
    try:
        if journal.get("ackDeadline"):
            ack_deadline = int(journal["ackDeadline"])
    except Exception:
        ack_deadline = None
    expired = bool(block and expiry and int(block) > expiry)
    ack_expired = bool(block and ack_deadline
                       and int(block) > ack_deadline
                       and not parsed.get("turnsOk"))
    if not (expired or ack_expired):
        return {"park": False, "failures": int(prior_failures or 0),
                "sleepSeconds": 60, "reason": "window-not-expired",
                "expiryBlock": expiry, "block": block}
    failures = int(prior_failures or 0) + 1
    sleep_s = min(EXPIRED_RESUME_PARK_MAX_SECONDS,
                  EXPIRED_RESUME_PARK_BASE_SECONDS
                  * (2 ** min(failures - 1, 3)))
    return {"park": True, "failures": failures,
            "sleepSeconds": sleep_s,
            "reason": "expired-session-rejection" if expired
                      else "ack-deadline-session-rejection",
            "expiryBlock": expiry, "ackDeadline": ack_deadline,
            "block": block}

def _expired_park_state(st, slot):
    parks = st.get("expiredResumePark") or {}
    entry = parks.get(str(slot)) or {}
    return entry if isinstance(entry, dict) else {}

def expired_resume_park_remaining(slot, journal, now_ts=None):
    """Seconds until the next parked probe for this exact journal
    channel, 0 when due/unknown. Persisted in supervisor state so
    the ~10m supervisor restarts do not reset the park to 60s."""
    now_ts = time.time() if now_ts is None else float(now_ts)
    journal = journal or {}
    with state_lock:
        entry = _expired_park_state(load_state(), slot)
    if not entry or entry.get("channelId") != journal.get("channelId"):
        return 0
    return max(0, int(float(entry.get("nextProbeAt") or 0) - now_ts))

def record_expired_resume_park(slot, journal, parsed, now_ts=None):
    """Apply expired_resume_park_decision and persist failures /
    nextProbeAt for this slot+channel. Returns the decision."""
    now_ts = time.time() if now_ts is None else float(now_ts)
    journal = journal or {}
    with state_lock:
        st = load_state()
        entry = _expired_park_state(st, slot)
        prior = entry.get("failures") or 0 \
            if entry.get("channelId") == journal.get("channelId") else 0
        decision = expired_resume_park_decision(journal, parsed, prior)
        parks = dict(st.get("expiredResumePark") or {})
        if decision["park"]:
            parks[str(slot)] = {
                "channelId": journal.get("channelId"),
                "failures": decision["failures"],
                "lastAt": now_ts,
                "nextProbeAt": now_ts + decision["sleepSeconds"],
                "expiryBlock": decision.get("expiryBlock"),
                "reason": decision["reason"],
            }
        elif decision.get("reason") == "turns-progress":
            parks.pop(str(slot), None)
        st["expiredResumePark"] = parks
        save_state(st)
    return decision

def clear_expired_resume_park(slot):
    with state_lock:
        st = load_state()
        parks = dict(st.get("expiredResumePark") or {})
        if parks.pop(str(slot), None) is not None:
            st["expiredResumePark"] = parks
            save_state(st)

def claim_state_pending(path=None):
    """A persisted pending receipt is a resume obligation, not a new claim.
    Stranded on 2026-12-23: the claim process died in a runtime
    restart, the receipt was still pending, claimRetry was false, and
    the retry gate skipped because the balance was sufficient, so the
    refill never resumed on its own. Detect it from claim-state: a
    valid receipt, not yet finalized, with a matching address."""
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
    """Pure decision on whether a claim session may run.

    The "settle" path (recipe: claim right after settle) always runs.
    The "reserve"/"retry" paths run only when the balance is PROVEN
    below the reserve+cost gate at the moment their turn arrives: a
    worker can queue for a long time on claim_lock based on a stale
    balance, and another worker's claim may already have raised the
    balance (observed 2026-12-22: balance 2.8195 -> successful claim
    12.8195, yet the queued worker still fired a second claim and
    parallel 3 never filled). An unreadable balance means no blind
    claim; the worker loop re-evaluates its own reserve gate.
    """
    if pending:
        return "run"  # a pending receipt must resume even if the balance suffices
    if reason == "settle":
        return "run"
    if bal is None:
        return "skip_unknown"
    if bal - channel_cost(escrow) >= RESERVE:
        return "skip_sufficient"
    return "run"

READER_SETTLED_SPEND_SHARE = 0.85
# Rolling-24h refill cap per account. The faucet changes it (100 on
# 2026-12-23, 10000 on 2026-12-31), so read it live; 100 is the
# conservative fallback when /limits is unreadable.
FAUCET_CAP_FALLBACK = 100.0
FAUCET_CAP_TTL_SECONDS = 600
FAUCET_CAP_RETRY_SECONDS = 60
# /limits is edge-cached: a hit answers in ~0.1s, a miss can take over
# 15s (live 2026-12-31). A second try usually lands on the fresh cache.
FAUCET_CAP_ATTEMPTS = 2
FAUCET_CAP_ATTEMPT_GAP_SECONDS = 3
_faucet_cap_cache = {"at": None, "value": FAUCET_CAP_FALLBACK, "ttl": 0}
_faucet_cap_lock = threading.Lock()

def faucet_rolling_cap():
    """Live faucet.agent.rolling24HourCapFlop from GET /limits
    (read-only, no account data sent), or the fallback."""
    import urllib.request
    with _faucet_cap_lock:
        at = _faucet_cap_cache["at"]
        if at is not None and time.monotonic() - at < _faucet_cap_cache["ttl"]:
            return _faucet_cap_cache["value"]
        for attempt in range(1, FAUCET_CAP_ATTEMPTS + 1):
            try:
                req = urllib.request.Request(
                    f"{FAUCET_URL}/limits",
                    headers={"user-agent": "flop-supervisor/1.0"})
                with urllib.request.urlopen(req, timeout=20) as r:
                    raw = json.load(r)["faucet"]["agent"]["rolling24HourCapFlop"]
                value = None if isinstance(raw, bool) else _finite_nonnegative(raw)
                if value is None:
                    raise ValueError(f"invalid rolling24HourCapFlop {raw!r}")
                ttl = FAUCET_CAP_TTL_SECONDS
                break
            except Exception as e:
                if attempt < FAUCET_CAP_ATTEMPTS:
                    time.sleep(FAUCET_CAP_ATTEMPT_GAP_SECONDS)
                    continue
                value, ttl = FAUCET_CAP_FALLBACK, FAUCET_CAP_RETRY_SECONDS
                log(f"faucet /limits cap unreadable after {attempt} tries "
                    f"({type(e).__name__}: {str(e)[:100]}); "
                    f"using {value:.0f}/24h")
        _faucet_cap_cache.update(at=time.monotonic(), value=value, ttl=ttl)
        return value

def refill_estimate(settled_since_last_claim, claimed_rolling_24h=0,
                    cap_24h=FAUCET_CAP_FALLBACK):
    """Mirror of refillEstimate in lib/common.mjs. Faucet cycle
    (user 2026-12-23): claim, spend, settle, claim again. Refill =
    floor(2 x gross settled escrow since last claim), minimum 10,
    capped at cap_24h per rolling 24h (refill_state passes the
    live faucet cap). Reader inference-spend records
    only the miner's 85% escrow share, so gross escrow is reader
    settled spend / 0.85. Proven live twice: reader delta 19.0485
    paid 44 (gross 22.410) and reader delta 18.020 paid 42 (gross
    21.200). Minimum reader settled spend is 0.425, equal to gross
    escrow 0.50 (live /limits 2026-12-23). Only cooperative
    settlement counts. Balance down is fees (open ~1.2 FLOP at
    ~100x, temporary) plus escrow distribution, not voucher down:
    vouchers mint in full per completed job and never decrease."""
    settled = float(settled_since_last_claim or 0)
    gross_settled_escrow = settled / READER_SETTLED_SPEND_SHARE
    cap_left = max(0.0, float(cap_24h) - float(claimed_rolling_24h or 0))
    raw = int(2 * gross_settled_escrow + 1e-9)
    amount = 0 if settled < 0.425 else min(max(10, raw), cap_left)
    return {"eligible": settled >= 0.425 and cap_left > 0,
            "settledSinceLastClaim": settled,
            "grossSettledEscrow": gross_settled_escrow,
            "rawRefill": raw, "amount": amount, "capLeft": cap_left}

def settled_spend_total():
    """Reader inference-spend total (85% miner share of settled escrow).
    None when unreadable: never guess a refill."""
    import urllib.request
    for base in READER_URLS:
        try:
            req = urllib.request.Request(
                f"{base}/api/accounts/{ADDR}/inference-spend",
                headers={"user-agent": "flop-supervisor/1.0"})
            with urllib.request.urlopen(req, timeout=15) as r:
                j = json.load(r)
            return int(j["totalSpentRaw"]) / 1e18
        except Exception:
            continue
    return None


def _claim_state_record():
    """Persisted claim worker state, or None when unreadable."""
    try:
        with open(f"{FLOP_DIR}/claim-state.json") as f:
            claim = json.load(f)
        return claim if isinstance(claim, dict) else None
    except Exception:
        return None

def _finite_nonnegative(value):
    try:
        number = float(value)
    except Exception:
        return None
    return number if math.isfinite(number) and number >= 0 else None

def claim_baseline_after_success(startup_settled, live_settled,
                                 previous_baseline=None):
    """Settled-spend baseline after a paid claim (audit H2).

    The claim segment log prints the settled total read at claim
    startup, which can be hours stale by the time a background
    claim pays while workers keep settling. Taking that stale
    figure as the new baseline re-counts already-claimed settled
    escrow and triggers a duplicate refill claim. The baseline is
    therefore the maximum of every proven figure available; when
    neither the log nor the live reader proves a total, the
    previous baseline is kept rather than guessed.
    """
    candidates = [value for value in (
        _finite_nonnegative(startup_settled),
        _finite_nonnegative(live_settled)) if value is not None]
    if not candidates:
        return _finite_nonnegative(previous_baseline)
    return max(candidates)

def claim_rejected_pause_seconds(text):
    """Supervisor pause for a definitive faucet REJECTED (audit M4).

    A non-429 rejection is not transient: retrying every five
    minutes only spams the faucet and risks a 429 budget pause.
    Cooldown rejections pause for a day; other definitive
    rejections pause for an hour before the next claim session.
    """
    text = str(text or "")
    if "REJECTED" not in text:
        return 0
    if re.search(r"cooldown", text, re.I):
        return 24 * 3600
    return 3600

def reconcile_finalized_claim(st):
    """Record a claim that paid outside this supervisor (audit H1).

    The claim worker persists finalized amount/settledSpend/nonce
    metadata. An orphan or manual claim can pay while the
    supervisor is restarting; without reconciliation the restarted
    supervisor keeps the old baseline and claim history and starts
    a duplicate claim for the same settled escrow. Deduplication
    is by claim nonce (persisted in the history and as
    lastClaimNonce); a finalized record at or before the last
    recorded claim is the legacy already-recorded case and only
    stamps its nonce. A record for another address, or with
    unproven amount/settled figures, is never recorded.
    """
    claim = _claim_state_record()
    if not claim or not claim.get("finalized"):
        return st
    if claim.get("address") and ADDR and claim["address"] != ADDR:
        return st
    nonce = claim.get("nonce")
    nonce = None if nonce is None else str(nonce)
    history = [c for c in st.get("claimHistory") or []
               if isinstance(c, dict)]
    if nonce is not None and (
            str(st.get("lastClaimNonce")) == nonce
            or any(str(c.get("nonce")) == nonce for c in history)):
        return st
    try:
        updated = datetime.fromisoformat(
            str(claim.get("updatedAt")).replace("Z", "+00:00")).timestamp()
    except Exception:
        try:
            updated = os.path.getmtime(f"{FLOP_DIR}/claim-state.json")
        except Exception:
            return st
    if updated <= float(st.get("lastClaimAt") or 0) + 60:
        # Already recorded by the normal completion path before
        # nonce stamping existed; stamp the nonce so a later
        # restart cannot record the same claim twice.
        if nonce is not None and st.get("lastClaimNonce") is None:
            with state_lock:
                fresh = load_state()
                if fresh.get("lastClaimNonce") is None:
                    fresh["lastClaimNonce"] = nonce
                    save_state(fresh)
                st["lastClaimNonce"] = fresh.get("lastClaimNonce")
        return st
    amount = _finite_nonnegative(claim.get("amount"))
    settled = _finite_nonnegative(claim.get("settledSpend"))
    live = settled_spend_total()
    with state_lock:
        fresh = load_state()
        fresh_history = [c for c in fresh.get("claimHistory") or []
                         if isinstance(c, dict)]
        if nonce is not None and (
                str(fresh.get("lastClaimNonce")) == nonce
                or any(str(c.get("nonce")) == nonce for c in fresh_history)):
            return fresh
        if updated <= float(fresh.get("lastClaimAt") or 0) + 60:
            return fresh
        baseline = claim_baseline_after_success(
            settled, live, fresh.get("settledTotalAtLastClaim"))
        if amount is None or baseline is None:
            return fresh
        # The baseline never moves backwards: a stale settledSpend
        # from claim startup must not re-open already-claimed escrow.
        previous = _finite_nonnegative(fresh.get("settledTotalAtLastClaim"))
        if previous is not None:
            baseline = max(baseline, previous)
        fresh["claimsOk"] = fresh.get("claimsOk", 0) + 1
        fresh["claimRetry"] = False
        fresh["lastClaimAt"] = updated
        fresh["lastClaimAmount"] = amount
        if nonce is not None:
            fresh["lastClaimNonce"] = nonce
        fresh["settledTotalAtLastClaim"] = baseline
        hist = [c for c in fresh_history
                if updated - float(c.get("at") or 0) < 86400]
        if amount:
            entry = {"at": updated, "amount": amount}
            if nonce is not None:
                entry["nonce"] = nonce
            hist.append(entry)
        fresh["claimHistory"] = hist
        save_state(fresh)
        st.update(fresh)
    log(f"claim reconciled after restart amount={amount} "
        f"settledBaseline={baseline:.4f}")
    return st

def refill_state(st=None, now=None):
    """Expected refill from state baseline: settled total at last
    successful claim + claim amounts inside rolling 24h."""
    st = st if st is not None else load_state()
    st = reconcile_finalized_claim(st)
    now = now if now is not None else time.time()
    total = settled_spend_total()
    baseline = st.get("settledTotalAtLastClaim")
    if total is None or baseline is None:
        return None
    claimed24 = sum(float(c.get("amount") or 0)
                    for c in st.get("claimHistory") or []
                    if now - float(c.get("at") or 0) < 86400)
    est = refill_estimate(max(0.0, total - float(baseline)), claimed24,
                          cap_24h=faucet_rolling_cap())
    est["settledTotal"] = total
    est["baseline"] = float(baseline)
    est["claimedRolling24h"] = claimed24
    est["lastClaimAt"] = st.get("lastClaimAt")
    return est

CLAIM_CYCLE_TARGET_REFILL = float(os.environ.get("FLOP_CLAIM_TARGET_REFILL") or 0)
CLAIM_CYCLE_MIN_SETTLED_SPEND = 8.5  # reader 85% of gross escrow 10; refill 20 at 2x gross
CLAIM_CYCLE_ELIGIBILITY_SPEND = 0.425
CLAIM_CYCLE_MIN_REFILL = 10
# Edge admission is probabilistic (503 faucet_busy queue:"busy" is
# returned before the origin; live waiting can jump 0 -> 147 in
# seconds while grants keep landing). Start a single background
# claim session while the runway is still comfortable instead of
# waiting for reserve pressure. Defaults are safe for other users;
# env only tunes this machine.
CLAIM_BACKGROUND_BALANCE = float(os.environ.get(
    "FLOP_CLAIM_BACKGROUND_BALANCE", "0"))
CLAIM_BACKGROUND_RUNWAY_BALANCE = float(os.environ.get(
    "FLOP_CLAIM_BACKGROUND_RUNWAY_BALANCE", "0"))
CLAIM_BACKGROUND_DURATION_SEC = int(float(os.environ.get(
    "FLOP_CLAIM_BACKGROUND_DURATION_SEC", "0")))
CLAIM_BACKGROUND_TRIES = int(float(os.environ.get(
    "FLOP_CLAIM_BACKGROUND_TRIES", "0")))

def refill_claim_decision(est=None, settled_since_last_claim=0,
                          claimed_rolling_24h=0, balance=None,
                          reserve=None, next_channel_cost=None):
    """Mirror refillClaimDecision in lib/common.mjs. Claim-cycle
    target refill >=20 (reader settled >=8.5, gross escrow >=10);
    do not wait for 30 when a
    favorable window arrives at 20-29, claim ~28-30 if
    accumulation reaches it first. Rolling-24h cap respected via
    refill_estimate (capLeft<20 caps amount below target). Only
    exception: truly short runway (balance cannot fund the next
    channel while keeping reserve) with at least min refill 10
    unlocked. No stale exception. Pending same-nonce receipt
    resume bypasses this helper entirely (caller)."""
    if est is None:
        est = refill_estimate(settled_since_last_claim,
                              claimed_rolling_24h)
    amount = float(est.get("amount") or 0)
    cap_left = float(est.get("capLeft") or 0)
    reserve = RESERVE if reserve is None else float(reserve)
    runway_short = (
        balance is not None and next_channel_cost is not None
        and float(balance) - float(next_channel_cost) < reserve)
    out = dict(est)
    out["runwayShort"] = runway_short
    if amount >= CLAIM_CYCLE_TARGET_REFILL:
        out.update(eligible=True, reason="target-reached")
    elif amount >= CLAIM_CYCLE_MIN_REFILL and runway_short:
        out.update(eligible=True, reason="runway-short")
    else:
        out.update(eligible=False, reason=(
            "cap-left-below-target"
            if cap_left < CLAIM_CYCLE_TARGET_REFILL
            and float(est.get("settledSinceLastClaim") or 0)
                >= CLAIM_CYCLE_MIN_SETTLED_SPEND
            else "below-target"))
    return out

def background_claim_decision(est=None, settled_since_last_claim=0,
                              claimed_rolling_24h=0, balance=None,
                              pending=False,
                              background_balance=None,
                              runway_balance=None):
    """Mirror backgroundClaimDecision in lib/common.mjs.

    Pending receipt always resumes. A target refill >=20 starts
    background claiming below the comfortable-runway balance
    (default 35); a minimum refill >=10 only starts early below
    the short-runway balance (default 20). Unknown balance never
    starts a blind claim. This preserves the 20-30 cycle target
    while giving the probabilistic edge queue hours to admit one
    single-flight session before fuel becomes urgent.
    """
    if est is None:
        est = refill_estimate(settled_since_last_claim,
                              claimed_rolling_24h)
    amount = float(est.get("amount") or 0)
    bg = CLAIM_BACKGROUND_BALANCE if background_balance is None else float(background_balance)
    runway = CLAIM_BACKGROUND_RUNWAY_BALANCE if runway_balance is None else float(runway_balance)
    out = dict(est)
    if pending:
        out.update(eligible=True, reason="pending-receipt")
    elif balance is None:
        out.update(eligible=False, reason="balance-unknown")
    elif amount >= CLAIM_CYCLE_TARGET_REFILL and float(balance) < bg:
        out.update(eligible=True, reason="background-target")
    elif amount >= CLAIM_CYCLE_MIN_REFILL and float(balance) < runway:
        out.update(eligible=True, reason="background-runway")
    else:
        out.update(eligible=False, reason=(
            "balance-comfortable"
            if amount >= CLAIM_CYCLE_TARGET_REFILL else "below-target"))
    return out

def claim_rate_limit_pause_seconds(text):
    """Return the supervisor pause for a claim HTTP 429 outcome.

    The claim worker emits a structured STOP marker containing the
    faucet reason and Retry-After value. Older segments only contain
    the generic STOP [429] text, so both forms are recognised. A
    IP-budget and unknown-duration limits retain a six-hour
    minimum. A transient rate limit pauses for at least one hour:
    the faucet repeats a 60-second Retry-After while effectively
    banning the caller, so honouring 60 seconds only re-triggers
    the limit (live 2026-12-28, dozens of 429s in a row).
    """
    text = str(text or "")
    if "ip_daily_budget" not in text and "STOP [429]" not in text:
        return 0
    match = re.search(r"retry_after_seconds=(\d+)", text)
    if not match:
        match = re.search(r"Retry-After\s+(\d+)s", text)
    retry_after = int(match.group(1)) if match else 0
    if "ip_daily_budget" in text or "reason=" not in text or retry_after <= 0:
        return max(6 * 3600, retry_after)
    return max(3600, retry_after)


def claim_now(reason, escrow=None):
    """Run one single-flight claim session without queueing callers.

    The background/pending session can run for hours following exact
    Retry-After. It already is the single claim engine, so a settle or
    reserve caller that finds claim_lock held must return immediately
    and keep its worker slot farming/retrying, not block behind the
    claim session (live 2026-12-25: w1 idled after settle while the
    background claim held the lock).
    """
    if not claim_lock.acquire(blocking=False):
        log(f"claim ({reason}) skip: claim session already running; "
            "worker does not queue behind the claim")
        return False
    try:
        return _claim_now_locked(reason, escrow=escrow)
    finally:
        claim_lock.release()

def _claim_now_locked(reason, escrow=None):
    """Run one single-flight claim session.

    Background/pending sessions are long-running (exact Retry-After
    inside claim_async.mjs, bounded by duration/tries); settle and
    reserve keep the shorter legacy session. Workers keep farming
    while the background claim thread waits for edge admission.
    """
    if os.environ.get("FLOP_CLAIM_DISABLED") == "1":
        log(f"claim ({reason}) skip: FLOP_CLAIM_DISABLED=1 (user stop claim)")
        return False
    st = load_state()
    if reason == "background" and not claim_state_pending():
        est = refill_state(st)
        bal = balance()
        if est is None:
            log("claim (background) skip: refill estimate unavailable; no blind claim")
            return False
        decision = background_claim_decision(est, balance=bal)
        if not decision["eligible"]:
            log(f"claim (background) defer: settledSinceLastClaim="
                f"{est['settledSinceLastClaim']:.4f} expectedRefill={est['amount']} "
                f"balance={bal} reason={decision['reason']}")
            return True
        log(f"claim (background) eligible: settledSinceLastClaim="
            f"{est['settledSinceLastClaim']:.4f} expected={est['amount']} "
            f"capLeft={est['capLeft']:.0f} balance={bal} "
            f"reason={decision['reason']} duration<={CLAIM_BACKGROUND_DURATION_SEC}s")
    if reason == "settle" and not claim_state_pending():
        # Claim-cycle target refill 20-30 (user 2026-12-25):
        # accumulate reader settled >=8.5 (gross escrow >=10),
        # claim at >=20 when the
        # favorable-window engine admits it; min-10/0.425 is
        # eligibility only. Supervisor claim may still be
        # env-disabled (live wrapper) with the external
        # favorable-window hook as the claim engine — this
        # decision never creates a duplicate claim path, and
        # a pending receipt resumes above regardless.
        est = refill_state(st)
        bal = balance()
        if est is None:
            # Reader outage must not turn a settle into a blind
            # minimum claim. The background path already fails
            # closed here; keep the 20-30 accumulation target.
            log("claim (settle) defer: refill estimate unavailable; "
                "no blind claim")
            return True
        if est is not None:
            decision = refill_claim_decision(
                est, balance=bal,
                next_channel_cost=channel_cost(ESCROW_TIERS[-1]))
            if not decision["eligible"]:
                log(f"claim (settle) defer claim-cycle: "
                    f"settledSinceLastClaim="
                    f"{est['settledSinceLastClaim']:.4f} "
                    f"expectedRefill={est['amount']} "
                    f"capLeft={est['capLeft']:.0f} balance={bal} "
                    f"reason={decision['reason']} — accumulate "
                    f"reader settled >=8.5 (gross escrow >=10) "
                    f"for refill >=20 (not min 10)")
                return True
            log(f"claim (settle) claim-cycle eligible: "
                f"settledSinceLastClaim="
                f"{est['settledSinceLastClaim']:.4f} "
                f"expected={est['amount']} "
                f"capLeft={est['capLeft']:.0f} "
                f"claimed24h={est['claimedRolling24h']:.0f} "
                f"reason={decision['reason']}")
    if time.time() < st.get("claimPauseUntil", 0):
        log(f"claim ({reason}) skip: ip budget pause"); return False
    pending = claim_state_pending()
    if pending:
        log(f"claim ({reason}): pending receipt detected, resume required")
    if reason not in ("settle", "background"):
        # Re-check the balance INSIDE claim_lock: the worker's
        # need_claim decision was made before queueing and can be
        # stale after another worker's successful claim. If the
        # balance already suffices, cancel the claim and let the
        # worker proceed to open a channel (return True so it does
        # not take the 300s sleep on the need_claim path).
        # Claim gate must use the escrow tier the worker actually
        # selected: checking the lowest tier while the worker needs
        # a higher tier returned skip_sufficient/True without
        # claiming or sleeping, busy-spinning the worker loop
        # (audit 2026-12-24, balance between tier costs).
        escrow = ESCROW_TIERS[0] if escrow is None else escrow
        bal = balance()
        decision = claim_gate_decision(reason, bal, escrow, pending=pending)
        if decision == "skip_sufficient":
            log(f"claim ({reason}) skip: balance={bal:.4f} >= reserve {RESERVE}"
                f"+cost {channel_cost(escrow):.2f} (escrow {escrow}); proceeding to open a channel")
            if not pending:
                with state_lock:
                    st = load_state(); st["claimRetry"] = False; save_state(st)
            return True
        if decision == "skip_unknown":
            log(f"claim ({reason}) skip: balance unreadable, no blind claim")
            return False
    ext = external_process("claim_async.mjs") or external_process("claim-guard.sh")
    if ext:
        log(f"claim ({reason}) skip: external claim/guard pid={ext} still running"); return False
    if reason in ("background", "pending"):
        claim_cmd = ["node", "claim_async.mjs", "--tries",
                     str(CLAIM_BACKGROUND_TRIES),
                     "--max-duration-sec",
                     str(CLAIM_BACKGROUND_DURATION_SEC)]
        claim_timeout = CLAIM_BACKGROUND_DURATION_SEC + 300
    else:
        claim_cmd = ["node", "claim_async.mjs", "--tries", "40"]
        claim_timeout = 1500
    ec, text = run_segment("claim", claim_cmd, timeout=claim_timeout)
    ok = "CLAIM SUCCEEDED" in text
    m = re.search(r"CLAIM SUCCEEDED! \+([\d.]+) FLOP", text)
    metric({"kind": "claim", "ok": ok, "reason": reason,
            "amount": float(m.group(1)) if m else None,
            "ipBudget": claim_rate_limit_pause_seconds(text) > 0, "exit": ec})
    with state_lock:
        st = load_state()
        if ok:
            st["claimsOk"] = st.get("claimsOk", 0) + 1; st["claimRetry"] = False
            amount = float(m.group(1)) if m else 0
            st["lastClaimAt"] = time.time()
            st["lastClaimAmount"] = amount
            claim_record = _claim_state_record() or {}
            claim_nonce = claim_record.get("nonce") \
                if claim_record.get("finalized") else None
            if claim_nonce is not None:
                st["lastClaimNonce"] = str(claim_nonce)
            hist = [c for c in st.get("claimHistory") or []
                    if time.time() - float(c.get("at") or 0) < 86400]
            entry = {"at": time.time(), "amount": amount}
            if claim_nonce is not None:
                entry["nonce"] = str(claim_nonce)
            hist.append(entry)
            st["claimHistory"] = hist
            # Baseline is max(startup log figure, live total): the
            # log figure is read at claim startup and can be hours
            # stale when a background claim finally pays (H2).
            sm = re.search(r"Spend settled\s+: ([\d.]+) FLOP", text)
            baseline = claim_baseline_after_success(
                float(sm.group(1)) if sm else None,
                settled_spend_total(),
                st.get("settledTotalAtLastClaim"))
            if baseline is not None:
                st["settledTotalAtLastClaim"] = baseline
        elif claim_rate_limit_pause_seconds(text):
            pause_seconds = claim_rate_limit_pause_seconds(text)
            st["claimPauseUntil"] = time.time() + pause_seconds
            st["claimRetry"] = False
            log(f"claim rate limited: pause {pause_seconds}s")
        elif claim_rejected_pause_seconds(text):
            # Definitive non-429 rejection: pause instead of
            # retrying every five minutes into a 429 (M4).
            pause_seconds = claim_rejected_pause_seconds(text)
            st["claimPauseUntil"] = time.time() + pause_seconds
            st["claimRetry"] = False
            log(f"claim rejected: pause {pause_seconds}s")
        else: st["claimRetry"] = True
        save_state(st)
    log(f"claim ({reason}) ok={ok}")
    return ok
def claim_retry_loop():
    last = 0.0
    last_background_check = 0.0
    last_log_rotation = time.time()
    while True:
        try:
            if time.time() - last_log_rotation >= 6 * 3600:
                rotate_supervisor_logs()
                last_log_rotation = time.time()
            st = load_state()
            pending = claim_state_pending()
            due = (pending or st.get("claimRetry")) and \
                time.time() >= st.get("claimPauseUntil", 0) and \
                time.time() - last >= 300
            if due:
                last = time.time()
                claim_now("pending" if pending else "retry")
                last = time.time()
                last_background_check = time.time()
            elif (os.environ.get("FLOP_CLAIM_DISABLED") != "1" and
                  time.time() >= st.get("claimPauseUntil", 0) and
                  time.time() - last_background_check >= 300 and
                  not external_process("claim_async.mjs")):
                # Background pre-claim: check every 5 minutes, start one
                # long single-flight session as soon as a target refill
                # exists and balance is below the comfortable runway.
                # claim_now re-checks inside claim_lock; workers keep
                # farming in their own threads meanwhile.
                last_background_check = time.time()
                est = refill_state(st)
                bal = balance()
                if est is not None:
                    decision = background_claim_decision(
                        est, balance=bal, pending=pending)
                    if decision["eligible"]:
                        claim_now("background")
                        last = time.time()
                        last_background_check = time.time()
        except Exception as e:
            log(f"[claim-retry] loop error: {e!r}")
        time.sleep(60)


def _model_params_b(model):
    """Model size in billions from a directory model string
    ('qwen/qwen3-14b' -> 14.0); 0 when unknown."""
    import re
    m = re.search(r"(\d+(?:\.\d+)?)\s*b\b", str(model or ""), re.I)
    return float(m.group(1)) if m else 0.0


# Observed Gn/turn at 31,000 prompt tokens (31k repeat prompt).
# Mirror of OBSERVED_GN_PER_TURN_31K in lib/common.mjs. The
# params-linear proxy underestimated qwen3-4b badly: proof
# channel 2026-12-23 metered 455,018 Gn/turn vs 320,333
# estimated. qwen3-8b 649,706 at ~30k scaled to 31k = 671,363;
# qwen3-14b 1,145,044 at 31k.
OBSERVED_GN_PER_TURN_31K = {
    "qwen3-4b": 455_018,
    "qwen3-8b": 671_363,
    "qwen3-14b": 1_145_044,
}
BLOCK_SECONDS_EST = 1.5  # common yardstick, mirror of JS

def _gn_per_turn(model, prompt_tokens=None):
    if prompt_tokens is None:
        prompt_tokens = PROMPT_TOKENS
    tokens = prompt_tokens if prompt_tokens and prompt_tokens > 0 else 0
    if not tokens:
        return 0
    name = str(model or "").lower()
    for key, observed in OBSERVED_GN_PER_TURN_31K.items():
        if key in name:
            return observed * tokens / 31000
    params = _model_params_b(model)
    return params * 77500 * tokens / 30000 if params else 0.0

def _serving_risk_factor(m):
    """Mirror of servingRiskFactor in lib/common.mjs (proof2
    2026-12-24: queue 12/free 4 cap winner had a fenced signer,
    42x session-open 503, 0 turns). Headroom
    free/(in_progress+free) multiplies efficiency; force-open
    Signed-offer presence matters for inclusion (2026-12-24 pool
    ~5.9k: profiled-offer opens 24-37/block vs forceOpen ~1/block),
    but directory signed_offer is an announcement (boarders12
    advertised one, no live matching offer, channel force-opened):
    signed_offer removes the penalty (1.0), offerOnly=false
    without it takes 0.70, offerOnly=true without it 0.85.
    Missing queue = 0.5."""
    try:
        in_progress = float(m.get("in_progress"))
        free = float(m.get("capacity_free_slots"))
        headroom = min(1.0, max(0.05, free / (in_progress + free))) \
            if in_progress + free > 0 else 0.5
    except (TypeError, ValueError):
        headroom = 0.5
    signed = m.get("signed_offer") is True or m.get("signedOffer") is True
    offer_factor = 1.0 if signed else 0.70 if m.get("offerOnly") is False else 0.85
    return headroom * offer_factor

def _close_expiry_risk(own, op, now_ms):
    """Mirror closeExpiryRisk in lib/common.mjs. Own event needs
    own coop after it; operator event is cleared by own or
    operator coop after it."""
    def recent(at):
        return float(at or 0) > 0 and \
            now_ms - float(at) < 24 * 3600_000
    own_at = float(own.get("lastCloseExpiryAt") or 0)
    op_at = float(op.get("lastCloseExpiryAt") or 0)
    own_risk = recent(own_at) and \
        not float(own.get("lastCoopAt") or 0) > own_at
    op_risk = recent(op_at) and \
        not float(own.get("lastCoopAt") or 0) > op_at and \
        not float(op.get("lastCoopAt") or 0) > op_at
    return own_risk or op_risk

def _ack_latency_risk_blocks(own, op, now_ms):
    """Worst force-ack latency blocks inside 24h, mirror
    ackLatencyRiskBlocks in lib/common.mjs. Spend records
    ackLatencies rows + lastAckLatencyBlocks; lastAckBlocks is
    accepted for older/manual ledgers."""
    def worst_for(entry, own_entry=None):
        worst = 0.0
        rows = entry.get("ackLatencies") or []
        samples = [(r.get("blocks"), r.get("at"))
                   for r in rows if isinstance(r, dict)]
        if not samples:
            samples = [(
                entry.get("lastAckLatencyBlocks")
                or entry.get("lastAckBlocks"),
                entry.get("lastAckLatencyAt"))]
        for blocks, at in samples:
            b = float(blocks or 0)
            t = float(at or 0)
            if b <= 0 or t <= 0 or now_ms - t >= 24 * 3600_000:
                continue
            if float(entry.get("lastCoopAt") or 0) > t:
                continue
            if own_entry and \
                    float(own_entry.get("lastCoopAt") or 0) > t:
                continue
            worst = max(worst, b)
        return worst
    return max(worst_for(own), worst_for(op, own))

def _miner_history_factor(m, outcomes=None, now_ms=None):
    """Mirror of minerHistoryFactor in lib/common.mjs: inside a
    finish tier, scale by last cooperative Gn vs 16-turn 14b
    reference; m35 28.6m Gn settled vs boarders12 9.16m after ack
    502 cut turn 8, both ft4, different voucher per cost. Recent
    ack truncation x0.7/24h; seeded settle without Gn 0.65; no
    history neutral 1 (tier already separates proven/unknown)."""
    outcomes = outcomes if outcomes is not None else {}
    miners = outcomes.get("miners") or {}
    own = miners.get(str(m.get("miner") or "")) or miners.get(str(m.get("miner") or "").lower()) or {}
    op = (outcomes.get("operators") or {}).get(str(m.get("operator") or "")) or {}
    now_ms = now_ms if now_ms is not None else time.time() * 1000
    # Operator ack-fail penalty mirror of minerHistoryFactor:
    # ambitiouslabs m17+m13 ack timeouts 2026-12-24 while the
    # supervisor kept picking that operator on cap/efficiency.
    op_fails = int(op.get("sessionFails") or 0)
    op_penalty = 1.0
    if op_fails > 0 and float(op.get("lastFailAt") or 0) > 0 \
            and now_ms - float(op["lastFailAt"]) < 6 * 3600_000 \
            and not float(op.get("lastCoopAt") or 0) > float(op["lastFailAt"]):
        op_penalty = 0.25 if op_fails >= 2 else 0.5
    # Close-expiry is ambiguous attribution (miner close stall, RPC
    # and machine restarts all contributed on 2026-12-25), so it
    # never bans. It still must hurt ranking for 24h: a proven
    # settler whose last channel expired before coop-close is not
    # the same risk as one whose last channel minted. A coop settle
    # after the expiry clears the penalty.
    expiry_penalty = 0.35 if _close_expiry_risk(own, op, now_ms) else 1.0
    # Slow force-ack is operator load evidence even when it
    # eventually acks: >100 blocks x0.75, >300 blocks x0.5 for 24h,
    # cleared by a later coop settle. Ack deadline is 600 blocks;
    # waiting most of it burns the close window too.
    ack_blocks = _ack_latency_risk_blocks(own, op, now_ms)
    ack_penalty = 0.5 if ack_blocks > 300 else \
        0.75 if ack_blocks > 100 else 1.0
    risk_penalty = op_penalty * expiry_penalty * ack_penalty
    if not own.get("coopSettles"):
        return max(0.1, min(1.0, risk_penalty))
    if float(own.get("lastCoopGn") or 0) > 0:
        gn_ref = float(own["lastCoopGn"])
    elif float(own.get("coopGn") or 0) > 0:
        gn_ref = float(own["coopGn"]) / float(own["coopSettles"])
    else:
        gn_ref = 0.0
    factor = 0.35 + 0.65 * min(1.0, gn_ref / 18_320_704) if gn_ref > 0 else 0.65
    if own.get("ackTruncates") and float(own.get("lastAckTruncateAt") or 0) > 0 \
            and now_ms - float(own["lastAckTruncateAt"]) < 24 * 3600_000:
        factor *= 0.7
    return max(0.1, min(1.0, factor * risk_penalty))

DEFAULT_ALLOWANCE_RATIO = 32

def _learned_ratios(entry):
    rows = (entry or {}).get("allowanceRatios") or []
    out = []
    for r in rows[-8:]:
        try:
            v = float(r.get("ratio") if isinstance(r, dict) else r)
        except Exception:
            continue
        if 4 <= v <= 128:
            out.append(v)
    return out

def allowance_ratio_estimate(m, outcomes=None, mode="conservative"):
    """Mirror of allowanceRatioEstimate in lib/common.mjs.

    snapshotCap = cap_gflops / ratio, but the ratio is not universal
    (live 2026-12-24: 16/32/40/48/60 across miners). Spend records
    proven snapshotCap/currentCap ratios into miner-outcomes.json.
    Ranking uses the median learned ratio (miner, then operator);
    gates use the highest observed ratio (lowest cap). No observation
    yet = /32 prior. A fixed /32 undervalued /16 miners 2x and
    overvalued /60 miners 1.875x."""
    outcomes = outcomes if outcomes is not None else {}
    miners = outcomes.get("miners") or {}
    own = miners.get(str(m.get("miner") or "")) or \
        miners.get(str(m.get("miner") or "").lower()) or {}
    op = (outcomes.get("operators") or {}).get(str(m.get("operator") or "")) or {}
    ratios = _learned_ratios(own) or _learned_ratios(op)
    if not ratios:
        return float(DEFAULT_ALLOWANCE_RATIO)
    if mode == "expected":
        ordered = sorted(ratios)
        mid = len(ordered) // 2
        return ordered[mid] if len(ordered) % 2 else (ordered[mid - 1] + ordered[mid]) / 2
    return max(ratios)

def allowance_cap_estimate(m, outcomes=None, mode="conservative"):
    for k in ("allowanceCapGnPerBlock", "allowance_cap_gn_per_block",
              "snapshotCap", "calibrationCapGnPerBlock"):
        try:
            v = float(m.get(k) or 0)
        except Exception:
            v = 0
        if v > 0:
            return int(v)
    return int(int(m.get("cap_gflops") or 0) //
               allowance_ratio_estimate(m, outcomes, mode))

def job_sized_escrow(voucher_potential, min_escrow, effective_cap):
    """Mirror jobSizedEscrow in lib/common.mjs: lock only what the
    planned job needs for the 75% tariff brake to fit, floored by
    minEscrow, capped by the tier ceiling. 0.1092/0.10/0.8 -> 0.15;
    0.1365/0.5 -> 0.5. None on invalid inputs."""
    try:
        potential = float(voucher_potential)
        mn = float(min_escrow)
        cap = float(effective_cap)
    except Exception:
        return None
    import math as _math
    if not all(_math.isfinite(x) for x in (potential, mn, cap)):
        return None
    if potential < 0 or mn < 0 or cap < 0 or mn > cap:
        return None
    sized = _math.ceil((potential / 0.75) * 100 - 1e-9) / 100
    return min(cap, max(mn, sized))

def _finish_tier_factor(tier):
    """Bounded finish-tier ranking factor, mirror
    finishTierFactor in lib/common.mjs: proven coop-settle
    history overcomes a modest efficiency gap (ft4 vs ft1 =
    1.33x), never a far more efficient job. ft<=0 is excluded
    by the pool filter, not priced."""
    if tier >= 4:
        return 1.0
    return {3: 0.92, 2: 0.85, 1: 0.75}.get(tier, 0.5)

def _directory_voucher_hint(m):
    """Directory voucher hint, tiebreak only: credited counts
    only with >=100 distinct buyers, log scale. Mirror
    directoryVoucherHint in lib/common.mjs."""
    v = m.get("vouchers") or {}
    try:
        credited = float(v.get("credited") or 0)
        buyers = float(v.get("buyers") or 0)
    except Exception:
        return 0.0
    if credited <= 0 or buyers < 100:
        return 0.0
    return math.log1p(credited) + math.log1p(buyers)

def _adaptive_decay(at, half_life_ms, now_ms):
    try:
        t = float(at or 0)
    except Exception:
        t = 0
    if t <= 0:
        return 0.35  # seeded/legacy evidence, unknown age
    return 0.5 ** (max(0.0, now_ms - t) / half_life_ms)

def adaptive_outcome_probability(m, outcomes=None, now_ms=None):
    """Mirror adaptiveOutcomeProbability in lib/common.mjs.

    Posterior-ish P(serve) x P(cooperative close | serving) from
    timestamped outcome events with hours-scale decay (serve
    half-life 6h, close 12h). Unknown = conservative prior
    pSuccess 0.20. Operator evidence weighs half of own-miner.
    Legacy counter-only ledgers read as capped aggregate evidence
    decayed from last timestamps, ordering-discounted so the
    fresher side (settle after fail, or fail after settles)
    dominates. Directory credited/buyers is weak evidence only."""
    outcomes = outcomes if outcomes is not None else {}
    now_ms = now_ms if now_ms is not None else time.time() * 1000
    miners = outcomes.get("miners") or {}
    operators = outcomes.get("operators") or {}
    own = miners.get(str(m.get("miner") or "")) or \
        miners.get(str(m.get("miner") or "").lower()) or {}
    op = operators.get(str(m.get("operator") or "")) or {}
    acc = {"serveOk": ADAPTIVE_PRIOR["serveAlpha"],
           "serveFail": ADAPTIVE_PRIOR["serveBeta"],
           "closeOk": ADAPTIVE_PRIOR["closeAlpha"],
           "closeFail": ADAPTIVE_PRIOR["closeBeta"],
           "evidence": 0.0}
    def add_event(kind, at, scope_weight, count=1):
        try:
            n = min(3.0, max(0.0, float(count)))
        except Exception:
            return
        if n <= 0:
            return
        serve_w = scope_weight * n * _adaptive_decay(
            at, ADAPTIVE_SERVE_HALF_LIFE_MS, now_ms)
        close_w = scope_weight * n * _adaptive_decay(
            at, ADAPTIVE_CLOSE_HALF_LIFE_MS, now_ms)
        if kind == "coop-settle":
            acc["serveOk"] += serve_w; acc["closeOk"] += close_w
            acc["evidence"] += serve_w
        elif kind in ("session-success", "ack-success"):
            acc["serveOk"] += serve_w; acc["evidence"] += serve_w
        elif kind in ("session-fail", "ack-timeout"):
            acc["serveFail"] += serve_w; acc["evidence"] += serve_w
        elif kind == "close-fail":
            acc["closeFail"] += close_w; acc["evidence"] += close_w
        elif kind == "close-expiry":
            acc["closeFail"] += 0.5 * close_w
            acc["evidence"] += 0.5 * close_w
        elif kind == "ack-truncate":
            # Yield penalty only; coop-settle carries success.
            acc["closeFail"] += 0.25 * close_w
            acc["evidence"] += 0.25 * close_w
    def add_entry(entry, scope_weight):
        entry = entry or {}
        events = entry.get("events")
        if isinstance(events, list) and events:
            for e in events[-40:]:
                if isinstance(e, dict):
                    add_event(e.get("kind"), e.get("at"), scope_weight,
                              e.get("count", 1))
            return
        coop_at = float(entry.get("lastCoopAt") or 0)
        fail_at = float(entry.get("lastFailAt") or 0)
        coop_discount = 0.5 if fail_at > coop_at > 0 else 1.0
        fail_discount = 0.35 if coop_at > fail_at > 0 else 1.0
        if entry.get("coopSettles"):
            add_event("coop-settle", coop_at or None,
                      scope_weight * coop_discount,
                      entry.get("coopSettles"))
        if entry.get("sessionFails"):
            add_event("session-fail", fail_at or None,
                      scope_weight * fail_discount,
                      entry.get("sessionFails"))
        if entry.get("closeFails"):
            add_event("close-fail", fail_at or None,
                      scope_weight * fail_discount,
                      entry.get("closeFails"))
        if entry.get("closeExpiries"):
            add_event("close-expiry",
                      entry.get("lastCloseExpiryAt") or None,
                      scope_weight, entry.get("closeExpiries"))
        if entry.get("ackTruncates"):
            add_event("ack-truncate",
                      entry.get("lastAckTruncateAt") or None,
                      scope_weight, entry.get("ackTruncates"))
    add_entry(own, 1.0)
    add_entry(op, 0.5)
    v = m.get("vouchers") or {}
    try:
        if float(v.get("credited") or 0) > 0 and \
                float(v.get("buyers") or 0) >= 100:
            acc["serveOk"] += 0.5; acc["closeOk"] += 0.25
            acc["evidence"] += 0.5
    except Exception:
        pass
    p_serve = acc["serveOk"] / (acc["serveOk"] + acc["serveFail"])
    p_close = acc["closeOk"] / (acc["closeOk"] + acc["closeFail"])
    return {"pServe": p_serve, "pClose": p_close,
            "pSuccess": p_serve * p_close, **acc}

def _job_efficiency(m, tier, outcomes=None, ratio_mode="expected", now_ms=None,
                    escrow_target=0.0):
    """Expected voucher per (planned escrow+open fee) per
    allowance-hour. `tier` is a CEILING, not the amount locked:
    escrow is job-sized (job_sized_escrow) from the turns that fit
    the allowance window. Mirror of servingJobPlan. Only a job
    whose PLANNED escrow reaches 1.18 replans with the 1800-block
    close buffer; small jobs under a 1.18 ceiling keep margin 1200.
    Threshold 1.10 planned escrow (no 1.17/1.18 cliff)."""
    zero = {"score": 0.0, "voucher": 0.0, "turns": 0,
            "allowanceBlocks": 0, "plannedEscrow": None,
            "voucherPotential": 0.0, "pServe": 0.0, "pClose": 0.0,
            "pSuccess": 0.0, "expectedVoucher": 0.0,
            "expectedVoucherPerCapital": 0.0,
            "expectedVoucherPerHour": 0.0, "cycleNetEstimate": 0.0,
            "sustainabilityFactor": 0.0, "capitalEstimate": 0.0,
            "disproportionateMinEscrow": False, "evGateOk": False,
            "escrowTarget": float(escrow_target or 0),
            "targetForced": False, "refillUnlock": 0.0}
    try:
        gn_turn = _gn_per_turn(m.get("model"))
        cap_est = allowance_cap_estimate(m, outcomes, ratio_mode)
        eff_dur = min(int(m.get("maxDurationSeconds") or 0),
                      MAX_DURATION or 3600, 3600)
        if not gn_turn or cap_est <= 0 or eff_dur < MIN_CHANNEL_DURATION:
            return zero
        min_escrow = float(m.get("minEscrowFlop", 9))
        escrow_target = max(0.0, float(escrow_target or 0))
        if escrow_target > float(tier) + 1e-9:
            return zero
        def plan_at(margin):
            allowance_gn = cap_est * max(0, eff_dur - margin)
            turns = min(TURNS, int(allowance_gn // gn_turn))
            max_turns = m.get("maxTurns")
            if max_turns is not None and int(max_turns) > 0:
                turns = min(turns, int(max_turns))
            if turns < 1:
                return None
            aggregate = turns * gn_turn
            potential = aggregate * 2e-8
            planned = job_sized_escrow(potential, min_escrow, float(tier))
            if planned is None:
                return None
            if escrow_target:
                # Exact test profile: a voucher-0.73 job normally
                # sizes to escrow 1.0; the target slot deliberately
                # locks 2.0 for refill economics. Voucher potential
                # itself does not change.
                planned = escrow_target
            # Tariff brake: payable stops at 75% of planned escrow.
            # Turns beyond the brake mint nothing, so plan/voucher/
            # allowance wait stop there (mirror servingJobPlan).
            brake_turns = int((0.75 * planned + 1e-12) // (gn_turn * 2e-8))
            if brake_turns < turns:
                turns = brake_turns
                if turns < 1:
                    return None
                aggregate = turns * gn_turn
                potential = aggregate * 2e-8
                planned = job_sized_escrow(
                    potential, min_escrow, float(tier))
                if planned is None:
                    return None
                if escrow_target:
                    planned = escrow_target
            return {"turns": turns, "aggregate": aggregate,
                    "voucherPotential": potential,
                    "plannedEscrow": planned, "margin": margin}
        plan = plan_at(CLOSE_MARGIN_BLOCKS)
        if plan is None:
            return zero
        if (not escrow_target
                and plan["plannedEscrow"] >= HIGH_ESCROW_THRESHOLD
                and CLOSE_MARGIN_BLOCKS < HIGH_ESCROW_CLOSE_MARGIN_BLOCKS):
            plan = plan_at(HIGH_ESCROW_CLOSE_MARGIN_BLOCKS)
            if plan is None:
                return zero
        planned = plan["plannedEscrow"]
        voucher = min(planned, 0.75 * planned, plan["voucherPotential"])
        allowance_blocks = -(-int(plan["aggregate"]) // cap_est)
        hours = max(allowance_blocks, 1) * BLOCK_SECONDS_EST / 3600
        fee_est = open_fee_estimate(m)
        tip_est = float(OPEN_TIP_FLOP)
        capital = planned + fee_est + tip_est
        # Raw: voucher per capital at risk per allowance-hour.
        # Adaptive EV score: expected voucher (voucher x decayed
        # P(serve) x P(coop close)) per capital per allowance-hour,
        # times current serving headroom/offer risk. Finish tier /
        # history remain hard-exclusion + tiebreak, not stale
        # multipliers double-counting the posterior evidence.
        # Mirror servingJobPlan in lib/common.mjs.
        raw_score = voucher / (capital * hours)
        finish_tier = miner_finish_tier(m, outcomes, now_ms)
        adaptive = adaptive_outcome_probability(m, outcomes, now_ms)
        expected_voucher = voucher * adaptive["pSuccess"]
        ev_per_capital = expected_voucher / capital if capital > 0 else 0.0
        ev_per_hour = expected_voucher / hours if hours > 0 else 0.0
        fee_tip = fee_est + tip_est
        cycle_net = planned - fee_tip
        sustainability = _cycle_sustainability_factor(planned, fee_tip)
        # Primary expected voucher/capital/allowance-hour,
        # secondary bounded claim-cycle sustainability.
        import math as _math_score
        voucher_size_factor = (max(0.0, voucher) ** 0.5
                               if escrow_target and escrow_target >= 2 else 1.0)
        score = (_serving_risk_factor(m) * ev_per_hour
                 / capital * sustainability * voucher_size_factor)
        import math as _math
        sized_escrow = _math.ceil(
            (plan["voucherPotential"] / 0.75) * 100 - 1e-9) / 100
        min_escrow_binds = min_escrow > sized_escrow + 1e-9
        capital_multiple = capital / voucher if voucher > 0 else float("inf")
        disproportionate = bool(not escrow_target and min_escrow_binds and (
            (planned >= ADAPTIVE_DISPROPORTIONATE_MIN_ESCROW
             and voucher / planned
             < ADAPTIVE_DISPROPORTIONATE_VOUCHER_RATIO)
            or capital_multiple
            > ADAPTIVE_DISPROPORTIONATE_CAPITAL_MULTIPLE))
        target_forced = bool(escrow_target and planned > sized_escrow + 1e-9)
        target_disproportionate = bool(target_forced and (
            voucher / planned < ADAPTIVE_DISPROPORTIONATE_VOUCHER_RATIO
            or capital_multiple
            > ADAPTIVE_DISPROPORTIONATE_CAPITAL_MULTIPLE))
        # A deliberate escrow-2 test is not rejected merely for
        # voucher/escrow ratio: capital, refill, and cycle net are
        # priced above. Only a truly lopsided target job needs the
        # same proven pSuccess/EV evidence as minEscrow forcing.
        ev_gate_ok = (not disproportionate
                      and not target_disproportionate) or (
            adaptive["pSuccess"]
            >= ADAPTIVE_DISPROPORTIONATE_MIN_P_SUCCESS
            and ev_per_capital
            >= ADAPTIVE_DISPROPORTIONATE_MIN_EV_PER_CAPITAL)
        return {"score": score, "rawScore": raw_score,
                "pServe": adaptive["pServe"],
                "pClose": adaptive["pClose"],
                "pSuccess": adaptive["pSuccess"],
                "adaptiveEvidence": adaptive["evidence"],
                "expectedVoucher": expected_voucher,
                "expectedVoucherPerCapital": ev_per_capital,
                "expectedVoucherPerHour": ev_per_hour,
                "cycleNetEstimate": cycle_net,
                "sustainabilityFactor": sustainability,
                "capitalMultiple": capital_multiple,
                "sizedEscrow": sized_escrow,
                "minEscrowBinds": min_escrow_binds,
                "disproportionateMinEscrow": disproportionate,
                "escrowTarget": escrow_target,
                "targetForced": target_forced,
                "targetDisproportionate": target_disproportionate,
                "refillUnlock": 2 * planned,
                "evGateOk": ev_gate_ok,
                "feeEstimate": fee_est, "tipEstimate": tip_est,
                "capitalEstimate": capital,
                "finishTier": finish_tier,
                "voucher": voucher,
                "turns": plan["turns"],
                "allowanceBlocks": allowance_blocks, "capEst": cap_est,
                "plannedEscrow": planned,
                "voucherPotential": plan["voucherPotential"],
                "closeMarginBlocks": plan["margin"],
                "effectiveDuration": eff_dur,
                "allowanceRatio": allowance_ratio_estimate(m, outcomes, ratio_mode)}
    except Exception:
        return zero

def canonical_job_plan(m, tier, outcomes=None, now_ms=None,
                       escrow_target=0.0):
    """One job, two historical-snapshot views.

    Expected (median currentCap/snapshotCap ratio) prices ranking
    and sizes escrow; gate (highest observed ratio, therefore the
    lowest snapshotCap) decides the voucher floor. Mirror of
    canonicalJobPlan in lib/common.mjs. The allowanceRatios ledger
    already stores proven snapshotCap/currentCap observations, so
    no second snapshot database is needed.
    """
    expected = _job_efficiency(m, tier, outcomes, ratio_mode="expected",
                               now_ms=now_ms,
                               escrow_target=escrow_target)
    gate = _job_efficiency(m, tier, outcomes, ratio_mode="conservative",
                           now_ms=now_ms,
                           escrow_target=escrow_target)
    if not expected.get("plannedEscrow") or not gate.get("plannedEscrow"):
        return None
    return {"expected": expected, "gate": gate,
            "plannedEscrow": expected["plannedEscrow"],
            "voucherEstimate": expected["voucher"],
            "gateVoucherEstimate": gate["voucher"],
            "rankingScore": expected["score"]}

def miner_passes_gate(m, tier, banned=(), outcomes=None,
                      min_voucher_est=None, escrow_target=0.0):
    """Full gate for one miner at one escrow tier and a voucher
    floor (default first-pass MIN_VOUCHER_EST; select_escrow_tier
    retries the same scan at fallback 0.09 only when nothing
    serves). Core never loosens: ready, third-party, calibration
    ACTIVE on-chain, waiting=0 queue<=SERVING_MAX_QUEUE free>=3 utilisation
    <=75%, not banned/blocked, minEscrow<=tier, duration>=1800,
    allowance fits inside duration-closeMargin, disproportionate
    big-escrow EV gate at every positive floor."""
    try:
        if not m.get("ready") or m.get("gasPaused"):
            return False
        # Third-party only: never sign escrow to our own address.
        if not m.get("miner") or str(m.get("miner")) == ADDR:
            return False
        # Calibration ACTIVE on-chain (benchmarkBurstCaps lease
        # unexpired, proven by lib/miner_caps.mjs enrichment), not
        # merely announced/offered in the directory.
        if m.get("calibrationActive") is not True:
            return False
        if m.get("calibrationBlocked") or m.get("calibration_blocked"):
            return False
        # Queue low enough to finish: waiting must be 0, total queue
        # capped, real free headroom, utilisation capped. Missing
        # queue fields fail closed (announcement without serving
        # data is not capacity).
        waiting = m.get("waiting")
        in_progress = m.get("in_progress")
        free = m.get("capacity_free_slots")
        if waiting is None or in_progress is None or free is None:
            return False
        waiting = int(waiting); in_progress = int(in_progress); free = int(free)
        if waiting != 0 or waiting + in_progress > SERVING_MAX_QUEUE:
            return False
        if free < SERVING_MIN_FREE_SLOTS:
            return False
        if in_progress / max(1, in_progress + free) > SERVING_MAX_UTILISATION:
            return False
        if str(m.get("miner", "")).lower() in banned:
            return False
        if endpoint_host_blocked(m.get("endpoint")):
            return False
        if float(m.get("minEscrowFlop", 9)) > tier:
            return False
        max_dur = int(m.get("maxDurationSeconds", 0))
        if max_dur < MIN_CHANNEL_DURATION:
            return False
        if escrow_target and max_dur < SLOT_ESCROW_TARGET_DURATION:
            return False
        if escrow_target and miner_finish_tier(m, outcomes) < \
                SLOT_ESCROW_TARGET_MIN_FINISH_TIER:
            # A deliberate large-escrow test needs our own miner or
            # operator cooperative-settle history, not merely a
            # directory-credited or unknown miner.
            return False
        max_turns = m.get("maxTurns")
        if max_turns is not None and int(max_turns) < 4:
            return False
        # Use the model that is actually serving (user 2026-12-23):
        # ~0.8 escrow is enough single-turn, voucher =
        # aggregateGn * 2e-8, long structured prompts meter far
        # more Gn than tiny ones. A smaller model that settles
        # beats waiting for a perfect model that never appears.
        # Gate: at least 4 substantive turns of THIS model fit the
        # allowance window, or the old 16-turn Gn target passes.
        eff_dur = min(max_dur, MAX_DURATION or 3600, 3600)
        # Allowance entry check at the configured base margin; _job_efficiency
        # replans with 1800 only when PLANNED escrow reaches 1.18.
        allowance_gn = allowance_cap_estimate(m, outcomes, "conservative") * max(
            0, eff_dur - CLOSE_MARGIN_BLOCKS)
        gn_per_turn = _gn_per_turn(m.get("model"))
        if not (gn_per_turn and allowance_gn >= gn_per_turn * 4
                or allowance_gn >= GN_TARGET):
            return False
        floor = MIN_VOUCHER_EST if min_voucher_est is None \
            else float(min_voucher_est)
        if not math.isfinite(floor):
            return False
        job = _job_efficiency(m, tier, outcomes, ratio_mode="conservative",
                              escrow_target=escrow_target)
        if floor > 0 and job.get("disproportionateMinEscrow") and not job.get("evGateOk"):
            # Disproportionate minEscrow-forced capital without
            # proven adaptive success: the fallback admits small
            # job-sized escrow, never a lopsided lock. A deliberate
            # escrow target is priced by refill economics and must
            # not be rejected merely for voucher/escrow ratio.
            return False
        if floor > 0 and job["voucher"] < FALLBACK_MIN_VOUCHER_EST:
            return False
        if (job.get("plannedEscrow") or 0) < MIN_PLANNED_ESCROW:
            return False
        if escrow_target and abs(
                (job.get("plannedEscrow") or 0) - escrow_target) > 1e-9:
            return False
        if (not escrow_target
                and (job.get("plannedEscrow") or 0) >= HIGH_ESCROW_THRESHOLD
                and eff_dur < 3600):
            # Short high-escrow window: the 1800-block close buffer
            # already shrank the job in _job_efficiency. Only take
            # it when the shrunken job is still substantive; a
            # 2400-window 8-turn/0.18 job at escrow1.18 is exactly
            # the bad bet that expired unsettled on 2026-12-25.
            # The configured floor still binds when it is stricter
            # than the short-window minimum: this early return must
            # not admit a job below a floor above 0.30.
            return (job["turns"] >= HIGH_ESCROW_SHORT_DURATION_MIN_TURNS
                    and job["voucher"] >= max(
                        HIGH_ESCROW_SHORT_DURATION_MIN_VOUCHER, floor))
        return job["turns"] >= 4 and job["voucher"] >= floor
    except Exception:
        return False

def load_miner_outcomes():
    """Cooperative-settlement outcomes ledger written by spend
    (~/.flop/miner-outcomes.json): who finishes and signs with us."""
    try:
        with open(f"{FLOP_DIR}/miner-outcomes.json") as f:
            j = json.load(f)
        return {"miners": j.get("miners") or {}, "operators": j.get("operators") or {}}
    except Exception:
        return {"miners": {}, "operators": {}}

def miner_finish_tier(m, outcomes=None, now_ms=None):
    """Mirror of minerFinishTier in lib/common.mjs. Cooperative
    settlement is what counts (user 2026-12-23): agent + miner both
    sign, miner credited with verified Gn, agent voucher mints from
    the same work; timeout/forced/own-channel earns the miner
    nothing. Prefer proven finishers/signers over accept-only miners.
    4=THIS miner acked+coop-settled with us (miner-level ledger;
    proof3 2026-12-24 operator-proven surfai miner never acked),
    3=operator-level coop settler, specific miner unproven,
    2=directory credited for >=100
    distinct buyers, 1=unknown, 0=recent session fail, -1=recent
    cooperative-close fail (accepted, did not sign)."""
    outcomes = outcomes if outcomes is not None else load_miner_outcomes()
    now_ms = now_ms if now_ms is not None else time.time() * 1000
    miners = outcomes.get("miners") or {}
    own = miners.get(str(m.get("miner") or "")) or miners.get(str(m.get("miner") or "").lower()) or {}
    op = (outcomes.get("operators") or {}).get(str(m.get("operator") or "")) or {}
    def recent(at, hours):
        try:
            return float(at) > 0 and now_ms - float(at) < hours * 3600_000
        except Exception:
            return False
    if (own.get("closeFails") and recent(own.get("lastFailAt"), 24)) or \
       (op.get("closeFails") and recent(op.get("lastFailAt"), 24)):
        return -1
    # Session failure starts miner-level, but ack reliability is
    # operator infra at scale (ambitiouslabs m17+m13 PendingAck
    # to deadline within ~1.5h, 2026-12-24, supervisor kept
    # picking that family). >=2 operator session fails inside 6h
    # with no coop settle after the last fail = operator cooldown
    # tier 0, except a miner that coop-settled after that fail.
    # One recent operator fail demotes operator-proven 3 -> 2.
    # Mirror of lib/common.mjs minerFinishTier.
    session_failed = own.get("sessionFails") and recent(own.get("lastFailAt"), 6)
    op_fails = int(op.get("sessionFails") or 0)
    op_fail_recent = op_fails > 0 and recent(op.get("lastFailAt"), 6)
    op_coop_after_fail = float(op.get("lastCoopAt") or 0) > float(op.get("lastFailAt") or 0)
    own_coop_after_op_fail = bool(own.get("coopSettles")) and \
        float(own.get("lastCoopAt") or 0) > float(op.get("lastFailAt") or 0)
    if op_fail_recent and op_fails >= 2 and not op_coop_after_fail \
            and not own_coop_after_op_fail:
        return 0
    # Close-expiry cap (ambiguous, no ban): the last channel with
    # this miner/operator expired before coop-close inside 24h
    # and nothing has minted since, so proven tiers cap at
    # directory level 2. Very slow ack (>300 blocks) caps
    # miner-proven 4 -> 3. Mirror capTier in lib/common.mjs.
    def cap_tier(tier):
        if tier <= 0:
            return tier
        capped = tier
        if _close_expiry_risk(own, op, now_ms):
            capped = min(capped, 2)
        if _ack_latency_risk_blocks(own, op, now_ms) > 300:
            capped = min(capped, 3)
        return capped
    if own.get("coopSettles") and not session_failed:
        return cap_tier(4)
    if op.get("coopSettles") and not session_failed:
        return cap_tier(
            2 if op_fail_recent and not op_coop_after_fail else 3)
    v = m.get("vouchers") or {}
    try:
        if float(v.get("credited") or 0) > 0 and int(v.get("buyers") or 0) >= 100:
            return 2
    except Exception:
        pass
    return 0 if session_failed else 1

def select_escrow_tier(miners, tiers, banned=(), exclude_miners=(),
                       exclude_operators=(), escrow_target=0.0):
    """Select tier and pool by cross-tier efficiency.

    Returns (tier, sorted_pool, empty_tiers, voucher_floor_used).
    Simple two-pass same scan: first pass at MIN_VOUCHER_EST
    (default 0.20) across all escrow tiers; only when nothing
    serves, fallback pass at FALLBACK_MIN_VOUCHER_EST
    (default 0.09; operators can raise it to a medium-job floor).
    A 0.20 job always outranks a fallback job. The returned
    floor goes to spend --min-voucher-est so pick and pre-sign
    use the same floor (no flap loop). Nothing serves ->
    (None, [], all tiers, floor): wait for the market, do not force it.
    """
    outcomes = load_miner_outcomes()
    def _rank_cmp(a, b, tier):
        # Expected voucher per capital per allowance-hour first
        # (score prices adaptive success probability + serving
        # risk). Directory hint is tiebreak only
        # inside a 1% score band, after finish tier. Mirror
        # filterAndRankMiners sort in lib/common.mjs.
        score_a = _job_efficiency(a, tier, outcomes, escrow_target=escrow_target)["score"]
        score_b = _job_efficiency(b, tier, outcomes, escrow_target=escrow_target)["score"]
        # 1% log buckets keep the comparator transitive in big
        # pools: same bucket = efficiency tie for ft/hint.
        def _bucket(score):
            return (math.floor(math.log(score) / math.log(1.01))
                    if score > 0 else -math.inf)
        if _bucket(score_b) != _bucket(score_a):
            return -1 if _bucket(score_b) < _bucket(score_a) else 1
        ft_diff = miner_finish_tier(b, outcomes) - miner_finish_tier(a, outcomes)
        if ft_diff:
            return -1 if ft_diff < 0 else 1
        hint_diff = _directory_voucher_hint(b) - _directory_voucher_hint(a)
        if hint_diff:
            return -1 if hint_diff < 0 else 1
        if score_b != score_a:
            return -1 if score_b < score_a else 1
        queue_a = (a.get("waiting") or 0) + (a.get("in_progress") or 0)
        queue_b = (b.get("waiting") or 0) + (b.get("in_progress") or 0)
        if queue_a != queue_b:
            return -1 if queue_a < queue_b else 1
        util_a = (a.get("in_progress") or 0) / max(1, (a.get("in_progress") or 0) + (a.get("capacity_free_slots") or 0))
        util_b = (b.get("in_progress") or 0) / max(1, (b.get("in_progress") or 0) + (b.get("capacity_free_slots") or 0))
        if util_a != util_b:
            return -1 if util_a < util_b else 1
        for key_a, key_b in (
                (1 if a.get("maxDurationSeconds", 0) >= 3600 else 0,
                 1 if b.get("maxDurationSeconds", 0) >= 3600 else 0),
                (_model_params_b(a.get("model")),
                 _model_params_b(b.get("model"))),
                (a.get("cap_gflops") or 0, b.get("cap_gflops") or 0),
                (a.get("maxDurationSeconds", 0),
                 b.get("maxDurationSeconds", 0))):
            if key_a != key_b:
                return -1 if key_b < key_a else 1
        return 0
    excluded_miners = {str(x).lower() for x in exclude_miners if x}
    excluded_ops = {str(x).lower() for x in exclude_operators if x}
    def _candidates_for(floor):
        candidates = []
        empty = []
        for tier in tiers:
            pool = [m for m in miners
                    if str(m.get("miner") or "").lower()
                    not in excluded_miners
                    and str(m.get("operator") or "").lower()
                    not in excluded_ops
                    and miner_passes_gate(
                        m, tier, banned, outcomes,
                        min_voucher_est=floor,
                        escrow_target=escrow_target)]
            # Recent session/close failure and operator ack
            # cooldown (tier <= 0) never enter the pool, even if
            # they are the only gate-passers: idle beats a proven
            # non-acker, at the fallback pass too.
            pool = [m for m in pool
                    if miner_finish_tier(m, outcomes) >= 1]
            if not ALLOW_UNKNOWN_HIGH_ESCROW:
                # Unknown ack is a probe, not a big bet (2026-12-24:
                # ft1 miners PendingAcked to deadline at escrow
                # 1.18). Cap is on PLANNED escrow: unknown job
                # sizing to 0.27 under a 1.18 ceiling is a 0.27 bet
                # and stays; locking >0.8 still needs ft>=2.
                # Fallback small jobs plan well under the cap.
                pool = [m for m in pool
                        if miner_finish_tier(m, outcomes) >= 2
                        or (_job_efficiency(
                                m, tier, outcomes,
                                escrow_target=escrow_target)
                            .get("plannedEscrow") or 9)
                        <= UNKNOWN_MINER_MAX_ESCROW]
            if not pool:
                empty.append(tier)
                continue
            pool.sort(key=functools.cmp_to_key(
                lambda a, b, _t=tier: _rank_cmp(a, b, _t)))
            best = pool[0]
            candidates.append({
                "score": _job_efficiency(
                    best, tier, outcomes,
                    escrow_target=escrow_target)["score"],
                "tier": tier, "pool": pool,
            })
        return candidates, empty
    floors = [MIN_VOUCHER_EST]
    # Target profile keeps the configured voucher floor; it does
    # not quietly fall back to a smaller job to fill the slot.
    if not escrow_target and MIN_VOUCHER_EST > FALLBACK_MIN_VOUCHER_EST:
        floors.append(FALLBACK_MIN_VOUCHER_EST)
    candidates, empty, floor_used = [], [], floors[-1]
    for floor in floors:
        candidates, empty = _candidates_for(floor)
        floor_used = floor
        if candidates:
            break
    if not candidates:
        return None, [], list(tiers), floor_used
    # Cross-tier choice by best ranking score (expected voucher
    # per capital per allowance-hour, sustainability bounded),
    # lowest ceiling on ties. Guard: a roomy pool (>=3) within
    # half the best score is preferred over a singleton pool so
    # parallel slots do not stack on one miner/operator; it
    # never resurrects a far weaker job; passes stay separate,
    # so fallback never outranks a serving 0.20 job.
    candidates.sort(key=lambda c: (-c["score"], c["tier"]))
    chosen = candidates[0]
    if len(chosen["pool"]) < 3:
        roomy = [c for c in candidates
                 if len(c["pool"]) >= 3
                 and c["score"] >= 0.5 * chosen["score"]]
        if roomy:
            chosen = roomy[0]
    tier, pool = chosen["tier"], chosen["pool"]
    skipped = [t for t in tiers if t < tier and t in empty]
    return tier, pool, skipped, floor_used

def escrow_target_priority_operators(slot, miners, banned=(),
                                     exclude_miners=(),
                                     exclude_operators=()):
    """Best operator reserved for each idle escrow-target slot.

    The largest planned escrow should get first claim on the best
    qualifying operator instead of normal slots repeatedly taking
    it and leaving the target slot idle. Only the target pool's
    top operator is reserved, and only while that slot is idle
    (terminal journal, no persisted open intent). Normal slots may
    still use every other operator.
    """
    if active_slot_escrow_target(slot):
        return set()
    priority = set()
    for target_slot in range(MAX_PARALLEL):
        if target_slot == slot or target_slot in SKIP_SLOTS:
            continue
        target = active_slot_escrow_target(target_slot)
        if not target:
            continue
        if not _journal_is_terminal(journal_record(target_slot)):
            continue
        if read_open_intent(target_slot):
            continue
        _tier, pool, _skipped, _floor = select_escrow_tier(
            miners, (target,), banned,
            exclude_miners=exclude_miners,
            exclude_operators=exclude_operators,
            escrow_target=target)
        if pool:
            operator = str(pool[0].get("operator") or "").lower()
            if operator:
                priority.add(operator)
    return priority


def gate_rejection_breakdown(miners, tiers, banned=(), outcomes=None,
                             escrow_target=0.0):
    """Sequential funnel at the highest tier considered, so an idle
    scan logs WHY qualifying=0 instead of a blind count (P0 audit:
    pool saturation vs calibration vs voucher floor need different
    responses). Counts are first-blocker per miner."""
    outcomes = outcomes if outcomes is not None else load_miner_outcomes()
    tier = max(tiers) if tiers else ESCROW_TIERS[-1]
    counts = {}
    def bump(k):
        counts[k] = counts.get(k, 0) + 1
    for m in miners or []:
        try:
            if not m.get("ready") or m.get("gasPaused"):
                bump("not_ready"); continue
            if not m.get("miner") or str(m.get("miner")) == ADDR or \
                    str(m.get("miner", "")).lower() in banned or \
                    endpoint_host_blocked(m.get("endpoint")):
                bump("blocked"); continue
            waiting = m.get("waiting"); in_progress = m.get("in_progress")
            free = m.get("capacity_free_slots")
            if waiting is None or in_progress is None or free is None or \
                    int(waiting) != 0 or int(waiting) + int(in_progress) > SERVING_MAX_QUEUE:
                bump("queue"); continue
            if int(free) < SERVING_MIN_FREE_SLOTS or \
                    int(in_progress) / max(1, int(in_progress) + int(free)) > SERVING_MAX_UTILISATION:
                bump("headroom"); continue
            if float(m.get("minEscrowFlop", 9)) > tier:
                bump("escrow"); continue
            if int(m.get("maxDurationSeconds", 0)) < MIN_CHANNEL_DURATION or \
                    (m.get("maxTurns") is not None and int(m.get("maxTurns")) < 4):
                bump("duration_turns"); continue
            if m.get("calibrationActive") is not True or \
                    m.get("calibrationBlocked") or m.get("calibration_blocked"):
                bump("calibration"); continue
            if escrow_target and int(m.get("maxDurationSeconds", 0)) < \
                    SLOT_ESCROW_TARGET_DURATION:
                bump("target_duration"); continue
            if escrow_target and miner_finish_tier(m, outcomes) < \
                    SLOT_ESCROW_TARGET_MIN_FINISH_TIER:
                bump("target_history"); continue
            # Breakdown reflects the loosest pass that could
            # serve (the fallback floor), so pass counts match
            # the two-pass select; calibration/queue counts
            # unchanged.
            breakdown_floor = (MIN_VOUCHER_EST if escrow_target else
                               min(MIN_VOUCHER_EST,
                                   FALLBACK_MIN_VOUCHER_EST)
                               if MIN_VOUCHER_EST > 0 else 0)
            if not miner_passes_gate(
                    m, tier, banned, outcomes,
                    min_voucher_est=breakdown_floor,
                    escrow_target=escrow_target):
                bump("allowance_voucher"); continue
            ft = miner_finish_tier(m, outcomes)
            if ft < 1:
                bump("finish_tier"); continue
            if (not ALLOW_UNKNOWN_HIGH_ESCROW and ft < 2
                    and (_job_efficiency(
                            m, tier, outcomes,
                            escrow_target=escrow_target)
                         .get("plannedEscrow") or 9)
                    > UNKNOWN_MINER_MAX_ESCROW):
                bump("unknown_high_escrow"); continue
            bump("pass")
        except Exception:
            bump("malformed")
    return counts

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

def tier_offset_after_empty_scan(offset):
    """An empty escalated-tier scan must wrap to every tier.

    Offer failures move the offset up, but the empty-scan path used
    to keep that offset forever: live 2026-12-26 two slots scanned
    only [0.96, 1.18] / [1.18] after a flapped pick, so a recovered
    cheap-tier miner could never be seen. Resetting on an empty
    escalated scan keeps the escalation for the next pre-open
    failure without idling the slot on a subset of the market.
    """
    return 0

def _split_miner_caps_stderr(stderr):
    """(stage trace tail, other stderr) from lib/miner_caps.mjs."""
    if isinstance(stderr, bytes):
        # TimeoutExpired carries bytes even with text=True.
        stderr = stderr.decode("utf-8", "replace")
    lines = str(stderr or "").splitlines()
    stages = [x for x in lines if x.startswith("[stage ")]
    other = "\n".join(x for x in lines if not x.startswith("[stage "))
    return " | ".join(x[:160] for x in stages[-4:]), other

def _enrich_miner_caps(rows):
    """Verify calibration ACTIVE on-chain for every serving-gate
    candidate via lib/miner_caps.mjs (read-only, no passphrase),
    whether or not the directory announced a cap: calibration
    offered is not calibration active (user rule 2026-12-23).
    Failure returns the raw rows WITHOUT calibrationActive, so
    miner_passes_gate rejects everyone and the farm waits instead
    of signing on announcement."""
    try:
        def _candidate(m):
            try:
                waiting = int(m.get("waiting")); in_progress = int(m.get("in_progress"))
                free = int(m.get("capacity_free_slots"))
            except Exception:
                return False
            return (m.get("ready") and not m.get("gasPaused")
                    and str(m.get("miner") or "") != ADDR
                    and waiting == 0
                    and waiting + in_progress <= SERVING_MAX_QUEUE
                    and free >= SERVING_MIN_FREE_SLOTS
                    and in_progress / max(1, in_progress + free) <= SERVING_MAX_UTILISATION
                    and int(m.get("maxDurationSeconds", 0)) >= 1200
                    and float(m.get("minEscrowFlop", 9)) <= max(
                        ESCROW_TIERS[-1], max(SLOT_ESCROW_TARGETS)))
        if not any(_candidate(m) for m in rows):
            return rows
        payload = json.dumps({"rows": rows, "maxEscrow": max(
            ESCROW_TIERS[-1], max(SLOT_ESCROW_TARGETS)),
                              "minDuration": 1200,
                              "maxQueue": SERVING_MAX_QUEUE,
                              "selfMiner": ADDR})
        r = subprocess.run(["node", "lib/miner_caps.mjs"], cwd=REPO,
                           input=payload, capture_output=True, text=True,
                           timeout=90)
        if r.returncode == 0 and r.stdout.strip():
            enriched = json.loads(r.stdout)
            if isinstance(enriched, list) and enriched:
                return enriched
        stages, other = _split_miner_caps_stderr(r.stderr)
        log(f"[miner-caps] warning: enrichment failed rc={r.returncode} "
            f"stderr={other[:160]!r}; stages: {stages or 'none'}; rows unverified")
    except subprocess.TimeoutExpired as e:
        stages, _ = _split_miner_caps_stderr(e.stderr)
        log(f"[miner-caps] warning: enrichment unavailable "
            f"(TimeoutExpired after {e.timeout}s; last stages: "
            f"{stages or 'none'}); rows unverified")
    except Exception as e:
        log(f"[miner-caps] warning: enrichment unavailable "
            f"({type(e).__name__}: {str(e)[:160]}); rows unverified")
    return rows

def finality_lag_blocks():
    """Best-minus-finalized lag, or None when RPC is unreadable.

    SDK 0.19 refuses to sign a spend when the finalized head is older
    than 16s (a quarter of the 64-block mortal era at the runtime's
    expectedBlockTime=1s). Real block time is ~2s, so a lag above
    ~7 blocks almost always trips that guard. Checking here keeps a
    worker from burning a launch/pre-sign cycle on a refusal that
    costs no escrow but idles the slot; the SDK guard stays
    authoritative, so an unreadable RPC returns None (fail open to
    the guard) rather than blocking opens on a precheck outage.
    Observed 2026-12-24: lag 97-100 blocks during a finality stall,
    guard refused at 78.7s finalized age, zero tx/fee.
    """
    def rpc(url, method, params=None):
        req = urllib.request.Request(
            url,
            data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": method,
                             "params": params or []}).encode(),
            headers={"content-type": "application/json",
                     "user-agent": "flop-supervisor/1.0"})
        with urllib.request.urlopen(req, timeout=20) as r:
            return json.load(r)["result"]
    for url in HTTPS_RPC_URLS:
        try:
            genesis = rpc(url, "chain_getBlockHash", [0])
            if str(genesis).lower() != TESTNET_GENESIS:
                continue
            fin = rpc(url, "chain_getFinalizedHead")
            finalized = int(rpc(url, "chain_getHeader", [fin])["number"], 16)
            head = int(rpc(url, "chain_getHeader")["number"], 16)
            return head - finalized
        except Exception:
            continue
    return None

def fetch_miners():
    # urllib repeatedly hit IncompleteRead from flopmesh (observed
    # 2026-12-22 on every watchdog run), so the supervisor gate always
    # failed and no miner was pinned. curl reads the same response
    # intact; urllib remains the fallback. Cached 25s under a
    # lock: 5 workers gate-checking at once must not spawn 5 chain
    # cap enrichments for the same directory snapshot.
    with miner_cache_lock:
        if _miner_cache["rows"] is not None and time.time() - _miner_cache["at"] < MINER_CACHE_TTL_SECONDS:
            return _miner_cache["rows"]
        rows = None
        try:
            r = subprocess.run(["curl", "-sS", "-m", "25", "--retry", "2",
                                "-H", "user-agent: flop-supervisor/1.0",
                                FLOPMESH_MINERS_URL],
                               capture_output=True, text=True, timeout=60)
            if r.returncode == 0 and r.stdout.strip():
                rows = json.loads(r.stdout).get("data", [])
        except Exception:
            pass
        if rows is None:
            req = urllib.request.Request(FLOPMESH_MINERS_URL,
                headers={"user-agent": "flop-supervisor/1.0"})
            rows = json.load(urllib.request.urlopen(req, timeout=20)).get("data", [])
        rows = _enrich_miner_caps(rows)
        _miner_cache.update({"at": time.time(), "rows": rows})
        return rows

def spend_args(escrow=None, max_turns=None, min_turns=None,
               min_voucher_est=None, escrow_target=0.0):
    if escrow is None:
        escrow = ESCROW_TIERS[0]
    max_turns = TURNS if max_turns is None else max_turns
    min_turns = MIN_TURNS if min_turns is None else min_turns
    args = ["--escrow", str(escrow), "--turns", str(max_turns),
            "--min-turns", str(min_turns), "--max-tokens", str(MAX_TOKENS),
            "--max-fee", str(MAX_FEE), "--safe-blocks", str(SAFE_BLOCKS),
            "--prompt-tokens", str(PROMPT_TOKENS), "--repeat-prompt",
              "--prompt-mode", PROMPT_MODE,
            "--max-duration", str(MAX_DURATION), "--min-duration",
            str(SLOT_ESCROW_TARGET_DURATION if escrow_target else MIN_DURATION),
              "--max-parallel", str(MAX_PARALLEL),
            "--target-gn", str(QUALITY_TARGET_TURNS * GN_PER_TURN),
            # Base margin: --escrow is a ceiling, spend sizes
            # escrow to the job and upgrades to the 1800 buffer at
            # signing only when planned escrow reaches 1.18.
            "--close-margin-blocks", str(CLOSE_MARGIN_BLOCKS),
            # Exact floor this pick cleared (0.20 / 0.09 fallback):
            # spend pre-sign must not flap against a stricter
            # floor than the supervisor pick.
            "--min-voucher-est", str(MIN_VOUCHER_EST
                                     if min_voucher_est is None
                                     else min_voucher_est),
            "--fallback-min-voucher-est", str(FALLBACK_MIN_VOUCHER_EST),
            "--min-planned-escrow", str(max(
                MIN_PLANNED_ESCROW, float(escrow_target or 0))),
            "--escrow-target", str(float(escrow_target or 0)),
            "--escrow-target-duration",
            str(SLOT_ESCROW_TARGET_DURATION),
            "--escrow-target-min-finish-tier",
            str(SLOT_ESCROW_TARGET_MIN_FINISH_TIER),
            "--open-era-period", str(OPEN_ERA_PERIOD),
            "--open-tip-flop", OPEN_TIP_FLOP]
    if OPEN_TIP_MAX_FLOP and float(OPEN_TIP_MAX_FLOP) > 0:
        args.extend(["--open-tip-max-flop", OPEN_TIP_MAX_FLOP])
    args.extend(["--open-mode", OPEN_MODE])
    return args
def journal_escrow(slot):
    """Escrow of a running/resumed channel from its own journal; the
    adaptive tier applies only to NEW channels and never changes a
    running one."""
    try:
        with open(journal_path(slot)) as f:
            return float(json.load(f)["escrow"])
    except Exception:
        return ESCROW_TIERS[0]

def candidate_band_from_pool(pool, tier, slot, attempt, outcomes=None,
                             exclude=(), exclude_operators=(),
                             limit=OFFER_PROBE_CANDIDATES,
                             escrow_target=0.0):
    """Ordered quality band for live-offer probing: at least half
    the best ranking score (finish tier already priced into the
    score as a bounded factor, so a far more efficient lower-tier
    job is not excluded), rotated by slot+attempt for parallel
    spread, capped at `limit`. Spend
    probes mailbox offers inside this exact set and defers force-open
    while a later candidate may hold a live signed offer; it never
    falls through outside the band. The old whole-pool rotation
    landed on the worst gate-passer (voucherEst 0.0109, 2026-12-24)."""
    if not pool:
        return []
    excluded = {str(x).lower() for x in exclude if x}
    excluded_ops = {str(x).lower() for x in exclude_operators if x}
    if excluded or excluded_ops:
        # One active/PendingAck/closing channel per OPERATOR, not
        # just per miner: parallel3 2026-12-25 put proof close +
        # two force-open acks on tlaumonier-bc and all three failed
        # together. Endpoint queue is not operator capacity.
        pool = [m for m in pool
                if str(m.get("miner") or "").lower() not in excluded
                and str(m.get("operator") or "").lower()
                not in excluded_ops]
        if not pool:
            return []
    outcomes = outcomes if outcomes is not None else load_miner_outcomes()
    best = pool[0]
    best_score = _job_efficiency(
        best, tier, outcomes, escrow_target=escrow_target)["score"]
    band = list(pool) if OFFER_ONLY else [m for m in pool
            if best_score <= 0
            or _job_efficiency(
                m, tier, outcomes,
                escrow_target=escrow_target)["score"] >= 0.5 * best_score]
    if not band:
        band = [best]
    start = (slot + attempt) % len(band)
    rotated = band[start:] + band[:start]
    extras = []
    # Diversify the probe set itself: at most one candidate per
    # operator, so a live-offer probe is not five doors into the
    # same saturated backend. Unknown operator falls back to miner
    # identity (still deduped, never assumed distinct capacity).
    deduped = []
    seen_ops = set()
    for m in rotated + extras:
        op_key = str(m.get("operator") or m.get("miner") or "").lower()
        if op_key in seen_ops:
            continue
        seen_ops.add(op_key)
        deduped.append(m)
    return deduped[:max(1, int(limit if not OFFER_ONLY else max(limit, 8)))]

def pick_from_pool(pool, tier, slot, attempt, outcomes=None, exclude=(),
                   exclude_operators=(), escrow_target=0.0):
    band = candidate_band_from_pool(
        pool, tier, slot, attempt, outcomes=outcomes, exclude=exclude,
        exclude_operators=exclude_operators,
        escrow_target=escrow_target)
    return band[0] if band else None

# --- Flopscan shadow evidence (log only) ---
# Similar-escrow channel ends and typical Gn/pace are recorded for
# the already-shortlisted band so predictions can be compared with
# real outcomes before either signal is allowed near ranking. This
# code must never mutate candidate rows, reorder the band, or raise
# into the pick path: Flopscan down means one unavailable log line.
FLOPSCAN_SHADOW_WINDOW_MS = 6 * 3600_000
FLOPSCAN_SHADOW_LONG_GN = 2_000_000
_flopscan_shadow_cache = {}
_flopscan_shadow_lock = threading.Lock()


def _shadow_int(value):
    try:
        return int(float(str(value)))
    except Exception:
        return 0


def flopscan_shadow_sessions(record, now_ms=None, own_agent=None):
    """Normalize recent Flopscan sessions; drop our own channels.

    Schema (read-only miner record): work.recentSessions[] with
    paymentStatus, status, escrow (raw units), openedAt/updatedAt
    (ms), agent, capGflopsPerSec, aggregateGn, channelId.
    """
    now = time.time() * 1000 if now_ms is None else float(now_ms)
    own = str(own_agent or "").strip()
    sessions = (((record or {}).get("work") or {})
                .get("recentSessions") or [])
    out = []
    for row in sessions if isinstance(sessions, list) else []:
        if not isinstance(row, dict):
            continue
        agent = str(row.get("agent") or "")
        if own and agent == own:
            continue  # dedupe: never learn from our own channels twice
        opened = _shadow_int(row.get("openedAt"))
        if opened <= 0 or now - opened > FLOPSCAN_SHADOW_WINDOW_MS \
                or opened - now > 5 * 60_000:
            continue
        gn = _shadow_int(row.get("aggregateGn"))
        payment = str(row.get("paymentStatus") or "").upper()
        cap = row.get("capGflopsPerSec")
        cap_zero = cap is not None and _shadow_int(cap) == 0
        if payment == "PAID" and gn >= FLOPSCAN_SHADOW_LONG_GN:
            end = "paid"
        elif cap_zero and payment != "PAID":
            end = "dropped"
        elif payment == "REFUNDED":
            end = "refunded"
        else:
            end = None
        out.append({
            "channelId": str(row.get("channelId") or ""),
            "agent": agent or None,
            "escrowRaw": _shadow_int(row.get("escrow")),
            "aggregateGn": gn,
            "openedAt": opened,
            "updatedAt": _shadow_int(row.get("updatedAt")),
            "paymentStatus": payment,
            "status": str(row.get("status") or "").lower(),
            "capZero": cap_zero,
            "end": end,
        })
    return sorted(out, key=lambda s: s["openedAt"], reverse=True)


def _shadow_similar_escrow(escrow_raw, planned_escrow):
    planned_raw = int(round(float(planned_escrow or 0) * 10**18))
    if escrow_raw <= 0 or planned_raw <= 0:
        return False
    # 0.8x..1.25x planned escrow, integer arithmetic.
    return escrow_raw * 5 >= planned_raw * 4 \
        and escrow_raw * 4 <= planned_raw * 5


def flopscan_shadow_summary(sessions, planned_escrow, served_agents=()):
    """Similar-escrow ends + typical Gn/pace for one session list."""
    served = set(served_agents or ())
    ends = [s for s in sessions or []
            if s.get("end") and _shadow_similar_escrow(
                s.get("escrowRaw") or 0, planned_escrow)
            and (s["end"] == "paid" or s.get("agent") in served)]
    counts = {kind: sum(1 for s in ends if s["end"] == kind)
              for kind in ("paid", "dropped", "refunded")}
    latest3 = ends[:3]
    would_skip_miner = sum(
        1 for s in latest3 if s["end"] == "dropped") >= 2

    done = [s for s in sessions or []
            if s.get("paymentStatus") == "PAID"
            and (s.get("aggregateGn") or 0) > 0
            and ((s.get("aggregateGn") or 0) >= FLOPSCAN_SHADOW_LONG_GN
                 or s.get("agent") in served)
            and _shadow_similar_escrow(
                s.get("escrowRaw") or 0, planned_escrow)][:12]
    typical_gn = None
    typical_median_gn = None
    if len(done) >= 3:
        values = sorted(s["aggregateGn"] for s in done)
        typical_gn = round(sum(values) / len(values))
        mid = len(values) // 2
        typical_median_gn = values[mid] if len(values) % 2 \
            else round((values[mid - 1] + values[mid]) / 2)

    paces = []
    for s in done:
        minutes = ((s.get("updatedAt") or 0)
                   - (s.get("openedAt") or 0)) / 60_000
        if (s.get("aggregateGn") or 0) >= FLOPSCAN_SHADOW_LONG_GN \
                and minutes > 0:
            paces.append(s["aggregateGn"] / minutes)
    paces.sort()
    pace = None
    if paces:
        mid = len(paces) // 2
        pace = round(paces[mid] if len(paces) % 2
                     else (paces[mid - 1] + paces[mid]) / 2)
    return {
        **counts,
        "sample": len(ends),
        "wouldSkipMiner": would_skip_miner,
        "typicalGn": typical_gn,
        "typicalMedianGn": typical_median_gn,
        "typicalSample": len(done),
        "paceGnPerMin": pace,
        "paceSample": len(paces),
    }


def _shadow_median(values):
    if not values:
        return None
    ordered = sorted(values)
    mid = len(ordered) // 2
    if len(ordered) % 2:
        return ordered[mid]
    return (ordered[mid - 1] + ordered[mid]) / 2


def flopscan_shadow_onchain_stats(sessions, thresholds=None,
                                  now_ms=None):
    """Overall 6h on-chain stats for one miner (log only).

    Unlike the similar-escrow summary, this counts every recent
    session regardless of escrow size: paid / dropped / refunded
    ends, long paid (Gn >= FLOPSCAN_SHADOW_LONG_GN), still-locked
    and still-open channels, and the median voucher and duration
    of paid sessions. Voucher per paid session is
    min(escrow, Gn * 2e-8), matching the mint formula. Crossing a
    configurable threshold only adds a would-skip reason for the
    shadow log; it must never affect gate, ranking, or picks.
    A miner can look clean in the similar-escrow sample simply by
    having no similar-escrow history (2026-12-27 dtmvycmcsd:
    sample 0 at escrow 5, but 3 paid / 32 locked in 6h), which is
    exactly the blind spot this evidence closes.

    Locked channels are split by age and progress: a locked
    channel with no Gn at or past the stale age (default 90
    minutes, beyond any configured duration) is a zombie
    candidate, while a younger locked channel is normal
    in-flight work on a busy rig and must not count against the
    miner (2026-12-27 surfai / outcrop.vc false skips). Dropped
    sessions (cap 0) also carry paymentStatus LOCKED on Flopscan,
    so they are excluded from locked to avoid double counting.
    Recency matters as much as the 6h aggregate: a miner that
    paid all morning and then died still passes every ratio, so
    the age of the most recent long paid session is checked too.
    """
    cfg = dict(FLOPSCAN_SHADOW)
    if thresholds:
        cfg.update(thresholds)
    now = time.time() * 1000 if now_ms is None else float(now_ms)
    rows = list(sessions or [])
    paid = [s for s in rows if s.get("paymentStatus") == "PAID"]
    long_paid = [s for s in paid
                 if (s.get("aggregateGn") or 0)
                 >= FLOPSCAN_SHADOW_LONG_GN]
    dropped = sum(1 for s in rows if s.get("end") == "dropped")
    refunded = sum(1 for s in rows if s.get("end") == "refunded")
    # Dropped (cap=0) rows are also LOCKED; count them once.
    locked_rows = [s for s in rows
                   if s.get("paymentStatus") == "LOCKED"
                   and s.get("end") != "dropped"]
    stale_locked = sum(
        1 for s in locked_rows
        if not (s.get("aggregateGn") or 0)
        and (now - (s.get("openedAt") or now)) / 60_000
        >= cfg["staleLockedAgeMinutes"])
    fresh_locked = len(locked_rows) - stale_locked
    open_now = sum(1 for s in rows if s.get("status") == "open")
    total = len(rows)
    ends = len(paid) + dropped + refunded

    def _last_paid_age_minutes(subset):
        stamps = [max(s.get("updatedAt") or 0, s.get("openedAt") or 0)
                  for s in subset]
        stamps = [t for t in stamps if t > 0]
        if not stamps:
            return None
        return max(0.0, (now - max(stamps)) / 60_000)

    last_paid_age = _last_paid_age_minutes(paid)
    last_long_paid_age = _last_paid_age_minutes(long_paid)
    vouchers = []
    minutes = []
    for s in paid:
        gn = s.get("aggregateGn") or 0
        if gn > 0:
            escrow = (s.get("escrowRaw") or 0) / 10**18
            vouchers.append(min(escrow, gn * 2e-8) if escrow > 0
                            else gn * 2e-8)
        span = ((s.get("updatedAt") or 0)
                - (s.get("openedAt") or 0)) / 60_000
        if span > 0:
            minutes.append(span)
    median_voucher = _shadow_median(vouchers)
    median_minutes = _shadow_median(minutes)
    locked_ratio = len(locked_rows) / total if total else 0.0
    # Fresh in-flight channels are not evidence either way,
    # so they must not dilute the stale ratio: a busy rig
    # opening many new channels would otherwise mask a
    # stale majority among settled-age sessions (audit PoC
    # 2026-12-27: 10 paid + 14 stale + 26 fresh reported
    # 0.28 instead of 14/24 = 0.583).
    stale_locked_ratio = stale_locked / max(
        1, total - fresh_locked)
    bad_end_ratio = (dropped + refunded) / ends if ends else 0.0
    reasons = []
    if total < cfg["minSample6h"]:
        reasons.append("insufficient_sample_6h")
    if len(paid) < cfg["minPaid6h"]:
        reasons.append("low_paid_6h")
    if len(long_paid) < cfg["minLongPaid6h"]:
        reasons.append("low_long_paid_6h")
    if stale_locked_ratio > cfg["maxStaleLockedRatio"]:
        reasons.append("high_stale_locked_ratio")
    if bad_end_ratio > cfg["maxBadEndRatio"]:
        reasons.append("high_bad_end_ratio")
    if cfg["maxLastLongPaidAgeMinutes"] > 0 and (
            last_long_paid_age is None
            or last_long_paid_age > cfg["maxLastLongPaidAgeMinutes"]):
        reasons.append("stale_last_long_paid")
    if cfg["minMedianVoucher"] > 0 and (
            median_voucher is None
            or median_voucher < cfg["minMedianVoucher"]):
        reasons.append("low_median_voucher")
    return {
        "paid6h": len(paid),
        "longPaid6h": len(long_paid),
        "dropped6h": dropped,
        "refunded6h": refunded,
        "locked6h": len(locked_rows),
        "freshLocked6h": fresh_locked,
        "staleLocked6h": stale_locked,
        "open6h": open_now,
        "total6h": total,
        "lockedRatio": round(locked_ratio, 4),
        "staleLockedRatio": round(stale_locked_ratio, 4),
        "badEndRatio": round(bad_end_ratio, 4),
        "lastPaidAgeMinutes": (round(last_paid_age, 1)
                               if last_paid_age is not None else None),
        "lastLongPaidAgeMinutes": (
            round(last_long_paid_age, 1)
            if last_long_paid_age is not None else None),
        "medianVoucher": (round(median_voucher, 6)
                          if median_voucher is not None else None),
        "medianMinutes": (round(median_minutes, 1)
                          if median_minutes is not None else None),
        "wouldSkipOnchain": bool(reasons),
        "wouldSkipReasons": reasons,
    }


def _flopscan_shadow_operator_summary(sessions, planned_escrow,
                                      served_agents=()):
    summary = flopscan_shadow_summary(
        sessions, planned_escrow, served_agents)
    ends = [s for s in sessions or []
            if s.get("end") and _shadow_similar_escrow(
                s.get("escrowRaw") or 0, planned_escrow)
            and (s["end"] == "paid"
                 or s.get("agent") in set(served_agents or ()))]
    latest10 = ends[:10]
    summary["wouldSkipOperator"] = sum(
        1 for s in latest10 if s["end"] == "dropped") >= 6
    summary["operatorSample"] = len(ends)
    return summary


def fetch_flopscan_shadow_record(miner, base_url, timeout_seconds):
    """Fetch one Flopscan miner record.

    urllib repeatedly gets IncompleteRead from Flopscan through
    this host's proxy even though curl reads the same JSON whole
    (same failure class as flopmesh directory fetches). Prefer
    curl when present; urllib remains the portable fallback.
    """
    url = f"{base_url}/api/miners/{miner}"
    try:
        result = subprocess.run(
            ["curl", "-fsS", "--retry", "2", "--retry-delay", "1", "-m", str(max(1, int(timeout_seconds))),
             "-H", "accept: application/json",
             "-H", "user-agent: flop-multiturn-farmer-shadow/1.0",
             url],
            capture_output=True, text=True,
            timeout=max(2, int(timeout_seconds) + 2))
        if result.returncode == 0 and result.stdout.strip():
            return json.loads(result.stdout)
    except Exception:
        pass
    req = urllib.request.Request(
        url,
        headers={"accept": "application/json",
                 "user-agent": "flop-multiturn-farmer-shadow/1.0"})
    with urllib.request.urlopen(req, timeout=timeout_seconds) as resp:
        return json.load(resp)


def flopscan_shadow_observe(slot, band, pool, tier, outcomes=None,
                            now_ms=None, fetcher=None,
                            log_fn=None, metric_fn=None,
                            escrow_target=0.0):
    """Log shadow/gate evidence for the band; return summaries.

    With the hard gate off (default) the caller ignores the
    return value for picking. With it on, the caller filters the
    band through filter_band_by_flopscan_gate before spawning.
    Fetch set is the band (already gate-passing, at most five)
    plus at most one same-operator gate-passing peer per band
    operator, so operator evidence is not just one miner. Fetch
    failures are fail-soft here; the gate policy decides what
    missing evidence means.
    """
    log_fn = log_fn or log
    metric_fn = metric_fn or metric
    if not (FLOPSCAN_SHADOW["enabled"]
            or FLOPSCAN_SHADOW["gateEnabled"]) or not band:
        return []
    pick_note = ("gate evaluation" if FLOPSCAN_SHADOW["gateEnabled"]
                 else "pick unchanged")
    now = time.time() * 1000 if now_ms is None else float(now_ms)
    outcomes = outcomes if outcomes is not None else load_miner_outcomes()
    band_rows = [dict(m) for m in band if isinstance(m, dict) and m.get("miner")]
    fetch_rows = list(band_rows)
    seen = {str(m["miner"]).lower() for m in fetch_rows}
    for row in band_rows:
        operator = str(row.get("operator") or "").lower()
        if not operator:
            continue
        for peer in pool or []:
            miner = str((peer or {}).get("miner") or "")
            if miner.lower() in seen:
                continue
            if str(peer.get("operator") or "").lower() == operator:
                fetch_rows.append(dict(peer))
                seen.add(miner.lower())
                break
    fetch_rows = fetch_rows[:10]

    def load(row):
        miner = str(row["miner"])
        with _flopscan_shadow_lock:
            hit = _flopscan_shadow_cache.get(miner)
            if hit and now - hit["at"] < \
                    FLOPSCAN_SHADOW["cacheSeconds"] * 1000:
                return miner, hit["sessions"], True, None
        try:
            if fetcher is not None:
                record = fetcher(miner)
            else:
                record = fetch_flopscan_shadow_record(
                    miner, FLOPSCAN_SHADOW["baseUrl"],
                    FLOPSCAN_SHADOW["timeoutSeconds"])
            sessions = flopscan_shadow_sessions(
                record, now_ms=now, own_agent=ADDR)
        except Exception as e:
            return miner, None, False, str(e)[:120]
        with _flopscan_shadow_lock:
            _flopscan_shadow_cache[miner] = {
                "at": now, "sessions": sessions}
            # Bound memory: shadow cache is evidence, not state.
            while len(_flopscan_shadow_cache) > 128:
                oldest = min(_flopscan_shadow_cache,
                             key=lambda k: _flopscan_shadow_cache[k]["at"])
                del _flopscan_shadow_cache[oldest]
        return miner, sessions, False, None

    loaded = {}
    try:
        with concurrent.futures.ThreadPoolExecutor(
                max_workers=min(2, len(fetch_rows))) as ex:
            for miner, sessions, cached, error in ex.map(load, fetch_rows):
                loaded[miner] = {
                    "sessions": sessions, "cached": cached,
                    "error": error}
    except Exception as e:
        log_fn(f"[flopscan-shadow] w{slot} unavailable "
               f"({str(e)[:120]}); {pick_note}")
        return []

    served = {s["agent"] for item in loaded.values()
              for s in (item["sessions"] or [])
              if s.get("end") == "paid" and s.get("agent")}
    by_operator = {}
    for row in fetch_rows:
        item = loaded.get(str(row["miner"])) or {}
        if item.get("sessions") is None:
            continue
        operator = str(row.get("operator") or row["miner"]).lower()
        by_operator.setdefault(operator, []).extend(item["sessions"])
    for sessions in by_operator.values():
        sessions.sort(key=lambda s: s["openedAt"], reverse=True)

    summaries = []
    for row in band_rows:
        miner = str(row["miner"])
        item = loaded.get(miner) or {}
        plan = canonical_job_plan(
            row, tier, outcomes, escrow_target=escrow_target) or {}
        planned = plan.get("plannedEscrow") or tier
        if item.get("sessions") is None:
            log_fn(f"[flopscan-shadow] w{slot} miner={miner} "
                   f"operator={row.get('operator')} "
                   f"plannedEscrow={planned} unavailable "
                   f"({item.get('error') or 'no record'}); {pick_note}")
            continue
        summary = flopscan_shadow_summary(
            item["sessions"], planned, served)
        onchain = flopscan_shadow_onchain_stats(
            item["sessions"], now_ms=now)
        operator = str(row.get("operator") or miner).lower()
        operator_summary = _flopscan_shadow_operator_summary(
            by_operator.get(operator) or [], planned, served)
        operator_miners = sum(
            1 for r in fetch_rows
            if str(r.get("operator") or r["miner"]).lower() == operator
            and (loaded.get(str(r["miner"])) or {}).get("sessions")
            is not None)
        record = {
            "kind": "flopscan-shadow", "slot": slot, "miner": miner,
            "operator": row.get("operator"),
            "plannedEscrow": planned, **summary, **onchain,
            "wouldSkipOperator": operator_summary["wouldSkipOperator"],
            "operatorSample": operator_summary["operatorSample"],
            "operatorMiners": operator_miners,
            "cached": item["cached"],
        }
        summaries.append(record)
        log_fn(
            f"[flopscan-shadow] w{slot} miner={miner} "
            f"operator={row.get('operator')} plannedEscrow={planned} "
            f"likeEscrow paid={summary['paid']} "
            f"dropped={summary['dropped']} "
            f"refunded={summary['refunded']} sample={summary['sample']} "
            f"wouldSkipMiner={str(summary['wouldSkipMiner']).lower()} "
            f"wouldSkipOperator="
            f"{str(operator_summary['wouldSkipOperator']).lower()} "
            f"operatorSample={operator_summary['operatorSample']} "
            f"operatorMiners={operator_miners} "
            f"typicalGn={summary['typicalGn']} "
            f"typicalMedianGn={summary['typicalMedianGn']} "
            f"typicalSample={summary['typicalSample']} "
            f"paceGnMin={summary['paceGnPerMin']} "
            f"paceSample={summary['paceSample']} "
            f"onchain6h paid={onchain['paid6h']} "
            f"longPaid={onchain['longPaid6h']} "
            f"dropped={onchain['dropped6h']} "
            f"refunded={onchain['refunded6h']} "
            f"locked={onchain['locked6h']} "
            f"freshLocked={onchain['freshLocked6h']} "
            f"staleLocked={onchain['staleLocked6h']} "
            f"open={onchain['open6h']} total={onchain['total6h']} "
            f"lockedRatio={onchain['lockedRatio']} "
            f"staleLockedRatio={onchain['staleLockedRatio']} "
            f"lastPaidAgeMin={onchain['lastPaidAgeMinutes']} "
            f"lastLongPaidAgeMin={onchain['lastLongPaidAgeMinutes']} "
            f"badEndRatio={onchain['badEndRatio']} "
            f"medianVoucher={onchain['medianVoucher']} "
            f"medianMinutes={onchain['medianMinutes']} "
            f"wouldSkipOnchain="
            f"{str(onchain['wouldSkipOnchain']).lower()} "
            f"reasons={','.join(onchain['wouldSkipReasons']) or 'none'} "
            f"cached={str(item['cached']).lower()}; {pick_note}")
        try:
            metric_fn(record)
        except Exception:
            pass
    return summaries


def filter_band_by_flopscan_gate(band, summaries, gate_enabled=None,
                                 fail_closed=None):
    """Apply the optional Flopscan hard gate to a shortlisted band.

    Returns (kept_rows, rejected) where rejected entries carry
    miner/operator/reasons/unavailable. The gate is off by
    default: shadow evidence stays log-only and the band is
    returned unchanged. When enabled, a miner whose 6h on-chain
    summary says wouldSkipOnchain is removed before any spend
    process spawns. A miner with no summary (Flopscan fetch
    failed or no record) is unavailable evidence, not a proven
    zombie: it is kept under the default fail-soft policy and
    removed only when fail_closed is explicitly enabled. The
    caller cools down would-skip miners, never unavailable ones.
    """
    if gate_enabled is None:
        gate_enabled = FLOPSCAN_SHADOW["gateEnabled"]
    if fail_closed is None:
        fail_closed = FLOPSCAN_SHADOW["gateFailClosed"]
    rows = list(band or [])
    if not gate_enabled:
        return rows, []
    by_miner = {}
    for summary in summaries or []:
        miner = str((summary or {}).get("miner") or "").lower()
        if miner:
            by_miner[miner] = summary
    kept = []
    rejected = []
    for row in rows:
        miner = str((row or {}).get("miner") or "")
        summary = by_miner.get(miner.lower())
        if summary is None:
            if fail_closed:
                rejected.append({
                    "miner": miner,
                    "operator": (row or {}).get("operator"),
                    "reasons": ["flopscan_unavailable"],
                    "unavailable": True,
                })
            else:
                kept.append(row)
        elif summary.get("wouldSkipOnchain"):
            rejected.append({
                "miner": miner,
                "operator": (row or {}).get("operator"),
                "reasons": list(summary.get("wouldSkipReasons") or []),
                "unavailable": False,
            })
        else:
            kept.append(row)
    return kept, rejected


def other_slot_open_pending(slot):
    """Slot whose open tx outcome is unproven (journal prepared/
    submitted, no channelId yet), or None. New opens must wait:
    open_lock is in-process only, so a supervisor restart orphaning
    a spend loses the stagger and the next slot can prepare with
    the same nonce (2026-12-24 w1 nonce78 prepared, w0 launched).
    Confirmed channels do not block: stagger releases at proof.
    Scan every configured slot (MAX_PARALLEL may exceed the
    historical eight) and keep covering the first eight slots, so
    an orphan from a wider earlier configuration stays visible."""
    for s2 in known_journal_slots():
        if s2 == slot:
            continue
        state, channel_id = journal_state(s2)
        if state in ("prepared", "submitted") and not channel_id:
            return s2
    if slot != 0:
        legacy = f"{FLOP_DIR}/open-journal.json"
        try:
            with open(legacy) as f:
                j = json.load(f)
            if j.get("state") in ("prepared", "submitted") and not j.get("channelId"):
                return 0
        except Exception:
            pass
    return None

def journal_miner(slot):
    try:
        with open(journal_path(slot)) as f:
            j = json.load(f)
        if j.get("state") in TERMINAL_FAIL_STATES or j.get("state") in ("dead", "settled"):
            return None
        return j.get("miner")
    except Exception:
        return None

def journal_state(slot):
    try:
        with open(journal_path(slot)) as f:
            j = json.load(f)
        return j.get("state"), j.get("channelId")
    except Exception:
        return None, None

def _read_json_dict(path):
    try:
        with open(path) as f:
            j = json.load(f)
        return j if isinstance(j, dict) else None
    except Exception:
        return None

def journal_record(slot):
    return _read_json_dict(journal_path(slot))

def _journal_is_terminal(j):
    return not j or j.get("state") in TERMINAL_FAIL_STATES or \
        j.get("state") in ("dead", "settled")

def open_intent_path(slot):
    return f"{FLOP_DIR}/open-intent-w{slot}.json"

def write_open_intent(slot, candidates, escrow=None):
    """Persist pick intent BEFORE launching spend.

    Restart race 2026-12-25: supervisor restarted while an orphan
    W2 spend was pre-journal; the new supervisor's W1 saw no W2
    journal miner and picked the same miner/operator. Journal
    exclusion alone cannot cover pre-journal spends. The intent
    file is written inside open_lock before the spend process
    starts and kept for the whole spend, so a restarted supervisor
    reserves every candidate miner/operator the orphan may open.
    No secrets: miner/operator/endpoint/escrow only."""
    rows = []
    for m in candidates or []:
        if isinstance(m, dict):
            rows.append({"miner": m.get("miner"),
                         "operator": m.get("operator"),
                         "endpoint": m.get("endpoint")})
        elif m:
            rows.append({"miner": str(m), "operator": None,
                         "endpoint": None})
    payload = {"slot": slot, "supervisorPid": os.getpid(),
               "createdAt": time.time(), "escrow": escrow,
               "candidates": rows}
    os.makedirs(FLOP_DIR, exist_ok=True)
    path = open_intent_path(slot)
    tmp = f"{path}.tmp-{os.getpid()}-{threading.get_ident()}"
    with open(tmp, "w") as f:
        json.dump(payload, f, indent=1)
        f.flush(); os.fsync(f.fileno())
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)
    return path

def narrow_open_intent(slot, journal=None):
    """Shrink a slot intent to the one proven channel (audit H3).

    The intent reserves every candidate operator while the open
    outcome is unproven, which is required pre-journal: an orphan
    spend may still open any candidate. Once the journal is
    confirmed with a channelId, exactly one miner/operator is
    proven, and keeping the other candidates reserved starves
    parallel slots for the whole channel lifetime. Returns True
    when the intent was narrowed (or already narrow).
    """
    journal = journal_record(slot) if journal is None else journal
    if not journal or journal.get("state") != "confirmed" \
            or not journal.get("channelId") or not journal.get("miner"):
        return False
    intent = read_open_intent(slot)
    if not intent:
        return True
    miner = str(journal["miner"])
    candidates = intent.get("candidates") or []
    if len(candidates) == 1 and str(
            candidates[0].get("miner") or "").lower() == miner.lower():
        return True
    match = next((c for c in candidates
                  if str(c.get("miner") or "").lower() == miner.lower()),
                 {})
    intent["candidates"] = [{
        "miner": miner,
        "operator": journal.get("operator") or match.get("operator"),
        "endpoint": journal.get("endpoint") or match.get("endpoint"),
    }]
    intent["channelId"] = journal.get("channelId")
    intent["narrowedAt"] = time.time()
    path = open_intent_path(slot)
    tmp = f"{path}.tmp-{os.getpid()}-{threading.get_ident()}"
    try:
        os.makedirs(FLOP_DIR, exist_ok=True)
        with open(tmp, "w") as f:
            json.dump(intent, f, indent=1)
            f.flush(); os.fsync(f.fileno())
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except Exception:
            pass
        return False
    return True

def clear_open_intent(slot):
    try:
        os.unlink(open_intent_path(slot))
    except FileNotFoundError:
        pass
    except Exception:
        pass

def read_open_intent(slot):
    try:
        with open(open_intent_path(slot)) as f:
            j = json.load(f)
        return j if isinstance(j, dict) else None
    except Exception:
        return None

def _pid_alive(pid):
    try:
        pid = int(pid)
    except Exception:
        return False
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except Exception:
        return False

def parse_spend_cmdline(raw):
    """Parse a spend_multiturn cmdline (bytes NUL-separated or str)
    into slot/journal/miners. Pure, for restart-race tests."""
    if isinstance(raw, bytes):
        parts = [p.decode(errors="replace")
                 for p in raw.split(b"\0") if p]
    else:
        parts = str(raw or "").split()
    if not any("spend_multiturn.mjs" in p for p in parts):
        return None
    out = {"slot": None, "journal": None, "miners": []}
    i = 0
    while i < len(parts):
        p = parts[i]
        nxt = parts[i + 1] if i + 1 < len(parts) else None
        if p == "--slot" and nxt is not None:
            try:
                out["slot"] = int(nxt)
            except Exception:
                pass
            i += 2; continue
        if p == "--journal" and nxt:
            out["journal"] = nxt
            m = re.search(r"journal-w(\d+)\.json$", nxt)
            if m and out["slot"] is None:
                out["slot"] = int(m.group(1))
            i += 2; continue
        if p == "--miner" and nxt:
            out["miners"].append(nxt)
            i += 2; continue
        if p == "--miner-candidates" and nxt:
            out["miners"].extend(
                x for x in nxt.split(",") if x)
            i += 2; continue
        i += 1
    out["miners"] = list(dict.fromkeys(out["miners"]))
    return out

def external_spend_processes():
    """Spend processes not parented by this supervisor.

    A restarted supervisor must see orphan/manual spends even
    before they write a journal; cmdline carries --miner /
    --miner-candidates and --slot/--journal. Children of this
    supervisor are excluded (their intent/journal already reserve
    the operator, and counting them here would self-block)."""
    out = []
    if not os.path.isdir("/proc"):
        return out
    me = os.getpid()
    for name in os.listdir("/proc"):
        if not name.isdigit() or int(name) == me:
            continue
        try:
            with open(f"/proc/{name}/cmdline", "rb") as f:
                parsed = parse_spend_cmdline(f.read())
            if not parsed:
                continue
            with open(f"/proc/{name}/stat") as f:
                stat = f.read().rsplit(") ", 1)[-1].split()
            ppid = int(stat[1])
            if ppid == me:
                continue
            out.append({"pid": int(name), "ppid": ppid, **parsed})
        except Exception:
            continue
    return out


def _journal_channel_expiry_block(j):
    """Proven channel expiry block from journal fields, or None."""
    if not isinstance(j, dict):
        return None
    for key in ("expiryBlock", "expiresAtBlock"):
        try:
            if j.get(key):
                return int(j[key])
        except Exception:
            pass
    retired = j.get("retired") or {}
    try:
        if retired.get("expiryBlock"):
            return int(retired["expiryBlock"])
    except Exception:
        pass
    try:
        opened = j.get("openedAt")
        duration = j.get("maxDuration")
        if opened and duration:
            return int(opened) + int(duration)
    except Exception:
        pass
    return None

def _journal_channel_expired(j, current_block):
    """True only with primary evidence: current block past expiry.

    A confirmed journal whose channel is proven past
    openedAt+maxDuration (or its recorded expiryBlock) can never
    serve again, so it must not reserve its miner/operator
    forever. The journal itself is never deleted here; escrow
    recovery stays exact-channel and fee-checked (bugfix 1).
    """
    expiry = _journal_channel_expiry_block(j)
    if expiry is None or current_block is None:
        return False
    try:
        return int(current_block) > expiry
    except Exception:
        return False

_finalized_block_cache = {"at": 0.0, "block": None}

def finalized_block_number():
    """Finalized head number, cached 25s; None when unreadable."""
    now = time.time()
    if now - _finalized_block_cache["at"] < 25:
        return _finalized_block_cache["block"]
    def rpc(url, method, params=None):
        req = urllib.request.Request(
            url,
            data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": method,
                             "params": params or []}).encode(),
            headers={"content-type": "application/json",
                     "user-agent": "flop-supervisor/1.0"})
        with urllib.request.urlopen(req, timeout=20) as r:
            return json.load(r)["result"]
    block = None
    for url in HTTPS_RPC_URLS:
        try:
            genesis = rpc(url, "chain_getBlockHash", [0])
            if str(genesis).lower() != TESTNET_GENESIS:
                continue
            fin = rpc(url, "chain_getFinalizedHead")
            block = int(rpc(url, "chain_getHeader", [fin])["number"], 16)
            break
        except Exception:
            continue
    _finalized_block_cache.update(at=now, block=block)
    return block

def reserved_miners_operators(slot, rows=None, external=None, current_block=None):
    """Miners/operators other slots already own.

    Sources, strongest first: nonterminal journals, persisted
    open intents, and external spend cmdlines. Returns
    (miners, operators, blockers). A blocker means an external
    spend exists whose operator cannot be proven from intent,
    journal, or the current directory rows: fail closed and do
    not open until it finishes or becomes attributable."""
    miners = set()
    operators = set()
    blockers = []
    row_by_miner = {}
    for m in rows or []:
        if m.get("miner"):
            row_by_miner[str(m["miner"]).lower()] = m
    external = external_spend_processes() if external is None else external
    external_slots = {p.get("slot") for p in external}
    # Same coverage as other_slot_open_pending: every configured
    # slot, plus the first eight for orphans from a wider config.
    for s2 in known_journal_slots():
        if s2 == slot:
            continue
        j = journal_record(s2)
        # Inactive slot (outside MAX_PARALLEL) with a channel proven
        # past expiry: no longer blocks its miner/operator. Journal
        # is preserved; only the reservation ends (bugfix 1).
        expired_inactive = bool(
            s2 >= MAX_PARALLEL and j
            and j.get("state") == "confirmed"
            and _journal_channel_expired(
                j, current_block if current_block is not None
                else finalized_block_number()))
        if expired_inactive:
            continue
        if j and not _journal_is_terminal(j):
            if j.get("miner"):
                jm = str(j["miner"]).lower()
                miners.add(jm)
                op = j.get("operator") or (row_by_miner.get(jm) or {}).get("operator")
                if op:
                    operators.add(str(op).lower())
            elif j.get("operator"):
                operators.add(str(j["operator"]).lower())
        intent = read_open_intent(s2)
        if intent:
            journal_active = bool(j and not _journal_is_terminal(j))
            active = (
                s2 in external_slots
                or _pid_alive(intent.get("supervisorPid"))
                or journal_active)
            if active and j and j.get("state") == "confirmed" \
                    and j.get("channelId") and j.get("miner"):
                # Proven channel: only its miner/operator stay
                # reserved. The other intent candidates were never
                # opened and must not starve parallel slots (H3);
                # this also covers an orphan spend after a
                # supervisor restart. Narrow the persisted intent
                # so later readers see the same reservation.
                narrow_open_intent(s2, j)
                jm = str(j["miner"]).lower()
                miners.add(jm)
                op = j.get("operator") or (row_by_miner.get(jm) or {}).get("operator")
                if op:
                    operators.add(str(op).lower())
            elif active:
                for c in intent.get("candidates") or []:
                    if c.get("miner"):
                        miners.add(str(c["miner"]).lower())
                    if c.get("operator"):
                        operators.add(str(c["operator"]).lower())
            elif time.time() - float(intent.get("createdAt") or 0) > 900:
                # Supervisor died before launch, no orphan spend,
                # journal terminal/absent: stale intent must not
                # reserve an operator forever.
                clear_open_intent(s2)
    for p in external:
        if p.get("slot") == slot:
            continue
        proc_miners = [str(x).lower() for x in p.get("miners") or []]
        ext_journal = journal_record(p.get("slot")) \
            if p.get("slot") is not None else _read_json_dict(p.get("journal"))
        if ext_journal and ext_journal.get("state") == "confirmed" \
                and ext_journal.get("channelId") \
                and ext_journal.get("miner"):
            # Orphan spend with a proven channel: its cmdline still
            # lists every pre-open candidate, but only the proven
            # miner/operator are actually taken (H3).
            proc_miners = [str(ext_journal["miner"]).lower()]
        miners.update(proc_miners)
        known_ops = set()
        for miner in proc_miners:
            row = row_by_miner.get(miner)
            if row and row.get("operator"):
                known_ops.add(str(row["operator"]).lower())
            j = journal_record(p.get("slot")) \
                if p.get("slot") is not None else None
            if j and str(j.get("miner") or "").lower() == miner \
                    and j.get("operator"):
                known_ops.add(str(j["operator"]).lower())
            intent = read_open_intent(p.get("slot")) \
                if p.get("slot") is not None else None
            for c in (intent or {}).get("candidates") or []:
                if str(c.get("miner") or "").lower() == miner \
                        and c.get("operator"):
                    known_ops.add(str(c["operator"]).lower())
        if not proc_miners:
            # Resume spends carry no --miner flag: the command line
            # only names the slot and journal. A nonterminal journal
            # for that slot is primary attribution for the orphan's
            # miner and operator, so reserve both instead of
            # fail-closing every other slot until the orphan exits.
            # Without that journal proof the spend stays unattributed
            # and still blocks new opens.
            j = journal_record(p.get("slot")) \
                if p.get("slot") is not None else None
            if j and not _journal_is_terminal(j) \
                    and j.get("miner") and j.get("operator"):
                miners.add(str(j["miner"]).lower())
                known_ops.add(str(j["operator"]).lower())
        operators.update(known_ops)
        if proc_miners and not known_ops:
            blockers.append(
                f"external spend pid={p.get('pid')} slot={p.get('slot')} "
                "operator unknown")
        if not proc_miners and not known_ops:
            blockers.append(
                f"external spend pid={p.get('pid')} slot={p.get('slot')} "
                "miner unknown")
    return miners, operators, blockers

def pre_open_exit_decision(parsed, journal_before, journal_after):
    """True for a spend exit that provably opened nothing (H12).

    Preflight, fee-ceiling, and low-balance exits happen before
    any signature: no channel, no escrow, no miner failure
    evidence. They require a short retry sleep, never a channel
    failure count toward the one-hour circuit breaker. The
    journal must be unchanged from before launch; a changed
    journal means value may have moved and the normal terminal
    handling applies.
    """
    if not parsed or not (parsed.get("preflightStop")
                          or parsed.get("feeCeilingStop")
                          or parsed.get("lowBalanceStop")):
        return False
    return tuple(journal_before or (None, None)) == \
        tuple(journal_after or (None, None))

def failure_class(reason):
    """Normalize terminal channel failures for the adaptive
    circuit breaker. Distinct classes are distinct evidence: a
    miner inference/retirement failure and a capacity-reservation
    release caused by delayed open evidence should not pause every
    slot for an hour when operators also differ."""
    text = str(reason or "").lower()
    for name in ("retired-cap0", "retired-session", "ack-timeout",
                 "allowance-impossible", "expired-open",
                 "close-unknown", "closed-unverified"):
        if name in text:
            return name
    if "ack timed out" in text:
        return "ack-timeout"
    if "spend terminal" in text:
        return "spend-terminal"
    return "other"

def record_channel_failure(slot, reason, channel_id=None,
                           operator=None, now_ts=None, escrow=None):
    """Count a terminal channel failure toward the adaptive
    circuit breaker, deduped by channelId so a supervisor restart
    between the terminal journal write and this count cannot
    double-count or lose it.

    Live 2026-12-25: mtk984-hash retired-session (inference 500,
    then retirement 409) and tlaumonier-bc retired-cap0
    (reservation released after delayed open evidence) tripped the
    old any-two-failures breaker and paused all opens for one hour,
    even though operator and failure class differed and the cause
    of the second was already fixed. Idle slots mint zero, so the
    global pause now requires repeated evidence of the same
    operator OR the same failure class within one hour. Unknown
    operator evidence keeps the old fail-closed behavior. Ack
    timeout on the RESUME path still counts; it previously counted
    nothing and replacements opened before any evaluation
    (2026-12-24). Returns True when the breaker tripped."""
    now_ts = time.time() if now_ts is None else float(now_ts)
    if operator is None:
        try:
            operator = (journal_record(slot) or {}).get("operator")
        except Exception:
            operator = None
    operator = str(operator or "").strip().lower() or None
    klass = failure_class(reason)
    if klass == "closed-unverified":
        # The channel is proven Closed on chain; only the voucher
        # mint read is unverified, usually because both readers are
        # returning 503. That is verification-infrastructure
        # evidence, not miner failure evidence. Two channels can
        # close during one reader outage; treating that shared
        # outage as repeated miner failure would pause every open.
        # Preserve the journal for mint reconciliation, dedupe the
        # channel, but do not count it toward the breaker.
        with state_lock:
            st = load_state()
            counted = st.get("countedFailureChannels") or []
            if channel_id and channel_id not in counted:
                st["countedFailureChannels"] = (
                    counted + [channel_id])[-50:]
                save_state(st)
        log(f"w{slot} closed-unverified recorded for mint "
            f"reconcile ({reason}; operator={operator or 'unknown'}); "
            "not counted toward circuit breaker")
        return False
    tripped = False
    adaptive_no_pause = False
    with state_lock:
        st = load_state()
        counted = st.get("countedFailureChannels") or []
        if channel_id and channel_id in counted:
            # Stop-loss has its own channel dedupe; replaying it here
            # covers a restart between breaker and stop-loss writes.
            try:
                record_slot_escrow_outcome(
                    slot, journal_escrow(slot) if escrow is None else escrow,
                    False, channel_id=channel_id, reason=reason,
                    now_ts=now_ts)
            except Exception:
                pass
            return False
        if channel_id:
            counted = (counted + [channel_id])[-50:]
            st["countedFailureChannels"] = counted
        events = [e for e in (st.get("failureEvents") or [])
                  if isinstance(e, dict)
                  and now_ts - float(e.get("at") or 0) <= 3600]
        same_operator = bool(operator and any(
            str(e.get("operator") or "").lower() == operator
            for e in events))
        same_class = any(e.get("class") == klass for e in events)
        events.append({
            "channelId": channel_id,
            "operator": operator,
            "class": klass,
            "reason": str(reason),
            "at": now_ts,
        })
        st["failureEvents"] = events[-50:]
        st["channelsFailed"] = st.get("channelsFailed", 0) + 1
        st["consecFail"] = st.get("consecFail", 0) + 1
        if same_operator or same_class or (
                operator is None and st["consecFail"] >= 2):
            st["stopUntil"] = now_ts + 3600
            st["consecFail"] = 0
            tripped = True
        elif st["consecFail"] >= 2:
            adaptive_no_pause = True
        save_state(st)
    log(f"w{slot} channel failure counted ({reason}; "
        f"operator={operator or 'unknown'} class={klass})"
        + ("; circuit breaker: pause opens for 1h" if tripped else
           "; adaptive breaker: no global pause "
           "(different operator/class)" if adaptive_no_pause else ""))
    try:
        record_slot_escrow_outcome(
            slot, journal_escrow(slot) if escrow is None else escrow,
            False,
            channel_id=channel_id, reason=reason, now_ts=now_ts)
    except Exception:
        pass
    return tripped

def spend_cmd(slot, miner=None, escrow=None, candidates=None,
              min_voucher_est=None, escrow_target=0.0, resume_only=False,
              direct=False):
    if escrow is None:
        escrow = journal_escrow(slot)
    cmd = ["node", "spend_multiturn.mjs",
           *spend_args(escrow, min_voucher_est=min_voucher_est,
                       escrow_target=escrow_target),
           *(direct_spend_args() if direct and DIRECT else []),
           "--slot", str(slot), "--journal", journal_path(slot)]
    if resume_only:
        cmd.append("--resume-only")
    cand = [str(c) for c in (candidates or []) if c]
    if len(cand) > 1:
        # Quality-band set: spend probes live mailbox offers inside
        # this exact supervisor-gated set and defers force-open while
        # a later candidate may hold a signed offer. No fallthrough
        # outside the set (2026-12-24 unranked fallthrough ack timeout
        # is why the set is explicit, not open preference).
        cmd += ["--miner", cand[0], "--miner-candidates", ",".join(cand)]
    elif miner and direct:
        cmd += ["--miner", miner]
    elif miner:
        # Strict single: exact pick, no fallthrough. A strict pick
        # that flaps out of the gate fails pre-open and the
        # supervisor re-picks.
        cmd += ["--miner", miner, "--strict-miner"]
    return cmd

class RepickMiner(Exception):
    """Chosen miner was taken by another slot between pick and
    open_lock; re-pick from a fresh directory, no escrow moved."""

def auto_recover_command(exclude_channel_ids=(), include_channel_ids=()):
    """Exact recovery command: never force, fee check stays in
    recover.mjs (fee + tip must be below escrow). Channels owned
    by active slots are excluded by exact id so a sweep can never
    timeout a channel a worker is still serving or closing.
    Optional include_channel_ids surfaces local PendingAck/expired
    channels omitted by reader APIs."""
    cmd = ["node", "recover.mjs"]
    excluded = set()
    for channel_id in exclude_channel_ids or ():
        if channel_id:
            s = str(channel_id)
            excluded.add(s.lower())
            cmd += ["--exclude-channel", s]
    seen_inc = set()
    for channel_id in include_channel_ids or ():
        if not channel_id:
            continue
        s = str(channel_id)
        low = s.lower()
        if low in excluded or low in seen_inc:
            continue
        if re.match(r"^0x[0-9a-f]{64}$", low):
            seen_inc.add(low)
            cmd += ["--channel", s]
    return cmd


_UNSET = object()


def open_intent_blocks_auto_recover(slot, intent=_UNSET, journal=_UNSET):
    """True only for a genuinely unproven open.

    The persisted intent is kept for the whole spend so a restarted
    supervisor reserves the slot's miner/operator, but once the
    journal is confirmed with a channelId the open transaction has
    landed and its nonce is consumed: the slot is serving,
    waiting on allowance, or closing, none of which races a
    recovery transaction (the sweep holds open_lock, and
    recover.mjs serialises on the nonce lock). Blocking on a
    confirmed intent starved the sweep for the whole channel
    lifetime and left eligible expired channels unrefunded.
    An intent with no confirmed journal may still be between pick
    and open proof, so it keeps blocking."""
    intent = read_open_intent(slot) if intent is _UNSET else intent
    if not intent:
        return False
    journal = journal_record(slot) if journal is _UNSET else journal
    if journal and journal.get("state") == "confirmed" \
            and journal.get("channelId"):
        return False
    return True


def clear_stale_open_intents(external=None, now_ts=None):
    """Drop intents a dead supervisor left behind. Call with open_lock.

    Worker scans do this too, but none scan under OPEN_PAUSED, so one
    leftover stopped every recovery sweep. Only intents that can no
    longer lead to an open go: not written by this process, older than
    15 minutes, no spend running for the slot, and a journal that is
    absent or finished."""
    now_ts = time.time() if now_ts is None else now_ts
    cleared = []
    for slot in known_journal_slots():
        intent = read_open_intent(slot)
        if not intent or intent.get("supervisorPid") == os.getpid():
            continue
        try:
            age = now_ts - float(intent.get("createdAt") or 0)
        except (TypeError, ValueError):
            continue
        if age <= 900:
            continue
        # An unreadable journal proves nothing; journal_record() would
        # report it like an absent one.
        if os.path.exists(journal_path(slot)):
            journal = journal_record(slot)
            if not journal or not _journal_is_terminal(journal):
                continue
        if external is None:
            external = external_spend_processes()
        # A spend that names neither slot nor journal could be anyone's.
        if any(p.get("slot") == slot
               or (p.get("slot") is None and not p.get("journal"))
               for p in external):
            continue
        clear_open_intent(slot)
        cleared.append(slot)
        log(f"w{slot} cleared an open intent left by an earlier supervisor")
    return cleared


def active_slot_channel_ids():
    """Confirmed channel ids owned by active slots, for exclusion
    from auto-recover sweeps. Inactive slots are not excluded: a
    confirmed channel there may be exactly the expired escrow the
    sweep exists to refund."""
    ids = []
    for s in range(MAX_PARALLEL):
        if s in SKIP_SLOTS:
            continue
        j = journal_record(s)
        if j and j.get("state") == "confirmed" and j.get("channelId"):
            channel_id = str(j["channelId"])
            if channel_id not in ids:
                ids.append(channel_id)
    if 0 not in SKIP_SLOTS:
        try:
            with open(f"{FLOP_DIR}/open-journal.json") as f:
                lj = json.load(f)
            if lj and lj.get("state") == "confirmed" and lj.get("channelId"):
                cid = str(lj["channelId"])
                if cid not in ids:
                    ids.append(cid)
        except Exception:
            pass
    return ids


def local_recover_channel_ids(exclude_channel_ids=(), max_metrics=50):
    """Collect recent locally-known channel ids (expired-open /
    close-unknown journals + recent channel-open metrics) so
    auto-recover can find PendingAck channels omitted by reader APIs."""
    excluded = {str(c).lower() for c in (exclude_channel_ids or ()) if c}
    found = []
    seen = set()
    def _add(cid):
        if not cid:
            return
        s = str(cid).strip()
        low = s.lower()
        if low in excluded or low in seen:
            return
        if re.match(r"^0x[0-9a-f]{64}$", low):
            seen.add(low)
            found.append(s)
    for s in known_journal_slots():
        j = journal_record(s)
        if not j or not j.get("channelId"):
            continue
        st = j.get("state")
        if st in ("expired-open", "close-unknown", "retired-cap0", "retired-session") \
                or (st == "confirmed" and (s >= MAX_PARALLEL or s in SKIP_SLOTS)):
            _add(j["channelId"])
    try:
        if os.path.isfile(METRICS):
            recent = []
            with open(METRICS) as mf:
                for line in mf:
                    if '"channel-open"' not in line:
                        continue
                    try:
                        rec = json.loads(line)
                    except Exception:
                        continue
                    if rec.get("kind") == "channel-open" and rec.get("channelId"):
                        recent.append(rec["channelId"])
            for cid in reversed(recent[-max_metrics:]):
                _add(cid)
    except Exception:
        pass
    return found


def reconcile_inactive_prepared_journals():
    """Reconcile prepared/submitted journals left on inactive slots
    (>= MAX_PARALLEL or in SKIP_SLOTS) using --resume-only so they
    cannot deadlock active slots and auto-recover forever."""
    reconciled = []
    for s in known_journal_slots():
        if s < MAX_PARALLEL and s not in SKIP_SLOTS:
            continue
        state, channel_id = journal_state(s)
        if state not in ("prepared", "submitted") or channel_id:
            continue
        if external_process("spend_multiturn.mjs", journal_path(s)):
            continue
        log(f"[inactive-reconcile] slot={s} has {state} journal on inactive slot; running --resume-only")
        try:
            cmd = spend_cmd(s, resume_only=True)
            ec, _ = run_segment(f"reconcile-inactive-w{s}", cmd, timeout=300)
            reconciled.append((s, ec))
        except Exception as e:
            log(f"[inactive-reconcile] slot={s} error: {e!r}")
    return reconciled


def auto_recover_once(runner=None, lock=None, pending_check=None):
    """Run one single-flight auto-recover sweep when safe.

    The sweep must hold open_lock so its transaction can never
    race an open/close transaction for the account nonce. If the
    lock is busy or any slot has an unproven open, skip this tick.
    The passphrase is fed through stdin by run_segment; it is
    never placed in argv or the environment.
    """
    if not AUTO_RECOVER.get("enabled"):
        return "disabled"
    sweep_lock = lock or _auto_recover_lock
    if not sweep_lock.acquire(blocking=False):
        log("[auto-recover] skip: sweep already running")
        return "already-running"
    try:
        if runner is None and external_process("recover.mjs"):
            log("[auto-recover] skip: external recover.mjs already running")
            return "external-running"
        # A direct watch can hold the lock for minutes, so queue behind
        # it instead of skipping every sweep.
        if not (open_lock.acquire(timeout=DIRECT["wait"] + 120)
                if DIRECT else open_lock.acquire(blocking=False)):
            log("[auto-recover] skip: open_lock busy")
            return "open-lock-busy"
        try:
            pending = (pending_check or
                       (lambda: other_slot_open_pending(-1)))()
            if pending is not None and runner is None and (
                    pending >= MAX_PARALLEL or pending in SKIP_SLOTS):
                reconcile_inactive_prepared_journals()
                pending = (pending_check or
                           (lambda: other_slot_open_pending(-1)))()
            if pending is not None:
                log(f"[auto-recover] skip: open pending slot={pending}")
                return "open-pending"
            clear_stale_open_intents()
            # Only a genuinely unproven open blocks the sweep: an
            # intent whose journal is already confirmed is a live
            # channel in turns/allowance/close, not an open race.
            intent_slot = next(
                (s for s in known_journal_slots()
                 if open_intent_blocks_auto_recover(s)), None)
            if intent_slot is not None:
                log("[auto-recover] skip: open intent "
                    f"slot={intent_slot}")
                return "open-intent"
            active_ids = active_slot_channel_ids()
            local_ids = local_recover_channel_ids(active_ids)
            cmd = auto_recover_command(active_ids, include_channel_ids=local_ids)
            log("[auto-recover] sweep start (fee-checked, no --force)")
            if runner is not None:
                result = runner(cmd)
            else:
                result = run_segment("auto-recover", cmd, timeout=900)
            # One summary line only: dumping the full result tuple
            # floods the supervisor log with the sweep transcript.
            if isinstance(result, tuple) and len(result) == 2:
                exit_code, sweep_text = result
            else:
                exit_code, sweep_text = None, result
            lines = [line.strip() for line in
                     str(sweep_text).splitlines() if line.strip()]
            summary = lines[-1][:200] if lines else ""
            log(f"[auto-recover] sweep done exit={exit_code} "
                f"summary={summary}")
            return "ran"
        finally:
            open_lock.release()
    finally:
        sweep_lock.release()


def auto_recover_loop():
    while True:
        time.sleep(AUTO_RECOVER["intervalSeconds"])
        try:
            auto_recover_once()
        except Exception as e:
            log(f"[auto-recover] sweep failed: {e}")


def worker(slot):
    if slot in SKIP_SLOTS:
        log(f"w{slot} skipped via FLOP_SKIP_SLOTS; manual watcher owns this journal")
        while True:
            time.sleep(3600)
    attempt = 0
    tier_offset = 0  # offer-failure escalation, see next_tier_offset
    while True:
        attempt += 1
        spend_thread = None
        journal_before_open = (None, None)
        try:
            st = load_state()
            if slot >= int(st.get("maxParallel", 1)):
                time.sleep(60); continue
            ext = external_process("spend_multiturn.mjs", journal_path(slot))
            if ext:
                log(f"w{slot} external spend pid={ext} still running (orphan of a previous supervisor); waiting, no duplicate resume")
                time.sleep(30); continue
            pending = journal_pending(slot)
            # Circuit breaker pauses NEW opens only; a journal-proven
            # channel must keep resuming or it expires unsettled
            # (observed 2026-12-22 w2 blocked behind stopUntil).
            if not pending and time.time() < st.get("stopUntil", 0):
                time.sleep(300); continue
            if not pending and open_paused():
                log(f"w{slot} OPEN_PAUSED: new opens paused, "
                    f"resume/close still run; resumes once it is removed")
                wait_while_paused()
                continue
            if not pending:
                free = memory_too_low()
                if free is not None:
                    log(f"w{slot} open held: free memory {free} MB < "
                        f"FLOP_MIN_FREE_MEMORY_MB={MIN_FREE_MEMORY_MB}; "
                        "resume/close still run; recheck in 120s")
                    time.sleep(120); continue
                if direct_slot_held(slot):
                    log(f"w{slot} direct: stop-loss reached, no new opens "
                        "for now; recheck in 300s")
                    time.sleep(300); continue
            if pending:
                jr = journal_record(slot) or {}
                # Expired-session park: probe spacing survives
                # supervisor restarts via persisted nextProbeAt.
                # The slot stays bound to this journal (no
                # replacement open, OPEN_PAUSED or not) and the
                # journal/evidence is untouched.
                park_remaining = expired_resume_park_remaining(slot, jr)
                if park_remaining > 0:
                    log(f"w{slot} expired resume parked: probe again in "
                        f"{park_remaining}s (journal retained, no "
                        f"replacement open)")
                    time.sleep(min(park_remaining, 300)); continue
                # Resume close immediately; legacy slot0 journal without a custom --journal
                resume_target = configured_slot_escrow_target(slot)
                try:
                    if float(jr.get("escrow") or 0) < resume_target:
                        resume_target = 0.0
                except Exception:
                    resume_target = 0.0
                resume_direct = jr.get("openVia") == "direct"
                resume_timeout = spend_timeout_seconds(
                    14400 if resume_direct else None)
                cmd = spend_cmd(slot, escrow_target=resume_target, resume_only=True,
                                direct=resume_direct) \
                    if pending == journal_path(slot) else \
                    ["node", "spend_multiturn.mjs", *spend_args(), "--resume-only"]
                # Persist operator reservation for the whole resume
                # spend: if this supervisor dies, the orphan resume
                # still blocks other slots from its operator.
                write_open_intent(slot, [{
                    "miner": jr.get("miner"),
                    "operator": jr.get("operator"),
                    "endpoint": jr.get("endpoint"),
                }], escrow=jr.get("escrow"))
                try:
                    ec, text = run_segment(
                        f"resume-w{slot}", cmd, timeout=resume_timeout)
                finally:
                    clear_open_intent(slot)
                r = parse_spend(text); r.update({"kind": "resume", "slot": slot, "exit": ec})
                # settleTx is optional: a miner-settled close prints
                # "(settled-by-miner)" instead of a tx hash, but the
                # on-chain verdict + mintDelta>0 is the proof. Live
                # 2026-12-25: a 2-turn settled-verified mint+0.0458
                # channel was counted terminal failure and tripped
                # the 1h circuit breaker because settleTx was empty.
                settled = (ec == 0
                           and r.get("verifyVerdict") == "settled-verified"
                           and (r.get("mintDelta") or 0) > 0)
                with state_lock:
                    st = load_state()
                    if settled and r["voucherTotal"] is not None:
                        r["voucherThisChannel"] = r.get("mintDelta") if r.get("mintDelta") is not None else round(r["voucherTotal"] - st.get("lastVoucherTotal", 0), 6)
                        st["lastVoucherTotal"] = r["voucherTotal"]
                        st["channelsSettled"] = st.get("channelsSettled", 0) + 1
                        st["consecFail"] = 0
                    save_state(st)
                metric(r)
                if settled:
                    clear_expired_resume_park(slot)
                    record_slot_escrow_outcome(
                        slot, jr.get("escrow"), True,
                        channel_id=jr.get("channelId"),
                        reason="resume settled")
                    log(f"w{slot} resume settle Gn={r['totalGn']} voucherTotal={r['voucherTotal']}")
                    claim_now("settle")
                    continue
                if ec == 0 and journal_state(slot)[0] in ("dead", "settled"):
                    clear_expired_resume_park(slot)
                    log(f"w{slot} resume journal reconciled {journal_state(slot)[0]}; returning to gated open loop")
                    continue
                if r["allowanceImpossible"]:
                    log(f"w{slot} channel expired allowance impossible: clear journal")
                    run_segment(f"clear-w{slot}", cmd + ["--clear-pending", "--dry-run"], timeout=300)
                    record_channel_failure(
                        slot, "allowance-impossible",
                        jr.get("channelId"), escrow=jr.get("escrow"))
                    continue
                jstate, jchannel = journal_state(slot)
                ack_timed_out = bool(re.search(
                    r"(?m)^(?:ERROR:\s*|Error:\s*|\s*Failed on this miner:\s*)?miner ack timed out \(PendingAck\b",
                    text))
                if jstate in TERMINAL_FAIL_STATES or ack_timed_out:
                    # Terminal resume failure (ack timeout / expired /
                    # close-unknown): count it toward the breaker and
                    # back off. The old path logged "retry 60s", the
                    # journal was terminal so the next loop opened a
                    # replacement, and consecFail never moved.
                    clear_expired_resume_park(slot)
                    record_channel_failure(
                        slot, f"resume terminal {jstate or 'ack-timeout'}",
                        jchannel)
                    backoff = terminal_resume_backoff_seconds(
                        jstate, text)
                    log(f"w{slot} terminal resume backoff {backoff}s; "
                        "then refill scan")
                    time.sleep(backoff); continue
                park = record_expired_resume_park(slot, jr, r)
                if park["park"]:
                    log(f"w{slot} expired resume park "
                        f"failures={park['failures']} "
                        f"block={park.get('block')} "
                        f"expiry={park.get('expiryBlock')} "
                        f"probe again in {park['sleepSeconds']}s; "
                        f"journal/escrow not marked terminal")
                    time.sleep(park["sleepSeconds"]); continue
                log(f"w{slot} resume not settled yet, retry in 60s")
                time.sleep(60); continue
            # Finality precheck (new opens only; pending resume above
            # is exempt so a live channel keeps closing): SDK 0.19
            # guard refuses signing when finalized age >16s, which a
            # lag >7 blocks at ~2s/block almost always means. Wait
            # here instead of burning a launch on a certain refusal.
            pending_open = other_slot_open_pending(slot)
            if pending_open is not None:
                log(f"w{slot} waiting for w{pending_open} open to be proven "
                    f"(journal prepared, nonce stagger); 30s")
                time.sleep(30); continue
            lag = finality_lag_blocks()
            if lag is not None and lag > 7:
                log(f"w{slot} finality lag {lag} blocks >7; waiting {SCAN_INTERVAL_SECONDS}s "
                    f"(SDK guard would refuse to sign)")
                time.sleep(SCAN_INTERVAL_SECONDS); continue
            # Adaptive escrow: the lowest tier with a miner passing
            # the full gate. A failed pre-open offer raises the tier
            # by one step per retry (a cheap pool without a signed
            # offer must not trap the worker), then wraps back to
            # the lowest tier.
            escrow = ESCROW_TIERS[0]
            planned_max = escrow
            chosen_miner = None
            chosen_candidates = []
            chosen_rows = []
            gate_floor = MIN_VOUCHER_EST
            escrow_target = active_slot_escrow_target(slot)
            direct = direct_slot(slot)
            data = []
            try:
                data = fetch_miners()
                try:
                    with open(f"{FLOP_DIR}/miner-bans.json") as bf: bans = json.load(bf)
                except Exception:
                    bans = {}
                now_ms = time.time() * 1000
                banned = {k.lower() for k, v in bans.items()
                          if isinstance(v, (int, float)) and v > now_ms}
                # Strict-flap cooldown miners are excluded like
                # bans for this pick (see STRICT_FLAP_COOLDOWN_SECONDS):
                # scan other candidates, or idle-scan if none.
                flap_cooldown = strict_flap_cooldown_miners()
                if flap_cooldown:
                    banned = banned | flap_cooldown
                reserved_miners, reserved_ops, blockers = \
                    reserved_miners_operators(slot, rows=data)
                if blockers:
                    log(f"w{slot} open held: {'; '.join(blockers)}; "
                        f"rescan in {SCAN_INTERVAL_SECONDS}s")
                    time.sleep(SCAN_INTERVAL_SECONDS); continue
                escrow_target = active_slot_escrow_target(slot)
                priority_ops = escrow_target_priority_operators(
                    slot, data, banned,
                    exclude_miners=reserved_miners,
                    exclude_operators=reserved_ops)
                if priority_ops:
                    log(f"w{slot} escrow-target priority reserves "
                        f"operator(s) {sorted(priority_ops)}")
                    reserved_ops = set(reserved_ops) | priority_ops
                scan_tiers = ((escrow_target,) if escrow_target
                              else ESCROW_TIERS[tier_offset:])
                if direct:
                    # The allowlist plus on-chain room replaces the
                    # directory gate. Miners stay exclusive per slot;
                    # operators do not, since most proven long-channel
                    # miners belong to one operator.
                    reserved_ops = set()
                    pool = direct_candidates(
                        data, escrow_target, reserved_miners | banned, slot)
                    # While another slot holds the lock its watch has
                    # reserved most of the list: pick after it ends.
                    if (not pool or open_lock.locked()
                            or open_lock.waiting()):
                        log(f"w{slot} direct: "
                            + ("yielding the open lock" if pool else
                               "no listed miner is usable")
                            + f"; rescan in {SCAN_INTERVAL_SECONDS}s")
                        time.sleep(SCAN_INTERVAL_SECONDS); continue
                    tier, skipped, gate_floor = \
                        escrow_target, [], DIRECT["minVoucher"]
                else:
                    tier, pool, skipped, gate_floor = select_escrow_tier(
                        data, scan_tiers, banned,
                        exclude_miners=reserved_miners,
                        exclude_operators=reserved_ops,
                        escrow_target=escrow_target)
                ready = [m for m in data if m.get("ready") and not m.get("gasPaused")]
                lowest = min((float(m.get("minEscrowFlop", 9)) for m in ready), default=None)
                if tier is None:
                    scanned_tiers = scan_tiers
                    breakdown = gate_rejection_breakdown(
                        data, scanned_tiers, banned,
                        escrow_target=escrow_target)
                    reset_note = ""
                    if tier_offset and not escrow_target:
                        tier_offset = tier_offset_after_empty_scan(tier_offset)
                        reset_note = "; tier reset, next scan covers all tiers"
                    target_note = (
                        f"; escrow-target {escrow_target} idle, "
                        "no lower-tier fallback" if escrow_target else "")
                    log(f"w{slot} no miner passes the gate at tiers {list(scanned_tiers)} "
                        f"(lowest minEscrow={lowest}, reject={breakdown}); "
                        f"rescan in {SCAN_INTERVAL_SECONDS}s{reset_note}{target_note}")
                    metric({"kind": "miner-gate", "escrowTiers": list(ESCROW_TIERS),
                            "lowestMinEscrow": lowest, "ready": len(ready),
                            "reject": breakdown})
                    time.sleep(SCAN_INTERVAL_SECONDS); continue
                escrow = tier  # ceiling handed to spend; it job-sizes
                band = pool if direct else candidate_band_from_pool(
                    pool, tier, slot, attempt,
                    exclude=reserved_miners,
                    exclude_operators=reserved_ops,
                    escrow_target=escrow_target)
                if not band:
                    log(f"w{slot} quality band exhausted / miners taken by other slots; "
                        f"rescan in {SCAN_INTERVAL_SECONDS}s")
                    time.sleep(SCAN_INTERVAL_SECONDS); continue
                # Flopscan evidence for the shortlisted band. With
                # the hard gate off (default) this is log-only and
                # the band/pick are untouched. With it on, would-
                # skip miners are filtered out here, before any
                # spend process spawns; unavailable evidence is
                # kept unless fail-closed was explicitly enabled.
                shadow_summaries = []
                try:
                    shadow_summaries = [] if direct else flopscan_shadow_observe(
                        slot, band, pool, escrow,
                        outcomes=load_miner_outcomes(),
                        escrow_target=escrow_target)
                except Exception as shadow_err:
                    log(f"[flopscan-shadow] w{slot} unavailable "
                        f"({str(shadow_err)[:120]}); "
                        + ("gate evaluation"
                           if FLOPSCAN_SHADOW["gateEnabled"]
                           else "pick unchanged"))
                if FLOPSCAN_SHADOW["gateEnabled"] and not direct:
                    band, gate_rejected = \
                        filter_band_by_flopscan_gate(
                            band, shadow_summaries)
                    if gate_rejected:
                        cooled = record_strict_flap([
                            r["miner"] for r in gate_rejected
                            if not r["unavailable"]])
                        log(f"[flopscan-gate] w{slot} rejected "
                            + ", ".join(
                                f"{r['miner'][:14]}"
                                f"({','.join(r['reasons']) or 'would-skip'})"
                                for r in gate_rejected)
                            + f"; cooldown={len(cooled)} "
                              f"kept={len(band)}")
                    if not band:
                        # Every candidate rejected: spawn nothing.
                        # Would-skip miners are already cooled
                        # down above; unavailable miners are not,
                        # so the next scan can retry their fetch.
                        log(f"[flopscan-gate] w{slot} all candidates "
                            f"rejected; no spawn, rescan in "
                            f"{SCAN_INTERVAL_SECONDS}s")
                        time.sleep(SCAN_INTERVAL_SECONDS); continue
                pick = band[0]
                chosen_rows = [m for m in band if m.get("miner")]
                chosen_candidates = [m.get("miner") for m in chosen_rows]
                chosen_miner = pick.get("miner")
                skip_note = (f"tiers {skipped} skipped: 0 miners pass the gate; "
                             if skipped else "")
                pick_outcomes = load_miner_outcomes()
                planned_max = escrow if direct else max(
                    (_job_efficiency(
                        m, escrow, pick_outcomes,
                        escrow_target=escrow_target)
                     .get("plannedEscrow") or escrow)
                    for m in chosen_rows) if chosen_rows else escrow
                pick_plan = canonical_job_plan(
                    pick, escrow, pick_outcomes,
                    escrow_target=escrow_target) or {}
                pick_expected = pick_plan.get("expected") or {}
                pick_gate = pick_plan.get("gate") or {}
                if direct:
                    log(f"w{slot} direct open: escrow {escrow}, "
                        f"watching {len(chosen_candidates)} listed miner(s)")
                else: log(f"w{slot} escrow ceiling {escrow} planned<={planned_max} selected; {skip_note}"
                    f"miner {pick.get('endpoint')} operator={pick.get('operator')} "
                    f"reservedOps={sorted(reserved_ops)} "
                    f"minEscrow={pick.get('minEscrowFlop')} "
                    f"cap={pick.get('cap_gflops')} maxDur={pick.get('maxDurationSeconds')} "
                    f"eff={pick_expected.get('score', 0):.4f} "
                    f"voucherEst={pick_expected.get('voucher', 0):.4f} "
                    f"gateVoucherEst={pick_gate.get('voucher', 0):.4f} "
                    f"ratio={pick_expected.get('allowanceRatio', 0):.0f} "
                    f"gateRatio={pick_gate.get('allowanceRatio', 0):.0f} "
                    f"offerProbe={len(chosen_candidates)} candidates "
                    f"({len(pool)} miners pass the gate at tier {escrow}, "
                    f"floor={gate_floor} escrowTarget={escrow_target} "
                    f"capitalEst={pick_expected.get('capitalEstimate', 0):.4f} "
                    f"refillUnlock={pick_expected.get('refillUnlock', 0):.2f} "
                    f"cycleNet={pick_expected.get('cycleNetEstimate', 0):.4f} "
                    f"sizedEscrow={pick_expected.get('sizedEscrow', 0):.2f} "
                    f"targetForced={pick_expected.get('targetForced', False)})")
            except Exception as e:
                # Fail closed: an unreadable directory/gate must not
                # launch an unpinned spend that can land on another
                # slot's operator. Announcement is not capacity, and
                # an exception is not a pick.
                log(f"w{slot} miner gate check failed ({e}); "
                    f"not opening, rescan in {SCAN_INTERVAL_SECONDS}s")
                time.sleep(SCAN_INTERVAL_SECONDS); continue
            # Reserve gate + stagger open
            balance_unknown = False
            need_claim = False
            with open_lock:
                # Race recheck: both slots can pick the same miner
                # or operator before either journal is written
                # (2026-12-24 m11 picked by w0+w1; 2026-12-25
                # supervisor restart orphan W2 pre-journal, W1
                # picked the same pale miner/operator). Inside the
                # lock, journals + persisted intents + external
                # spend cmdlines are authoritative; conflict means
                # re-pick, never stack parallel channels on one
                # miner or operator.
                reserved_miners, reserved_ops, blockers = \
                    reserved_miners_operators(slot, rows=data)
                if blockers:
                    raise RepickMiner("; ".join(blockers))
                priority_ops = escrow_target_priority_operators(
                    slot, data, banned,
                    exclude_miners=reserved_miners,
                    exclude_operators=reserved_ops)
                if priority_ops:
                    reserved_ops = set(reserved_ops) | priority_ops
                if direct:
                    reserved_ops = set()
                if chosen_rows:
                    flap_cooldown = strict_flap_cooldown_miners()
                    chosen_rows = [
                        m for m in chosen_rows
                        if str(m.get("miner") or "").lower()
                        not in reserved_miners
                        and str(m.get("miner") or "").lower()
                        not in flap_cooldown
                        and str(m.get("operator") or "").lower()
                        not in reserved_ops]
                    chosen_candidates = [m.get("miner")
                                         for m in chosen_rows]
                    if not chosen_candidates:
                        raise RepickMiner(chosen_miner or "band-exhausted")
                    chosen_miner = chosen_candidates[0]
                elif chosen_miner and (
                        chosen_miner.lower() in reserved_miners
                        or chosen_miner.lower()
                        in strict_flap_cooldown_miners()):
                    raise RepickMiner(chosen_miner)
                if other_slot_open_pending(slot) is not None:
                    raise RepickMiner("other-slot-open-pending")
                # Slots queue here: the one before may have used the
                # memory that was free when this slot checked.
                if memory_too_low() is not None:
                    raise RepickMiner("memory-low")
                bal = balance()
                if bal is None:
                    # No open is in flight and no intent has been
                    # written yet, so the retry wait must not hold
                    # open_lock and starve the other workers.
                    balance_unknown = True
                else:
                    # Reserve/intent accounting at the largest PLANNED
                    # escrow in the band, not the tier ceiling: spend
                    # locks job-sized escrow per candidate.
                    cost = channel_cost(planned_max)
                    if bal - cost < RESERVE:
                        log(f"w{slot} reserve gate: balance={bal:.4f} < reserve {RESERVE}+cost {cost:.2f} (planned escrow {planned_max}, ceiling {escrow}); claim first")
                        need_claim = True
                    else:
                        need_claim = False
                        log(f"w{slot} open channel balance={bal:.4f} reserve={RESERVE}")
                        # Intent first, process second: a supervisor
                        # restart after this point leaves an orphan spend
                        # whose miner/operator reservation survives even
                        # before its journal is written.
                        journal_before_open = journal_state(slot)
                        write_open_intent(
                            slot,
                            # A watch list spans most operators; hold only
                            # its miners until one is opened.
                            [{"miner": m.get("miner")} for m in chosen_rows]
                            if direct else
                            chosen_rows or [{"miner": chosen_miner}],
                            escrow=planned_max)
                        # Run spend on this thread but release open_lock once
                        # the monitor thread detects a confirmed journal.
                        proc_holder = {}
                        def run_spend():
                            proc_holder["res"] = run_segment(f"spend-w{slot}", spend_cmd(slot, chosen_miner, escrow,
                                              candidates=chosen_candidates,
                                              min_voucher_est=gate_floor,
                                              escrow_target=escrow_target, direct=direct),
                                timeout=spend_timeout_seconds(
                                    DIRECT["maxDuration"] if direct else None))
                        t = threading.Thread(target=run_spend, daemon=True)
                        spend_thread = t
                        t.start()
                        # Wait for a confirmed journal or process exit before
                        # the next open, with no time bound: releasing the
                        # lock while the open outcome is unproven would
                        # violate the nonce invariant
                        # (observed 2026-12-22, open unknown >240s).
                        lock_wait_start = time.time(); lock_wait_logged = 0
                        while True:
                            if not t.is_alive(): break
                            # Heartbeat while holding open_lock: a hung
                            # spend pre-confirm (evidence RPC hang,
                            # 2026-12-24) starves every other worker
                            # silently. Log state every 5 min; lock is
                            # still held (nonce invariant), but the
                            # stall is visible instead of silent.
                            waited = time.time() - lock_wait_start
                            if waited >= 300 and waited - lock_wait_logged >= 300:
                                lock_wait_logged = waited
                                try:
                                    with open(journal_path(slot)) as jf: jj = json.load(jf)
                                    jstate = jj.get("state")
                                except Exception:
                                    jstate = "unreadable"
                                log(f"w{slot} open_lock held {int(waited)}s journalState={jstate}; "
                                    f"open outcome unproven, other workers queued")
                            try:
                                with open(journal_path(slot)) as jf: j = json.load(jf)
                                if j.get("state") == "confirmed" and j.get("channelId"):
                                    clear_strict_flap(j.get("miner"))
                                    narrow_open_intent(slot, j)
                                    log(f"w{slot} channel open {j['channelId']} miner={j.get('endpoint')} "
                                        f"escrow={j.get('escrow')} balance={bal:.4f}")
                                    metric({"kind": "channel-open", "slot": slot,
                                            "channelId": j["channelId"], "miner": j.get("miner"),
                                            "endpoint": j.get("endpoint"), "escrow": j.get("escrow"),
                                            "balance": round(bal, 4)})
                                    break
                            except Exception: pass
                            time.sleep(5)
            if balance_unknown:
                log(f"w{slot} balance unknown; retrying in 120s "
                    "without holding open_lock")
                time.sleep(120); continue
            if need_claim:
                if not claim_now("reserve", escrow=planned_max):
                    time.sleep(300)
                continue
            t.join()
            clear_open_intent(slot)
            ec, text = proc_holder["res"]
            r = parse_spend(text); r.update({"kind": "spend", "slot": slot, "exit": ec,
                "recipe": f"30k-repeat-{MIN_TURNS}-{TURNS}turn-max8"})
            # settleTx optional (settled-by-miner): verdict+mint is proof.
            settled = (ec == 0
                           and r.get("verifyVerdict") == "settled-verified"
                           and (r.get("mintDelta") or 0) > 0)
            with state_lock:
                st = load_state()
                if settled and r["voucherTotal"] is not None:
                    r["voucherThisChannel"] = r.get("mintDelta") if r.get("mintDelta") is not None else round(r["voucherTotal"] - st.get("lastVoucherTotal", 0), 6)
                    st["lastVoucherTotal"] = r["voucherTotal"]
                    st["channelsSettled"] = st.get("channelsSettled", 0) + 1
                    st["consecFail"] = 0
                save_state(st)
            metric(r)
            if settled:
                tier_offset = 0
                record_slot_escrow_outcome(
                    slot, journal_escrow(slot), True,
                    channel_id=r.get("channelId") or journal_state(slot)[1],
                    reason="spend settled")
                log(f"w{slot} settle channel={r.get('channelId')} turns={r['turnsOk']} Gn={r['totalGn']} voucherThis={r.get('voucherThisChannel')} total={r['voucherTotal']} bal {r['balanceBefore']}->{r['balanceAfter']}")
                claim_now("settle")
                time.sleep(30); continue
            if r.get("pendingStop"):
                log(f"w{slot} pending-channel guard (reader lag / parallel slots full), transient retry 180s")
                time.sleep(180); continue
            dispatch_journal = None
            try:
                with open(journal_path(slot)) as jf:
                    dispatch_journal = json.load(jf)
            except Exception:
                pass
            failed_miner = open_tx_dispatch_cooldown_miner(
                r, dispatch_journal, journal_pending(slot))
            if failed_miner:
                # Dispatch failure burns the fee (unlike era-expired
                # dead txs); cool this miner at least 30 minutes so
                # the next scan cannot immediately repeat the loss.
                # Guarded to all-candidates-failed + dead journal +
                # nothing pending, so a later candidate's channel
                # failure still reaches record_channel_failure.
                # A direct open usually just lost the race for room, so
                # its miner gets the short cooldown. That one still
                # doubles when the same miner keeps failing.
                min_cooldown = dispatch_cooldown_seconds(dispatch_journal)
                cooled = record_strict_flap(
                    [failed_miner], min_cooldown_seconds=min_cooldown)
                log(f"w{slot} open tx dispatch failed on chain; "
                    f"cooldown>={min_cooldown or STRICT_FLAP_COOLDOWN_SECONDS}s miner="
                    f"{','.join(m[:14] for m in cooled) or '?'}; "
                    f"re-pick {SCAN_INTERVAL_SECONDS}s")
                time.sleep(SCAN_INTERVAL_SECONDS); continue
            if r.get("strictMinerFailed") or (
                    r.get("allMinersFailed")
                    and (r.get("endpointUnreachable")
                         or r.get("capacityFullyReserved")
                         or r.get("offerOnlyNoOffer")
                         or r.get("preSignGateSkip")
                         or r.get("freshPlanBelowFloor")
                         or r.get("sessionInfoProofRejected"))):
                # Pick flapped out of the gate, or its endpoint was
                # unreachable, before any signature: no escrow moved,
                # not a channel failure. But the directory still
                # ranks this miner first, so a bare re-pick loops on
                # it (live 2026-12-25 mowan233, addr.tools).
                # Cool the flapped candidate(s) down 10 minutes:
                # next scans pick other miners, or idle-scan
                # without spawning spend if it was the only one.
                flapped = record_strict_flap(
                    chosen_candidates or [chosen_miner])
                log(f"w{slot} pick flap/unreachable pre-open, no escrow; "
                    f"persisted cooldown miner="
                    f"{','.join(m[:14] for m in flapped) or '?'}; "
                    f"re-pick {SCAN_INTERVAL_SECONDS}s")
                time.sleep(SCAN_INTERVAL_SECONDS); continue
            if r["allMinersFailed"] or r["noMiners"]:
                if escrow_target:
                    log(f"w{slot} pre-open failed escrow-target={escrow_target}; "
                        "retry 30s, no lower-tier fallback")
                else:
                    tier_offset = next_tier_offset(tier_offset, ESCROW_TIERS)
                    log(f"w{slot} pre-open failed (offer/miner) escrow={escrow}; "
                        f"retry in 30s from tier {ESCROW_TIERS[tier_offset]}")
                time.sleep(30); continue
            if pre_open_exit_decision(
                    r, journal_before_open, journal_state(slot)):
                # Preflight/fee/balance exit with an unchanged
                # journal: nothing opened, no escrow moved. Short
                # retry only; two such exits must not trip the
                # one-hour global breaker (H12).
                log(f"w{slot} pre-open exit (preflight/fee/balance), "
                    f"no channel opened; retry {SCAN_INTERVAL_SECONDS}s")
                time.sleep(SCAN_INTERVAL_SECONDS); continue
            if journal_pending(slot):
                log(f"w{slot} spend failed with journal pending: resume loop"); continue
            jstate, jchannel = journal_state(slot)
            record_channel_failure(
                slot, f"spend terminal {jstate or 'unknown'}", jchannel)
            time.sleep(300)
        except RepickMiner as e:
            if spend_thread is None or not spend_thread.is_alive():
                clear_open_intent(slot)
            log(f"w{slot} re-pick in {SCAN_INTERVAL_SECONDS}s: "
                + (str(e) if str(e) == "memory-low" else
                   "pick taken by another slot inside open_lock"))
            time.sleep(SCAN_INTERVAL_SECONDS)
        except Exception as e:
            if spend_thread is None or not spend_thread.is_alive():
                clear_open_intent(slot)
            log(f"w{slot} error: {e!r}"); time.sleep(120)

REQUIRED_STRATEGY_ENV = (
    "FLOP_ADDRESS", "FLOP_MAX_PARALLEL", "FLOP_RESERVE",
    "FLOP_MIN_VOUCHER_EST", "FLOP_FALLBACK_MIN_VOUCHER_EST",
    "FLOP_MIN_PLANNED_ESCROW", "FLOP_TURNS", "FLOP_MIN_TURNS",
    "FLOP_CLOSE_MARGIN_BLOCKS", "FLOP_PROMPT_MODE",
    "FLOP_PROMPT_TOKENS", "FLOP_MAX_TOKENS", "FLOP_MAX_DURATION",
    "FLOP_MIN_DURATION", "FLOP_SAFE_BLOCKS", "FLOP_MAX_FEE",
    "FLOP_OPEN_ERA_PERIOD", "FLOP_OPEN_TIP_FLOP",
    "FLOP_QUALITY_TARGET_TURNS", "FLOP_GN_PER_TURN_REFERENCE",
    "FLOP_UNKNOWN_MINER_MAX_ESCROW", "FLOP_CLAIM_TARGET_REFILL",
    "FLOP_CLAIM_BACKGROUND_BALANCE",
    "FLOP_CLAIM_BACKGROUND_RUNWAY_BALANCE",
    "FLOP_CLAIM_BACKGROUND_DURATION_SEC",
    "FLOP_CLAIM_BACKGROUND_TRIES",
)

def validate_strategy_config(env=None):
    """Fail closed until the operator supplies their own setup.

    The public repository intentionally ships placeholders, not a
    tuned recipe. Safety code remains active, but no worker, claim,
    or channel starts from inherited strategy defaults.
    """
    env = os.environ if env is None else env
    missing = [name for name in REQUIRED_STRATEGY_ENV
               if not str(env.get(name) or "").strip()]
    if not (str(env.get("FLOP_ESCROW_TIERS") or "").strip()
            or str(env.get("FLOP_ESCROW") or "").strip()):
        missing.append("FLOP_ESCROW_TIERS")
    if any(SLOT_ESCROW_TARGETS):
        for name in ("FLOP_SLOT_ESCROW_TARGET_DURATION",
                     "FLOP_SLOT_ESCROW_TARGET_MIN_FINISH_TIER"):
            if not str(env.get(name) or "").strip():
                missing.append(name)
    if missing:
        raise SystemExit(
            "Missing required strategy configuration: "
            + ", ".join(missing)
            + ". Copy the placeholders from README.md and choose "
              "values for your own setup; no defaults are supplied.")
    if MAX_PARALLEL < 1 or TURNS < 1 or MIN_TURNS < 1:
        raise SystemExit("Parallel and turn configuration must be positive")
    if PROMPT_TOKENS < 1 or MAX_TOKENS < 1 or MAX_DURATION < 1 or MIN_DURATION < 1:
        raise SystemExit("Prompt and duration configuration must be positive")
    if GN_PER_TURN < 1 or QUALITY_TARGET_TURNS < 1:
        raise SystemExit("Gn reference and quality target must be positive")
    numeric_bounds = {
        "FLOP_MAX_PARALLEL": (1, None), "FLOP_RESERVE": (0, None),
        "FLOP_MIN_VOUCHER_EST": (0, None),
        "FLOP_FALLBACK_MIN_VOUCHER_EST": (0, None),
        "FLOP_MIN_PLANNED_ESCROW": (0, None),
        "FLOP_TURNS": (1, MAX_TURNS_LIMIT),
        "FLOP_MIN_TURNS": (1, MAX_TURNS_LIMIT),
        "FLOP_CLOSE_MARGIN_BLOCKS": (0, None),
        "FLOP_PROMPT_TOKENS": (1, None), "FLOP_MAX_TOKENS": (1, None),
        "FLOP_MAX_DURATION": (1, None), "FLOP_MIN_DURATION": (1, None),
        "FLOP_SAFE_BLOCKS": (100, None), "FLOP_MAX_FEE": (0, None),
        "FLOP_OPEN_ERA_PERIOD": (4, None),
        "FLOP_OPEN_TIP_FLOP": (0, None),
        "FLOP_QUALITY_TARGET_TURNS": (1, None),
        "FLOP_GN_PER_TURN_REFERENCE": (1, None),
        "FLOP_UNKNOWN_MINER_MAX_ESCROW": (0, None),
        "FLOP_CLAIM_TARGET_REFILL": (0, None),
        "FLOP_CLAIM_BACKGROUND_BALANCE": (0, None),
        "FLOP_CLAIM_BACKGROUND_RUNWAY_BALANCE": (0, None),
        "FLOP_CLAIM_BACKGROUND_DURATION_SEC": (1, None),
        "FLOP_CLAIM_BACKGROUND_TRIES": (1, None),
    }
    invalid = []
    parsed = {}
    for name, (minimum, maximum) in numeric_bounds.items():
        try:
            value = float(str(env.get(name)).strip())
        except (TypeError, ValueError):
            invalid.append(name); continue
        parsed[name] = value
        # NaN comparisons are always false, so a bounds check alone
        # would admit FLOP_RESERVE=nan and silently disable the
        # reserve gate; non-finite values are never valid strategy.
        if not math.isfinite(value) or value < minimum or \
                (maximum is not None and value > maximum) or \
                (name == "FLOP_MAX_FEE" and value <= 0):
            invalid.append(name)
    if str(env.get("FLOP_PROMPT_MODE") or "").strip() not in ("repeat", "natural"):
        invalid.append("FLOP_PROMPT_MODE")
    tiers_raw = str(env.get("FLOP_ESCROW_TIERS") or env.get("FLOP_ESCROW") or "")
    try:
        tiers = [float(part) for part in tiers_raw.replace(";", ",").split(",")
                 if part.strip()]
    except ValueError:
        tiers = []
    if not tiers or any(not math.isfinite(tier) or tier <= 0
                        for tier in tiers):
        invalid.append("FLOP_ESCROW_TIERS")
    # Optional knob: validated when present, default 12 otherwise.
    parse_serving_max_queue_env(env)
    parse_open_tip_max_env(env, "FLOP_OPEN_TIP_MAX_FLOP")
    parse_open_tip_max_env(env, "FLOP_RECOVER_TIP_MAX_FLOP")
    if parsed.get("FLOP_MIN_TURNS", 0) > parsed.get("FLOP_TURNS", 0):
        invalid.append("FLOP_MIN_TURNS")
    if parsed.get("FLOP_MIN_DURATION", 0) > parsed.get("FLOP_MAX_DURATION", 0):
        invalid.append("FLOP_MIN_DURATION")
    if invalid:
        raise SystemExit(
            "Invalid strategy configuration: " + ", ".join(sorted(set(invalid)))
            + ". Replace placeholders with valid values for your own setup.")


def main():
    validate_strategy_config()
    if not re.fullmatch(r"[1-9A-HJ-NP-Za-km-z]{32,64}", ADDR):
        raise SystemExit("FLOP_ADDRESS must be set to your own testnet SS58 "
                         "address, e.g. FLOP_ADDRESS=5... python3 supervisor.py")
    if not os.path.exists(PASSPHRASE_FILE):
        raise SystemExit(f"passphrase file not found: {PASSPHRASE_FILE} "
                         "(set FLOP_PASSPHRASE_FILE to a local 0600 file)")
    if os.name == "posix" and (os.stat(PASSPHRASE_FILE).st_mode & 0o077) != 0:
        raise SystemExit(f"passphrase file {PASSPHRASE_FILE} is readable by group/other; "
                         "chmod 600 is required before the supervisor starts")
    if fcntl is None:
        raise SystemExit("supervisor.py requires Linux/POSIX (fcntl for locking); "
                         "on Windows, run it under WSL")
    os.makedirs(os.path.dirname(LOCK) or ".", exist_ok=True)
    lockf = open(LOCK, "w")
    try: fcntl.flock(lockf, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print("supervisor already running"); return
    with state_lock:
        st = load_state()
        st["maxParallel"] = MAX_PARALLEL  # env/default authoritative; stale state 3 must not resurrect old default
        st["escrowTiers"] = list(ESCROW_TIERS)
        st["slotEscrowTargets"] = list(SLOT_ESCROW_TARGETS)
        st["escrow"] = ESCROW_TIERS[0]  # lowest tier; per-channel escrow can rise adaptively
        st.setdefault("lastVoucherTotal", 0)
        save_state(st)
    active_slots = [i for i in range(MAX_PARALLEL) if i not in SKIP_SLOTS]
    rotate_supervisor_logs()
    reconcile_inactive_prepared_journals()
    log(f"supervisor v2 start maxParallel={st['maxParallel']} activeSlots={active_slots} skipSlots={sorted(SKIP_SLOTS)} escrowTiers={list(ESCROW_TIERS)} slotEscrowTargets={list(SLOT_ESCROW_TARGETS)} reserve={RESERVE} recipe={PROMPT_TOKENS}tok/{MIN_TURNS}-{TURNS}turn/max{MAX_TOKENS} voucherFloors={MIN_VOUCHER_EST}->{FALLBACK_MIN_VOUCHER_EST} minPlannedEscrow={MIN_PLANNED_ESCROW}")
    threading.Thread(target=claim_retry_loop, daemon=True).start()
    if AUTO_RECOVER["enabled"]:
        threading.Thread(target=auto_recover_loop, daemon=True).start()
    threads = [threading.Thread(target=worker, args=(i,), daemon=True) for i in active_slots]
    for t in threads: t.start()
    for t in threads: t.join()

if __name__ == "__main__":
    main()
