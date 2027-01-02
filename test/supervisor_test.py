#!/usr/bin/env python3
"""Unit tests for supervisor.py state/balance/platform guards.

Run: python3 test/supervisor_test.py
"""
import importlib.util
import json
import os
import shutil
import sys
import tempfile
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def load_supervisor(tmp):
    os.environ.update({
        "FLOP_ADDRESS": "5" + "A" * 47,
        "FLOP_SUPERVISOR_DIR": tmp,
        "FLOP_HOME": tmp,
        "FLOP_SUPERVISOR_STATE": os.path.join(tmp, "state.json"),
        "FLOP_SUPERVISOR_LOG": os.path.join(tmp, "supervisor.log"),
    })
    os.environ.update({
        "FLOP_ESCROW_TIERS": "0.8,0.96,1.18",
        # Worker tests must not depend on the RAM of this machine.
        "FLOP_MIN_FREE_MEMORY_MB": "0",
        "FLOP_MAX_PARALLEL": "2",
        "FLOP_RESERVE": "5.0",
        "FLOP_MIN_VOUCHER_EST": "0.20",
        "FLOP_FALLBACK_MIN_VOUCHER_EST": "0.09",
        "FLOP_MIN_PLANNED_ESCROW": "0",
        "FLOP_TURNS": "40",
        "FLOP_MIN_TURNS": "8",
        "FLOP_CLOSE_MARGIN_BLOCKS": "1200",
        "FLOP_PROMPT_MODE": "repeat",
        "FLOP_PROMPT_TOKENS": "31000",
        "FLOP_MAX_TOKENS": "8",
        "FLOP_MAX_DURATION": "3600",
        "FLOP_MIN_DURATION": "1800",
        "FLOP_SAFE_BLOCKS": "1500",
        "FLOP_MAX_FEE": "105",
        "FLOP_OPEN_ERA_PERIOD": "256",
        "FLOP_OPEN_TIP_FLOP": "0.065",
        "FLOP_QUALITY_TARGET_TURNS": "16",
        "FLOP_GN_PER_TURN_REFERENCE": "1145044",
        "FLOP_UNKNOWN_MINER_MAX_ESCROW": "0.8",
        "FLOP_CLAIM_TARGET_REFILL": "20",
        "FLOP_CLAIM_BACKGROUND_BALANCE": "35",
        "FLOP_CLAIM_BACKGROUND_RUNWAY_BALANCE": "20",
        "FLOP_CLAIM_BACKGROUND_DURATION_SEC": "10800",
        "FLOP_CLAIM_BACKGROUND_TRIES": "1000",
        "FLOP_SLOT_ESCROW_TARGETS": "",
        "FLOP_SLOT_ESCROW_TARGET_DURATION": "2400",
        "FLOP_SLOT_ESCROW_TARGET_MIN_FINISH_TIER": "3",
    })
    spec = importlib.util.spec_from_file_location(
        "supervisor_under_test", os.path.join(ROOT, "supervisor.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class SupervisorStateTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.sup = load_supervisor(self.tmp)
        # Default fixture operator is a proven cooperative settler
        # (finishTier 3): unknown miners are capped at escrow 0.8
        # since the 2026-12-24 ack-timeout soak, and most tier
        # tests are about efficiency, not the unknown rule. Tests
        # for unknown/finish-group behavior overwrite this file.
        import json as _json
        with open(os.path.join(self.tmp, "miner-outcomes.json"), "w") as f:
            _json.dump({"miners": {},
                        "operators": {"test-op": {"coopSettles": 2}}}, f)

    def test_save_load_roundtrip(self):
        self.sup.save_state({"maxParallel": 3, "lastVoucherTotal": 0.5})
        self.assertEqual(self.sup.load_state()["lastVoucherTotal"], 0.5)

    def test_corrupt_state_recovers_from_backup(self):
        self.sup.save_state({"maxParallel": 3, "lastVoucherTotal": 0.917144,
                             "stopUntil": 123})
        self.sup.save_state({"maxParallel": 3, "lastVoucherTotal": 0.917144,
                             "stopUntil": 456})
        with open(self.sup.STATE, "w"):
            pass  # 0-byte corruption must not silently reset to {}
        st = self.sup.load_state()
        self.assertEqual(st["lastVoucherTotal"], 0.917144)
        self.assertEqual(st["stopUntil"], 123)  # last valid backup

    def test_corrupt_state_and_backup_quarantines_with_defaults(self):
        with open(self.sup.STATE, "w") as f:
            f.write("{not json")
        st = self.sup.load_state()
        self.assertEqual(st["maxParallel"], self.sup.MAX_PARALLEL)
        self.assertFalse(os.path.exists(self.sup.STATE))  # quarantined


    def test_claim_rate_limit_pause_recognizes_structured_and_legacy_429(self):
        pause = self.sup.claim_rate_limit_pause_seconds
        self.assertEqual(
            pause("STOP [429] reason=ip_daily_budget "
                  "retry_after_seconds=3600: do not retry"),
            6 * 3600)
        self.assertEqual(
            pause("STOP [429]: Retry-After 3600s. Do not retry"),
            6 * 3600)
        self.assertEqual(
            pause("STOP [429] reason=rate_limited "
                  "retry_after_seconds=28800: do not retry"),
            28800)
        # Short Retry-After still pauses an hour: the faucet
        # repeats 60s while effectively banning the caller.
        self.assertEqual(
            pause("STOP [429] reason=faucet_rate_limited "
                  "retry_after_seconds=60: do not retry"),
            3600)
        self.assertEqual(
            pause("STOP [429] reason=rate_limited "
                  "retry_after_seconds=60: do not retry"),
            3600)
        self.assertEqual(pause("503 faucet_busy busy_queue"), 0)


    def test_strategy_config_rejects_invalid_bounds(self):
        env = dict(os.environ)
        env.update({
            "FLOP_RESERVE": "-5", "FLOP_MAX_FEE": "0",
            "FLOP_OPEN_ERA_PERIOD": "0",
            "FLOP_CLAIM_BACKGROUND_DURATION_SEC": "0",
            "FLOP_CLAIM_BACKGROUND_TRIES": "0",
        })
        with self.assertRaises(SystemExit) as raised:
            self.sup.validate_strategy_config(env)
        message = str(raised.exception)
        for name in ("FLOP_RESERVE", "FLOP_MAX_FEE",
                     "FLOP_OPEN_ERA_PERIOD",
                     "FLOP_CLAIM_BACKGROUND_DURATION_SEC",
                     "FLOP_CLAIM_BACKGROUND_TRIES"):
            self.assertIn(name, message)

    def test_claim_gate_unchanged(self):
        d = self.sup.claim_gate_decision
        self.assertEqual(d("settle", 100, 0.69), "run")
        # Worst-path cost 0.69+1.166537+0.065 = 1.921537; reserve
        # 5 + cost = 6.921537 boundary.
        self.assertEqual(d("reserve", 6.93, 0.69), "skip_sufficient")
        self.assertEqual(d("reserve", 6.92, 0.69), "run")
        self.assertEqual(d("reserve", None, 0.69), "skip_unknown")

    def test_claim_now_does_not_block_worker_behind_running_claim(self):
        # Live 2026-12-25: background claim held claim_lock for its
        # long Retry-After session and w1's settle-time claim_now
        # blocked that worker instead of scanning for a refill.
        self.assertTrue(self.sup.claim_lock.acquire(blocking=False))
        try:
            self.assertFalse(self.sup.claim_now("settle"))
            self.assertFalse(self.sup.claim_now("reserve", escrow=0.15))
        finally:
            self.sup.claim_lock.release()

    def test_balance_passes_address_via_argv(self):
        import inspect
        src = inspect.getsource(self.sup.balance)
        self.assertIn("process.argv[1]", src)
        self.assertIn("process.exit(0)", src)
        self.assertNotIn("{ADDR}", src)

    def test_external_process_without_proc_returns_none(self):
        real_isdir = os.path.isdir
        self.sup.os.path.isdir = lambda p: False if p == "/proc" else real_isdir(p)
        try:
            self.assertIsNone(self.sup.external_process("claim_async.mjs"))
        finally:
            self.sup.os.path.isdir = real_isdir

    def test_corrupt_journal_is_pending_fail_closed(self):
        jp = self.sup.journal_path(0)
        with open(jp, "w") as f:
            f.write("{corrupt")
        self.assertEqual(self.sup.journal_pending(0), jp)

    @unittest.skipUnless(os.name == "posix", "POSIX permission check")
    def test_main_refuses_group_readable_passphrase(self):
        pw = os.path.join(self.tmp, "passphrase")
        with open(pw, "w") as f:
            f.write("x")
        os.chmod(pw, 0o644)
        self.sup.PASSPHRASE_FILE = pw
        with self.assertRaises(SystemExit) as ctx:
            self.sup.main()
        self.assertIn("chmod 600", str(ctx.exception))

    def test_turns_env_defaults_and_adaptive(self):
        self.assertEqual(self.sup.parse_turns_env({}), (0, 0))
        self.assertEqual(
            self.sup.parse_turns_env({"FLOP_TURNS": "16", "FLOP_MIN_TURNS": "8"}), (16, 8))
        self.assertEqual(
            self.sup.parse_turns_env(
                {"FLOP_TURNS": "16", "FLOP_MIN_TURNS": "8"}), (16, 8))
        self.assertEqual(
            self.sup.parse_turns_env({"FLOP_TURNS": "40", "FLOP_MIN_TURNS": "8"}), (40, 8))
        self.assertEqual(
            self.sup.parse_turns_env(
                {"FLOP_TURNS": "320", "FLOP_MIN_TURNS": "128"}), (320, 128))

    def test_turns_env_rejects_invalid(self):
        for env in ({"FLOP_TURNS": "0"}, {"FLOP_TURNS": "321"},
                    {"FLOP_TURNS": "320", "FLOP_MIN_TURNS": "321"},
                    {"FLOP_TURNS": "abc"}, {"FLOP_TURNS": "8.5"},
                    {"FLOP_TURNS": "8", "FLOP_MIN_TURNS": "16"},
                    {"FLOP_MIN_TURNS": "0"}):
            with self.assertRaises(SystemExit, msg=str(env)):
                self.sup.parse_turns_env(env)

    def _miner(self, name, min_escrow, cap=900000, max_dur=3600, free=5):
        return {"name": name, "miner": "5" + name.ljust(47, "A"),
                "endpoint": f"https://{name}.example", "ready": True,
                "gasPaused": False, "capacity_free_slots": free,
                "waiting": 0, "in_progress": 2,
                "calibrationActive": True,
                "model": "qwen/qwen3-14b", "maxTurns": 1024,
                "operator": "test-op",
                "cap_gflops": cap,
                "minEscrowFlop": str(min_escrow),
                "maxDurationSeconds": max_dur}

    def test_escrow_tiers_env_defaults_and_legacy_single(self):
        p = self.sup.parse_escrow_tiers_env
        self.assertEqual(p({}), ())
        self.assertEqual(p({"FLOP_ESCROW_TIERS": "0.69,0.96,1.18"}),
                         (0.69, 0.96, 1.18))
        self.assertEqual(p({"FLOP_ESCROW_TIERS": "0.5, 1.0"}), (0.5, 1.0))
        # Legacy FLOP_ESCROW explicit = single tier, still honored.
        self.assertEqual(p({"FLOP_ESCROW": "1.18"}), (1.18,))
        # Tiers win over legacy when both set.
        self.assertEqual(
            p({"FLOP_ESCROW": "1.18", "FLOP_ESCROW_TIERS": "0.69,1.18"}),
            (0.69, 1.18))
        # Up to 12 tiers and up to 50.0 FLOP accepted.
        self.assertEqual(
            p({"FLOP_ESCROW_TIERS": "0.69,1.18,3.0,4.0,5.0,6.0,8.0,10.0,20.0,50.0"}),
            (0.69, 1.18, 3.0, 4.0, 5.0, 6.0, 8.0, 10.0, 20.0, 50.0))

    def test_escrow_tiers_env_rejects_invalid(self):
        p = self.sup.parse_escrow_tiers_env
        for env in ({"FLOP_ESCROW_TIERS": "0"},
                    {"FLOP_ESCROW_TIERS": "-0.69"},
                    {"FLOP_ESCROW_TIERS": "1.18,0.69"},   # not ascending
                    {"FLOP_ESCROW_TIERS": "0.69,0.69"},   # duplicate
                    {"FLOP_ESCROW_TIERS": "abc"},
                    {"FLOP_ESCROW_TIERS": "0.69,,1.18"},
                    {"FLOP_ESCROW_TIERS": "51"},          # above 50 FLOP cap
                    {"FLOP_ESCROW_TIERS": "1,2,3,4,5,6,7,8,9,10,11,12,13"},  # >12 tiers
                    {"FLOP_ESCROW_TIERS": "99"},          # unreasonable cap
                    {"FLOP_ESCROW": "0"},
                    {"FLOP_ESCROW": "abc"}):
            with self.assertRaises(SystemExit, msg=str(env)):
                p(env)

    def test_tier_selection_lowest_gate_passing(self):
        sel = self.sup.select_escrow_tier
        tiers = (0.69, 0.96, 1.18)
        # One miner passes every tier. Efficiency is voucher per
        # capital per allowance-hour with the 75% tariff brake:
        # tier 0.69 plans 22 turns/0.504 voucher/planned 0.69,
        # tier 0.96 plans 31/0.710/0.96, tier 1.18 plans
        # 38/0.870/1.17. Allowance wait grows with turns while
        # capital also grows, so the smallest ceiling that clears
        # the floor is most capital-efficient per hour and wins.
        tier, pool, skipped, floor = sel([self._miner("mA", 0.45)], tiers)
        self.assertEqual(tier, 0.69); self.assertEqual(len(pool), 1)
        self.assertEqual(skipped, [])
        # Only 0.96 passes -> 0.96, 0.69 skipped with reason.
        tier, pool, skipped, floor = sel([self._miner("mB", 0.96)], tiers)
        self.assertEqual(tier, 0.96); self.assertEqual(skipped, [0.69])
        # Only 1.18 passes -> 1.18.
        tier, pool, skipped, floor = sel([self._miner("mC", 1.18)], tiers)
        self.assertEqual(tier, 1.18); self.assertEqual(skipped, [0.69, 0.96])
        # Nobody passes -> wait (None), all tiers skipped.
        tier, pool, skipped, floor = sel([self._miner("mD", 2.8)], tiers)
        self.assertIsNone(tier); self.assertEqual(pool, [])
        self.assertEqual(skipped, [0.69, 0.96, 1.18])

    def test_cheap_short_window_miner_does_not_trigger_low_tier(self):
        sel = self.sup.select_escrow_tier
        tiers = (0.69, 0.96, 1.18)
        cheap_short = self._miner("mCheap", 0.45, cap=200000, max_dur=1200)
        tier, pool, skipped, floor = sel([cheap_short], tiers)
        self.assertIsNone(tier)  # short window: not a reason for a lower tier
        # Cheap short + 1.18 long: tier rises to 1.18, not locked into the cheap tier.
        tier, pool, skipped, floor = sel(
            [cheap_short, self._miner("mLong", 1.18)], tiers)
        self.assertEqual(tier, 1.18)
        self.assertEqual([m["name"] for m in pool], ["mLong"])

    def test_tier_gate_cap_free_and_banned(self):
        sel = self.sup.select_escrow_tier
        tiers = (0.69, 0.96, 1.18)
        # Cap too small for 4 substantive turns of the serving model:
        # floor(30000/32)*(3600-650) = 2,765,625 Gn < 4 x 1.12M.
        tier, _, _, _ = sel([self._miner("mCap", 0.45, cap=30000)], tiers)
        self.assertIsNone(tier)
        # No free slots.
        tier, _, _, _ = sel([self._miner("mFull", 0.45, free=1)], tiers)
        self.assertIsNone(tier)
        # Banned miner excluded.
        m = self._miner("mBan", 0.45)
        tier, _, _, _ = sel([m], tiers, banned={m["miner"].lower()})
        self.assertIsNone(tier)

    def test_reserve_and_claim_gate_per_tier(self):
        # Reserve accounting prices worst path: escrow + signed
        # fee 1.166537 + tip 0.065 (ranking prices expected path).
        self.assertAlmostEqual(self.sup.channel_cost(0.69), 1.92153694749)
        self.assertAlmostEqual(self.sup.channel_cost(0.96), 2.19153694749)
        self.assertAlmostEqual(self.sup.channel_cost(1.18), 2.41153694749)
        d = self.sup.claim_gate_decision
        # Balance 7.0 covers reserve 5 + 0.69-tier cost -> no claim.
        self.assertEqual(d("reserve", 7.0, 0.69), "skip_sufficient")
        # Same balance would not cover the 1.18 tier cost.
        self.assertEqual(d("reserve", 7.0, 1.18), "run")
        # Claim gate uses lowest tier: large balance never claims.
        self.assertEqual(d("reserve", 161.4, 0.69), "skip_sufficient")


    def test_finality_lag_precheck(self):
        import inspect
        self.assertTrue(callable(self.sup.finality_lag_blocks))
        src = inspect.getsource(self.sup.worker)
        self.assertIn("lag = finality_lag_blocks()", src)
        self.assertIn("lag > 7", src)
        # RPC requests carry the same user-agent as fetch_miners /
        # settled_spend_total (minor consistency audit, 2026-12-24).
        orig = self.sup.urllib.request.urlopen
        seen_headers = []
        results = iter([self.sup.TESTNET_GENESIS, "0xabc",
                        {"number": "0x64"}, {"number": "0x69"}])
        class FakeResp:
            def __enter__(self): return self
            def __exit__(self, *a): return False
            def read(self):
                import json as _json
                return _json.dumps({"result": next(results)}).encode()
        def fake_urlopen(req, timeout=None):
            seen_headers.append(req.get_header("User-agent"))
            return FakeResp()
        self.sup.urllib.request.urlopen = fake_urlopen
        try:
            self.assertEqual(self.sup.finality_lag_blocks(), 5)
            self.assertEqual(seen_headers, ["flop-supervisor/1.0"] * 4)
        finally:
            self.sup.urllib.request.urlopen = orig
        # Unreadable RPC must fail open to the SDK guard, not block.
        def boom(*a, **k):
            raise OSError("rpc down")
        self.sup.urllib.request.urlopen = boom
        try:
            self.assertIsNone(self.sup.finality_lag_blocks())
        finally:
            self.sup.urllib.request.urlopen = orig

    def test_claim_now_reserve_uses_selected_tier(self):
        # Audit 2026-12-24: balance between tier costs busy-spun the
        # worker because claim_now("reserve") checked the lowest tier
        # while the worker had selected a higher tier.
        import inspect
        self.assertIn("escrow", inspect.signature(self.sup.claim_now).parameters)
        src = inspect.getsource(self.sup.worker)
        # Reserve accounting uses planned (job-sized) escrow now.
        self.assertIn('claim_now("reserve", escrow=planned_max)', src)
        # The gate itself: 7.10 covers 0.8 tier cost, not 1.18.
        d = self.sup.claim_gate_decision
        self.assertEqual(d("reserve", 7.10, 0.8), "skip_sufficient")
        self.assertEqual(d("reserve", 7.10, 1.18), "run")

    def test_adaptive_duration_gate_1800(self):
        gate = self.sup.miner_passes_gate
        # 1800 high-cap: floor(570000/32)=17812; 17812*1150 >= target.
        self.assertTrue(gate(self._miner("m1800hi", 0.45, cap=570000, max_dur=1800), 0.69))
        # 1800 m56-class cap 211286: allowance fits 6 turns,
        # voucherEst ~0.137 below first-pass 0.20 (fallback band;
        # default gate call here is first-pass only).
        self.assertFalse(gate(self._miner("m1800lo", 0.45, cap=211286, max_dur=1800), 0.69))
        # 3600 cap 240000 fits 9 turns at margin 1200,
        # voucherEst 0.206: passes the first-pass floor.
        self.assertTrue(gate(self._miner("m3600lo", 0.45, cap=240000, max_dur=3600), 0.69))
        # 1200 never passes: duration floor stays 1800
        # (2026-12-24 pick was maxDur 1200 voucherEst 0.0109
        # through a 1200 gate floor).
        self.assertFalse(gate(self._miner("m1200", 0.45, cap=900000, max_dur=1200), 0.69))
        self.assertFalse(gate(self._miner("m1200lo", 0.45, cap=200000, max_dur=1200), 0.69))

    def test_gate_duration_capped_at_recipe_3600(self):
        gate = self.sup.miner_passes_gate
        # 3600 window cap 150000: capEst 4687 fits 11 turns,
        # voucherEst 0.252 clears the 0.20 floor.
        self.assertTrue(gate(self._miner("m3600", 0.45, cap=150000, max_dur=3600), 0.69))
        # Same cap in a 1200 window fits only 1 turn: rejected.
        self.assertFalse(gate(self._miner("m1200cap", 0.45, cap=120000, max_dur=1200), 0.69))
        # Missing cap (directory schema 2026-12-23) never passes raw.
        m = self._miner("mNoCap", 0.10, max_dur=2400)
        m["cap_gflops"] = None
        self.assertFalse(gate(m, 0.69))
        m["cap_gflops"] = 452985  # on-chain enriched cap
        self.assertTrue(gate(m, 0.69))

    def test_enrich_caps_noop_when_no_serving_candidate(self):
        # Calibration is verified on-chain for EVERY serving
        # candidate, even when the directory announced a cap, so a
        # gate-passing row is enriched (network) rather than passed
        # through. No candidate (busy queue) -> rows untouched.
        busy = self._miner("mBusy", 0.45)
        busy["in_progress"] = 29
        rows = [busy]
        self.assertIs(self.sup._enrich_miner_caps(rows), rows)
        pricey = self._miner("mPricey", 5.90, max_dur=2400)
        pricey["cap_gflops"] = None
        rows = [pricey]
        self.assertIs(self.sup._enrich_miner_caps(rows), rows)
        candidate = self._miner("mCandidate", 0.45, cap=648699, max_dur=3600)
        rows = [candidate]
        original_run = self.sup.subprocess.run
        logs = []
        original_log = self.sup.log
        class Failed:
            returncode = 1
            stdout = ""
            stderr = "boom"
        try:
            self.sup.subprocess.run = lambda *a, **k: Failed()
            self.sup.log = logs.append
            self.assertIs(self.sup._enrich_miner_caps(rows), rows)
        finally:
            self.sup.subprocess.run = original_run
            self.sup.log = original_log
        self.assertTrue(any("[miner-caps] warning" in x for x in logs))

    def test_enrich_caps_timeout_logs_last_stage(self):
        rows = [self._miner("mCandidate", 0.45, cap=648699, max_dur=3600)]
        original_run, original_log = self.sup.subprocess.run, self.sup.log
        logs = []
        def hang(*a, **k):
            raise self.sup.subprocess.TimeoutExpired(
                a[0], k["timeout"],
                stderr=b"noise\n[stage +5ms] verify ok\n"
                       b"[stage +6ms] query caps+head start candidates=1\n")
        try:
            self.sup.subprocess.run = hang
            self.sup.log = logs.append
            self.assertIs(self.sup._enrich_miner_caps(rows), rows)
        finally:
            self.sup.subprocess.run = original_run
            self.sup.log = original_log
        self.assertEqual(len(logs), 1)
        self.assertIn("TimeoutExpired after 90s", logs[0])
        self.assertIn("query caps+head start candidates=1); rows", logs[0])
        self.assertNotIn("noise", logs[0])

    def test_offer_failure_tier_escalation(self):
        nxt = self.sup.next_tier_offset
        tiers = (0.69, 0.96, 1.18)
        self.assertEqual([nxt(0, tiers), nxt(1, tiers), nxt(2, tiers)], [1, 2, 0])
        # Starting above the offerless cheap pool reaches 1.18 miners.
        cheap = self._miner("mCheap", 0.10, cap=203703, max_dur=3600)
        dear = self._miner("mDear", 1.15, cap=657665, max_dur=3600)
        tier, pool, _, floor = self.sup.select_escrow_tier([cheap, dear], tiers[2:])
        self.assertEqual(tier, 1.18)
        self.assertEqual(len(pool), 2)
        # An empty escalated scan wraps to all tiers instead of
        # idling forever on [0.96, 1.18] / [1.18] (live 2026-12-26).
        self.assertEqual(self.sup.tier_offset_after_empty_scan(1), 0)
        self.assertEqual(self.sup.tier_offset_after_empty_scan(2), 0)
        with open(os.path.join(ROOT, "supervisor.py")) as f:
            source = f.read()
        self.assertIn("tier_offset = tier_offset_after_empty_scan(tier_offset)", source)

    def test_gate_rejects_low_max_turns_and_prefers_bigger_model(self):
        gate = self.sup.miner_passes_gate
        # Directory maxTurns below the recipe floor can never run the
        # minimum turns (forceOpenPlan rejects it pre-open); the gate
        # must not count it as a tier pool member.
        m = self._miner("mFewTurns", 0.10, cap=203703, max_dur=2400)
        m["maxTurns"] = 3
        self.assertFalse(gate(m, 0.69))
        m["maxTurns"] = 4
        # 4 turns x 14b voucherEst 0.0916 below the 0.20 floor.
        self.assertFalse(gate(m, 0.69))
        # Pool order: 14b (8 turns to target Gn) before 8b (14 turns)
        # even when the 8b cap_gflops is higher (m31 vs amb-m19,
        # 2026-12-23 ack failures).
        small = self._miner("m8b", 0.55, cap=300000, max_dur=2400)
        small.update({"model": "qwen/qwen3-8b", "maxTurns": 1024})
        big = self._miner("m14b", 0.10, cap=330000, max_dur=2400)
        big.update({"model": "qwen/qwen3-14b", "maxTurns": 12})
        tier, pool, _, floor = self.sup.select_escrow_tier([small, big], (0.69,))
        self.assertEqual(tier, 0.69)
        # Both clear the 0.20 floor (8b 20 turns/0.269, 14b 12
        # turns/0.275); 14b first on capital/hour efficiency.
        # No model requirement: the 8b job is pool-eligible.
        self.assertEqual([m["name"] for m in pool], ["m14b", "m8b"])

    def test_pending_claim_must_resume_despite_balance(self):
        import json as _json
        d = self.sup.claim_gate_decision
        self.assertEqual(d("retry", 141.18, 0.69, pending=True), "run")
        self.assertEqual(d("pending", 141.18, 0.69, pending=True), "run")
        self.assertEqual(d("retry", 141.18, 0.69, pending=False), "skip_sufficient")
        path = os.path.join(self.tmp, "claim-state.json")
        with open(path, "w") as f:
            _json.dump({"address": self.sup.ADDR, "nonce": "1", "attempts": 38,
                        "receipt": "0x" + "ab" * 16}, f)
        self.assertTrue(self.sup.claim_state_pending(path))
        with open(path, "w") as f:
            _json.dump({"address": self.sup.ADDR, "nonce": "1",
                        "finalized": True}, f)
        self.assertFalse(self.sup.claim_state_pending(path))
        self.assertFalse(self.sup.claim_state_pending(path + ".missing"))

    def test_spend_args_carry_open_era_tip_defaults(self):
        # Era 64/tip 0 died unincluded in a 5k+ pending pool.
        # Default tip 0.065 saturates verified priority ceilings
        # (forceOpen 0.041924, signed offer 0.057466); era 256.
        for args in (self.sup.SPEND_ARGS, self.sup.spend_args(1.18)):
            self.assertEqual(args[args.index("--open-era-period") + 1], "256")
            self.assertEqual(args[args.index("--open-tip-flop") + 1], "0.065")
            self.assertEqual(args[args.index("--min-voucher-est") + 1], "0.2")
        self.assertEqual(self.sup.parse_open_transport_env({}), (0, ""))
        self.assertEqual(self.sup.parse_open_transport_env(
            {"FLOP_OPEN_ERA_PERIOD": "", "FLOP_OPEN_TIP_FLOP": "  "}), (0, ""))
        self.assertEqual(
            self.sup.parse_open_transport_env(
                {"FLOP_OPEN_ERA_PERIOD": "64", "FLOP_OPEN_TIP_FLOP": "0"}),
            (64, "0"))
        # Voucher floor default 0.20, env override allowed.
        self.assertEqual(self.sup.parse_min_voucher_est_env({}), -1.0)
        self.assertEqual(self.sup.parse_min_voucher_est_env(
            {"FLOP_MIN_VOUCHER_EST": "0.09"}), 0.09)
        with self.assertRaises(SystemExit):
            self.sup.parse_min_voucher_est_env({"FLOP_MIN_VOUCHER_EST": "3"})
        with self.assertRaises(SystemExit):
            self.sup.parse_open_transport_env({"FLOP_OPEN_ERA_PERIOD": "100"})
        with self.assertRaises(SystemExit):
            self.sup.parse_open_transport_env({"FLOP_OPEN_TIP_FLOP": "3"})
        self.assertEqual(self.sup.parse_close_margin_env({}), 0)
        self.assertEqual(self.sup.parse_close_margin_env(
            {"FLOP_CLOSE_MARGIN_BLOCKS": "650"}), 650)
        with self.assertRaises(SystemExit):
            self.sup.parse_close_margin_env(
                {"FLOP_CLOSE_MARGIN_BLOCKS": "2001"})
        self.assertEqual(self.sup._parse_bounded_int_env(
            {}, "FLOP_SLOT_ESCROW_TARGET_MIN_FINISH_TIER", 3, 0, 4), 3)
        self.assertEqual(self.sup._parse_bounded_int_env(
            {"FLOP_SLOT_ESCROW_TARGET_DURATION": "1800"},
            "FLOP_SLOT_ESCROW_TARGET_DURATION", 2400, 1800, 3600), 1800)

    def test_offer_only_flag_and_repick_parse(self):
        old_mode, old_only = self.sup.OPEN_MODE, self.sup.OFFER_ONLY
        try:
            self.sup.OPEN_MODE, self.sup.OFFER_ONLY = "offer", True
            args = self.sup.spend_args(8.0)
            self.assertEqual(args[args.index("--open-mode") + 1], "offer")
            self.sup.OPEN_MODE, self.sup.OFFER_ONLY = "force", False
            args = self.sup.spend_args(8.0)
            self.assertEqual(args[args.index("--open-mode") + 1], "force")
        finally:
            self.sup.OPEN_MODE, self.sup.OFFER_ONLY = old_mode, old_only
        self.assertEqual(self.sup.parse_open_mode_env({}), "force")
        self.assertEqual(self.sup.parse_open_mode_env(
            {"FLOP_OFFER_ONLY": "1"}), "offer")
        self.assertEqual(self.sup.parse_open_mode_env(
            {"FLOP_OPEN_MODE": "force", "FLOP_OFFER_ONLY": "1"}), "force")
        with self.assertRaises(SystemExit):
            self.sup.parse_open_mode_env({"FLOP_OPEN_MODE": "bogus"})
        # Audit ac5a9da HIGH-2: parse the stdout line spend actually
        # prints for a skipped candidate. The matching exception
        # message is swallowed by spend's no-offer handler and never
        # reaches stdout, so it must not be the only trigger.
        parsed = self.sup.parse_spend(
            "[offers] offer-only: skip miner=5Example "
            "endpoint=https://miner.example; no matching live "
            "signed offer, no force-open, no escrow opened\n"
            "All candidate miners failed before opening a channel")
        self.assertTrue(parsed["offerOnlyNoOffer"])
        self.assertTrue(parsed["allMinersFailed"])
        # Audit 926e792 HIGH: the proof-skip line spend prints must
        # parse so the worker cools the candidate down instead of
        # hot-looping on it every scan.
        parsed = self.sup.parse_spend(
            "[session-info-proof] skip miner=5Example: miner not "
            "ready; no escrow opened\n"
            "All candidate miners failed before opening a channel")
        self.assertTrue(parsed["sessionInfoProofRejected"])
        self.assertTrue(parsed["allMinersFailed"])
        src = open(os.path.join(os.path.dirname(__file__), "..",
                                "supervisor.py")).read()
        self.assertIn('or r.get("sessionInfoProofRejected")', src)

    def test_spend_args_carry_adaptive_turns_min_gate(self):
        args = self.sup.spend_args(0.69, max_turns=16, min_turns=8)
        self.assertEqual(args[args.index("--turns") + 1], "16")
        self.assertEqual(args[args.index("--min-turns") + 1], "8")
        # Target Gn is the 16-turn ceiling; spend caps it per
        # serving model at 8 turns of that model.
        self.assertEqual(args[args.index("--target-gn") + 1], "18320704")
        self.assertEqual(args[args.index("--max-duration") + 1], "3600")
        self.assertEqual(args[args.index("--min-duration") + 1], "1800")
        self.assertEqual(args[args.index("--safe-blocks") + 1], "1500")
        self.assertEqual(args[args.index("--close-margin-blocks") + 1], "1200")


    def test_serving_gate_queue_calibration_third_party(self):
        gate = self.sup.miner_passes_gate
        self.assertTrue(gate(self._miner("mServe", 0.55), 0.8))
        busy = self._miner("mBusyQ", 0.55); busy["in_progress"] = 29
        self.assertFalse(gate(busy, 0.8))  # accept-then-fail queue
        waiting = self._miner("mWait", 0.55); waiting["waiting"] = 1
        self.assertFalse(gate(waiting, 0.8))
        announced = self._miner("mAnnounced", 0.55)
        announced["calibrationActive"] = False
        self.assertFalse(gate(announced, 0.8))  # offered != active
        own = self._miner("mOwn", 0.55); own["miner"] = self.sup.ADDR
        self.assertFalse(gate(own, 0.8))  # third-party only

    def test_refill_cap_comes_from_live_faucet_limits(self):
        import io
        import urllib.request
        sup = self.sup
        calls = []
        reply = {}
        def fake_urlopen(req, timeout=None):
            calls.append(req.full_url)
            if reply.pop("fail_once", False):
                raise TimeoutError("The read operation timed out")
            if isinstance(reply["body"], Exception):
                raise reply["body"]
            return io.BytesIO(json.dumps(reply["body"]).encode())
        def limits(cap):
            return {"faucet": {"agent": {"rolling24HourCapFlop": cap}}}
        def fresh(body):
            reply["body"] = body
            sup._faucet_cap_cache.update(at=None, value=100.0, ttl=0)
            return sup.faucet_rolling_cap()
        saved = (urllib.request.urlopen, sup.log, sup.settled_spend_total,
                 sup.reconcile_finalized_claim)
        gap = sup.FAUCET_CAP_ATTEMPT_GAP_SECONDS
        sup.FAUCET_CAP_ATTEMPT_GAP_SECONDS = 0
        logs = []
        try:
            urllib.request.urlopen = fake_urlopen
            sup.log = logs.append
            self.assertEqual(fresh(limits(10000)), 10000)
            self.assertTrue(calls[-1].endswith("/limits"))
            # Cached: a second read inside the TTL sends nothing.
            count = len(calls)
            self.assertEqual(sup.faucet_rolling_cap(), 10000)
            self.assertEqual(len(calls), count)
            self.assertEqual(logs, [])
            # A slow cache miss is retried before falling back.
            reply["fail_once"] = True
            self.assertEqual(fresh(limits(10000)), 10000)
            self.assertEqual(len(calls), count + 2)
            self.assertEqual(logs, [])
            # A zero cap is a real answer: claim nothing.
            self.assertEqual(fresh(limits(0)), 0)
            for bad in (OSError("down"), {}, [], limits(None), limits("x"),
                        limits(True), limits(-5), limits(float("nan"))):
                self.assertEqual(fresh(bad), 100, bad)
            self.assertEqual(len(logs), 8)

            # Live case 2026-12-31: 192 claimed, 62.9 settled since.
            sup.settled_spend_total = lambda: 298.248
            sup.reconcile_finalized_claim = lambda st: st
            st = {"settledTotalAtLastClaim": 235.348,
                  "claimHistory": [{"at": 1000.0, "amount": 192.0}]}
            fresh(limits(10000))
            est = sup.refill_state(st, now=2000.0)
            self.assertEqual(est["amount"], 148)
            self.assertEqual(est["capLeft"], 9808)
            fresh(OSError("down"))
            self.assertEqual(sup.refill_state(st, now=2000.0)["amount"], 0)
        finally:
            (urllib.request.urlopen, sup.log, sup.settled_spend_total,
             sup.reconcile_finalized_claim) = saved
            sup.FAUCET_CAP_ATTEMPT_GAP_SECONDS = gap
            sup._faucet_cap_cache.update(at=None, value=100.0, ttl=0)

    def test_finish_tier_and_refill_estimate(self):
        outcomes = {"miners": {"5Signer": {"coopSettles": 2}},
                    "operators": {"op-proven": {"coopSettles": 3}}}
        row = self._miner("mSign", 0.55); row["miner"] = "5Signer"
        # Miner-level ack+settle proven = 4; operator-only = 3
        # (proof3 surfai miner never acked force-open).
        self.assertEqual(self.sup.miner_finish_tier(row, outcomes), 4)
        row_op = self._miner("mNewNode", 0.55)
        row_op["operator"] = "op-proven"
        self.assertEqual(self.sup.miner_finish_tier(row_op, outcomes), 3)
        row2 = self._miner("mCred", 0.55)
        row2["vouchers"] = {"credited": 40, "excluded": 160,
                            "buyers": 4000, "sessions": 4300}
        self.assertEqual(self.sup.miner_finish_tier(row2, outcomes), 2)
        row3 = self._miner("mOwnChan", 0.55)
        row3["vouchers"] = {"credited": 40, "excluded": 0,
                            "buyers": 2, "sessions": 900}
        self.assertEqual(self.sup.miner_finish_tier(row3, outcomes), 1)
        # Refill: floor(2 x gross escrow), minimum 10, cap
        # 100/24h. Reader settled spend is 85% of gross escrow;
        # proven live by reader 19.0485 -> 44 and 18.020 -> 42.
        self.assertEqual(self.sup.refill_estimate(1.18)["amount"], 10)
        self.assertEqual(self.sup.refill_estimate(19.0485, 10)["amount"], 44)
        self.assertEqual(self.sup.refill_estimate(18.02)["amount"], 42)
        self.assertAlmostEqual(
            self.sup.refill_estimate(8.5)["grossSettledEscrow"], 10)
        self.assertEqual(self.sup.refill_estimate(60, 10)["amount"], 90)
        self.assertEqual(self.sup.refill_estimate(0.4)["amount"], 0)
        # Claim cycle target refill 20-30 (mirror refillClaimDecision):
        # 19 defers, 20 claims, ~28 claims, cap blocks, min-10
        # eligibility alone defers unless runway truly short.
        d = self.sup.refill_claim_decision
        kw = {"balance": 35, "reserve": 5, "next_channel_cost": 2.1}
        self.assertEqual(d(settled_since_last_claim=8.075, **kw)["amount"], 19)
        self.assertFalse(d(settled_since_last_claim=8.075, **kw)["eligible"])
        self.assertTrue(d(settled_since_last_claim=8.5, **kw)["eligible"])
        d28 = d(settled_since_last_claim=11.9, **kw)
        self.assertEqual(d28["amount"], 28)
        self.assertTrue(d28["eligible"])
        capped = d(settled_since_last_claim=20,
                   claimed_rolling_24h=90, **kw)
        self.assertEqual(capped["amount"], 10)
        self.assertFalse(capped["eligible"])
        self.assertEqual(capped["reason"], "cap-left-below-target")
        # A reader outage at settle time must defer, not fall
        # through to a blind minimum claim.
        src = open(os.path.join(ROOT, "supervisor.py")).read()
        self.assertIn("claim (settle) defer: refill estimate unavailable", src)
        cap0 = d(settled_since_last_claim=20,
                 claimed_rolling_24h=100, **kw)
        self.assertEqual(cap0["amount"], 0)
        self.assertFalse(cap0["eligible"])
        self.assertFalse(d(settled_since_last_claim=0.425,
                           **kw)["eligible"])
        short = d(settled_since_last_claim=0.425, balance=6,
                  reserve=5, next_channel_cost=2.1)
        self.assertTrue(short["eligible"])
        self.assertEqual(short["reason"], "runway-short")
        self.assertFalse(d(settled_since_last_claim=0.4, balance=1,
                           reserve=5,
                           next_channel_cost=2.1)["eligible"])
        # Background pre-claim mirror: target refill starts below
        # comfortable balance 35, minimum refill only below runway
        # balance 20, unknown balance fails closed, pending resumes.
        bg = self.sup.background_claim_decision
        live = bg(settled_since_last_claim=16.063, balance=27.2893)
        self.assertEqual(live["amount"], 37)
        self.assertTrue(live["eligible"])
        self.assertEqual(live["reason"], "background-target")
        self.assertFalse(bg(settled_since_last_claim=16.063,
                            balance=35)["eligible"])
        self.assertFalse(bg(settled_since_last_claim=8.075,
                            balance=27)["eligible"])
        self.assertEqual(bg(settled_since_last_claim=0.425,
                            balance=19.9)["reason"],
                         "background-runway")
        self.assertFalse(bg(settled_since_last_claim=16.063,
                            balance=None)["eligible"])
        self.assertEqual(bg(settled_since_last_claim=0, balance=100,
                            pending=True)["reason"], "pending-receipt")
        # claim_now uses both cycle helpers and the long background
        # session; stale-receipt rotation lives in claim_async.mjs.
        import inspect as _inspect
        src = _inspect.getsource(self.sup._claim_now_locked)
        self.assertIn("refill_claim_decision", src)
        self.assertIn("acquire(blocking=False)",
                      _inspect.getsource(self.sup.claim_now))
        self.assertIn("background_claim_decision", src)
        self.assertIn("--max-duration-sec", src)
        self.assertIn("claim-cycle", src)
        loop_src = _inspect.getsource(self.sup.claim_retry_loop)
        self.assertIn('claim_now("background")', loop_src)

    def test_parse_spend_onchain_verify(self):
        text = ("Settle TX      : 0x" + "ab" * 32 + "\n"
                "[onchain-verify] verdict=settled-verified "
                "mintDelta=0.068703 aggregateGnFromMint=3435132 "
                "clientGn=3435132 cappedByEscrow=false\n"
                "Total Vouchers : 2.467917 units (24 mints)\n")
        r = self.sup.parse_spend(text)
        self.assertEqual(r["verifyVerdict"], "settled-verified")
        self.assertAlmostEqual(r["mintDelta"], 0.068703)
        self.assertEqual(r["aggregateGnFromMint"], 3435132)
        zero = self.sup.parse_spend(
            "[onchain-verify] verdict=not-settled mintDelta=0 "
            "aggregateGnFromMint=0 clientGn=18320704")
        self.assertEqual(zero["verifyVerdict"], "not-settled")
        self.assertEqual(zero["mintDelta"], 0)


    def test_gn_per_turn_calibration_and_job_efficiency(self):
        # Observed at 31k prompt; proof 4b metered 455,018/turn.
        self.assertEqual(self.sup._gn_per_turn("qwen/qwen3-4b"), 455018)
        self.assertEqual(self.sup._gn_per_turn("qwen/qwen3-8b"), 671363)
        self.assertEqual(self.sup._gn_per_turn("qwen/qwen3-14b"), 1145044)
        self.assertGreater(self.sup._gn_per_turn("qwen/qwen3-32b-fp8"), 2000000)
        amb = self._miner("ambM11", 0.25, cap=50000, max_dur=5400)
        amb.update({"model": "qwen/qwen3-4b", "maxTurns": 12})
        eff = self.sup._job_efficiency(amb, 0.8)
        # maxTurns respected and allowance window caps turns at 8:
        # voucher 0.0728 over 2331 allowance blocks.
        self.assertEqual(eff["turns"], 8)
        self.assertAlmostEqual(eff["voucher"], 0.07280288, places=8)
        self.assertEqual(eff["allowanceBlocks"], 2331)
        big = self._miner("big14b", 1.15, cap=648699, max_dur=3600)
        self.assertGreater(self.sup._job_efficiency(big, 1.18)["score"],
                           5 * eff["score"])

    def test_cross_tier_efficiency_beats_lowest_tier_trap(self):
        # Tier 0.8 pool = low-cap 4b maxTurns=12 (proof trap);
        # tier 1.18 has a 14b minting ~5x voucher in similar
        # allowance time. Lowest tier must not win automatically.
        cheap = self._miner("ambCheap", 0.25, cap=44054, max_dur=3600)
        cheap.update({"model": "qwen/qwen3-4b", "maxTurns": 12,
                      "operator": "amb-op"})
        dear = self._miner("bigDear", 1.15, cap=648699, max_dur=3600)
        dear.update({"operator": "dear-op",
                     "vouchers": {"credited": 10, "buyers": 150}})
        tier, pool, skipped, floor = self.sup.select_escrow_tier(
            [cheap, dear], (0.8, 0.96, 1.18))
        self.assertEqual(tier, 1.18)
        self.assertEqual(pool[0]["name"], "bigDear")
        # Cheap 4b voucherEst 0.0728 is below the 0.18 floor at
        # every tier; dear minEscrow 1.15 only fits 1.18.
        self.assertEqual(skipped, [0.8, 0.96])

    def test_finish_factor_bounded_small_fast_beats_big_proven(self):
        # Finish tier is a bounded factor (ft4 1.0 vs ft1 0.75),
        # not absolute. Small unknown 4b job at the 0.20 floor
        # (22 turns, voucher 0.2002, planned 0.27, allowance
        # 1335 blocks, force-open capital 1.186, raw eff ~0.303)
        # beats a miner-proven ft4 14b job locking 1.18 (1800
        # close margin replans it to 9 turns, voucher 0.2061,
        # allowance 1718 blocks, capital 2.096, raw eff ~0.137).
        import json as _json, os as _os
        big = self._miner("bigProven", 1.18, cap=192000, max_dur=3600)
        big.update({"operator": "big-op", "offerOnly": False,
                    "in_progress": 0, "capacity_free_slots": 10})
        with open(_os.path.join(self.tmp, "miner-outcomes.json"), "w") as f:
            _json.dump({"miners": {big["miner"]: {
                            "coopSettles": 1, "lastCoopGn": 18320704}},
                        "operators": {}}, f)
        small = self._miner("smallFast", 0.10, cap=240000, max_dur=3600)
        small.update({"model": "qwen/qwen3-4b", "maxTurns": 22,
                      "operator": "small-op", "offerOnly": False,
                      "in_progress": 0, "capacity_free_slots": 10})
        outcomes = self.sup.load_miner_outcomes()
        self.assertEqual(self.sup.miner_finish_tier(big, outcomes), 4)
        self.assertEqual(self.sup.miner_finish_tier(small, outcomes), 1)
        small_eff = self.sup._job_efficiency(small, 0.8, outcomes)
        big_eff = self.sup._job_efficiency(big, 1.18, outcomes)
        self.assertEqual(small_eff["plannedEscrow"], 0.27)
        self.assertEqual(big_eff["plannedEscrow"], 1.18)
        self.assertGreater(small_eff["rawScore"], 2 * big_eff["rawScore"])
        self.assertGreater(small_eff["score"], big_eff["score"])
        tier, pool, _, floor = self.sup.select_escrow_tier(
            [big, small], (0.8, 0.96, 1.18))
        self.assertEqual(tier, 0.8)
        self.assertEqual(pool[0]["name"], "smallFast")

    def test_serving_risk_headroom_beats_raw_cap(self):
        # Boarders proof2: cap 646831 queue 12/free 4 signer
        # fenced vs m55 cap 419400 queue 9/free 23.
        boarders = self._miner("boarders", 1.0, cap=646831, max_dur=2400, free=4)
        boarders.update({"in_progress": 12, "offerOnly": False})
        m55 = self._miner("m55", 1.15, cap=419400, max_dur=2400, free=23)
        m55.update({"in_progress": 9, "offerOnly": False})
        self.assertAlmostEqual(self.sup._serving_risk_factor(boarders), 0.25 * 0.70)
        self.assertAlmostEqual(self.sup._serving_risk_factor(m55), 23 / 32 * 0.70)
        m55_signed = dict(m55, signed_offer=True)
        self.assertAlmostEqual(self.sup._serving_risk_factor(m55_signed), 23 / 32)
        self.assertGreater(self.sup._job_efficiency(m55, 1.18)["score"],
                           self.sup._job_efficiency(boarders, 1.18)["score"])

    def test_unknown_miner_capped_at_cheap_escrow(self):
        # Soak 2026-12-24: ft1 unknown miners at escrow 1.18 both
        # PendingAck to deadline, escrow locked, voucher 0. Unknown
        # ack may only be probed at <=0.8; above that a proven or
        # directory-credited miner is required. Idle beats burning.
        import json as _json
        with open(os.path.join(self.tmp, "miner-outcomes.json"), "w") as f:
            _json.dump({"miners": {}, "operators": {}}, f)
        unknown = self._miner("mUnknown", 0.10, cap=648699, max_dur=3600)
        unknown.update({"operator": "unknown-op"})
        tier, pool, _, floor = self.sup.select_escrow_tier(
            [unknown], (0.8, 0.96, 1.18))
        self.assertEqual(tier, 0.8)
        tier, pool, _, floor = self.sup.select_escrow_tier([unknown], (1.18,))
        self.assertIsNone(tier)
        self.assertEqual(pool, [])
        # Directory-credited (ft2) may take the high tier.
        unknown["vouchers"] = {"credited": 10, "buyers": 150}
        tier, pool, _, floor = self.sup.select_escrow_tier([unknown], (1.18,))
        self.assertEqual(tier, 1.18)

    def test_pick_rotates_only_inside_quality_band(self):
        # Old pool[(slot+attempt) % len] rotation landed on the
        # worst gate-passer. Rotation must stay within same finish
        # tier + >=50% of best score.
        best = self._miner("mBest", 0.10, cap=648699, max_dur=3600)
        near = self._miner("mNear", 0.10, cap=600000, max_dur=3600)
        weak = self._miner("mWeak", 0.10, cap=130000, max_dur=2400)
        pool = [best, near, weak]
        picks = {self.sup.pick_from_pool(pool, 0.8, slot, attempt)["name"]
                 for slot in range(2) for attempt in range(6)}
        self.assertNotIn("mWeak", picks)
        self.assertIn("mBest", picks)

    def test_pick_excludes_miner_used_by_other_slot(self):
        best = self._miner("mBest", 0.10, cap=648699, max_dur=3600)
        near = self._miner("mNear", 0.10, cap=600000, max_dur=3600)
        pool = [best, near]
        pick = self.sup.pick_from_pool(
            pool, 0.8, 1, 1, exclude=[best["miner"]])
        self.assertEqual(pick["name"], "mNear")
        self.assertIsNone(self.sup.pick_from_pool(
            [best], 0.8, 1, 1, exclude=[best["miner"]]))

    def test_worker_rechecks_other_slot_miner_inside_open_lock(self):
        import inspect
        src = inspect.getsource(self.sup.worker)
        lock_at = src.index("with open_lock:")
        recheck_at = src.index("raise RepickMiner")
        spend_at = src.index("run_spend")
        self.assertLess(lock_at, recheck_at)
        self.assertLess(recheck_at, spend_at)

    def test_other_slot_open_pending_blocks_new_open(self):
        import json as _json
        with open(self.sup.journal_path(1), "w") as f:
            _json.dump({"state": "prepared", "miner": "5" + "C" * 47,
                        "txHash": "0x" + "ab" * 32,
                        "accountNonce": "78", "channelId": None}, f)
        self.assertEqual(self.sup.other_slot_open_pending(0), 1)
        self.assertIsNone(self.sup.other_slot_open_pending(1))
        # Confirmed channel releases the stagger.
        with open(self.sup.journal_path(1), "w") as f:
            _json.dump({"state": "confirmed", "miner": "5" + "C" * 47,
                        "channelId": "0x" + "cd" * 32}, f)
        self.assertIsNone(self.sup.other_slot_open_pending(0))
        import inspect
        src = inspect.getsource(self.sup.worker)
        self.assertIn("other_slot_open_pending(slot)", src)

    def test_spend_cmd_strict_miner_no_fallthrough(self):
        cmd = self.sup.spend_cmd(0, miner="5" + "B" * 47, escrow=0.8)
        self.assertIn("--strict-miner", cmd)
        self.assertEqual(cmd[cmd.index("--miner") + 1], "5" + "B" * 47)
        resume = self.sup.spend_cmd(1, escrow=1.18)
        self.assertNotIn("--strict-miner", resume)

    def test_parse_spend_strict_miner_flap_not_channel_failure(self):
        r = self.sup.parse_spend(
            "Strict miner 5abc did not pass the pre-sign serving gate "
            "(third-party + calibration); no escrow opened, no fallthrough")
        self.assertTrue(r["strictMinerFailed"])
        self.assertFalse(self.sup.parse_spend("miner ack timed out")
                         ["strictMinerFailed"])
        self.assertTrue(self.sup.parse_spend(
            "tx dispatch failed on chain")["openTxDispatchFailed"])
        self.assertFalse(self.sup.parse_spend(
            "nonce unconsumed past era expiry")["openTxDispatchFailed"])
        import inspect
        worker_src = inspect.getsource(self.sup.worker)
        self.assertIn("open_tx_dispatch_cooldown_miner(", worker_src)
        self.assertIn("min_cooldown_seconds=min_cooldown", worker_src)

    def test_parse_spend_capacity_reservation_reasons(self):
        for reason in ("fully_reserved", "no_cap",
                       "too_many_reservations", "does not fit"):
            r = self.sup.parse_spend(
                f"Skip miner 5abc (capacity reservation {reason}: "
                "cap=1 reserved=1); no escrow opened")
            self.assertTrue(r["capacityFullyReserved"], reason)
        self.assertFalse(self.sup.parse_spend(
            "capacity reservation read failed")["capacityFullyReserved"])

    def test_parse_spend_preopen_skip_cooldown_reasons(self):
        for text, key in (
            ("Skip miner 5abc (endpoint HTTP 502)", "endpointUnreachable"),
            ("Skip miner 5abc (endpoint HTTP 503)", "endpointUnreachable"),
            ("Skip miner 5abc (endpoint HTTP 504)", "endpointUnreachable"),
            ("Skip miner 5abc (endpoint unreachable: timeout)",
             "endpointUnreachable"),
            ("Skip miner 5abc https://x (pre-sign serving gate: queue); "
             "no escrow opened", "preSignGateSkip"),
            ("Skip miner 5abc (fresh canonical job plan below floor: "
             "gateTurns=8); no escrow opened", "freshPlanBelowFloor"),
        ):
            self.assertTrue(self.sup.parse_spend(text)[key], text)
        self.assertFalse(self.sup.parse_spend(
            "Skip miner 5abc (endpoint HTTP 404)")["endpointUnreachable"])
        import inspect
        worker_src = inspect.getsource(self.sup.worker)
        self.assertIn('r.get("preSignGateSkip")', worker_src)
        self.assertIn('r.get("freshPlanBelowFloor")', worker_src)

    def test_dispatch_cooldown_only_terminal_all_candidates_dead(self):
        decide = self.sup.open_tx_dispatch_cooldown_miner
        miner_a = "5" + "A" * 47
        miner_b = "5" + "B" * 47
        dead_a = {"state": "dead", "miner": miner_a}
        # Single candidate dispatch-dead, nothing pending: cooldown.
        self.assertEqual(decide(
            {"openTxDispatchFailed": True, "allMinersFailed": True},
            dead_a, None), miner_a)
        # Multi-candidate: minerA dispatch-failed, minerB then opened
        # and failed a channel (allMinersFailed False, journal names
        # minerB). Must NOT shortcut: worker falls through to
        # journal_pending / record_channel_failure + stop-loss, and
        # minerB is not wrongly cooled as the dispatch failure.
        self.assertIsNone(decide(
            {"openTxDispatchFailed": True, "allMinersFailed": False},
            {"state": "close-unknown", "miner": miner_b}, None))
        self.assertIsNone(decide(
            {"openTxDispatchFailed": True, "allMinersFailed": False},
            dead_a, None))
        # Startup reconcile printed dispatch-dead, then another
        # candidate ran: same fall-through requirement.
        r = self.sup.parse_spend(
            "[journal] outcome=dead (tx dispatch failed on chain)\n"
            "channel opened then cooperative close failed")
        self.assertTrue(r["openTxDispatchFailed"])
        self.assertFalse(r["allMinersFailed"])
        self.assertIsNone(decide(r, dead_a, None))
        # Pending journal (unproven open) never shortcuts.
        self.assertIsNone(decide(
            {"openTxDispatchFailed": True, "allMinersFailed": True},
            dead_a, "/tmp/journal-w0.json"))
        # Journal not dead: miner identity is not the failed one.
        for state in ("prepared", "confirmed", "settled", "close-unknown"):
            self.assertIsNone(decide(
                {"openTxDispatchFailed": True, "allMinersFailed": True},
                {"state": state, "miner": miner_b}, None))
        self.assertIsNone(decide(
            {"openTxDispatchFailed": True, "allMinersFailed": True},
            None, None))
        self.assertIsNone(decide(
            {"openTxDispatchFailed": False, "allMinersFailed": True},
            dead_a, None))
        # Worker ordering: dispatch shortcut is evaluated with the
        # guard, and record_channel_failure remains reachable after it.
        import inspect
        worker_src = inspect.getsource(self.sup.worker)
        self.assertLess(worker_src.index("open_tx_dispatch_cooldown_miner("),
                        worker_src.rindex("record_channel_failure("))

    def test_strict_flap_cooldown_skips_miner_then_expires(self):
        # Live 2026-12-25: directory pick kept flapping out of
        # spend's fresh pre-sign gate; supervisor re-picked the
        # same miner every 25s at every tier, spawning spend that
        # could never sign. Cooldown must exclude that miner from
        # the next pick, keep other miners pickable, idle (tier
        # None -> worker scan-sleeps, no spend spawn) when it was
        # the only candidate, and allow it again after expiry.
        sup = self.sup
        self.assertEqual(sup.STRICT_FLAP_COOLDOWN_SECONDS, 600)
        flap = self._miner("mFlap", 0.45)
        other = self._miner("mOther", 0.45)
        other["operator"] = "other-op"
        tiers = (0.8, 0.96, 1.18)
        t0 = 1_000_000.0
        recorded = sup.record_strict_flap(
            [flap["miner"]], now_ts=t0, min_cooldown_seconds=1800)
        self.assertIn(flap["miner"].lower(),
                      sup.strict_flap_cooldown_miners(now_ts=t0 + 1799))
        self.assertEqual(recorded, [flap["miner"].lower()])
        cooling = sup.strict_flap_cooldown_miners(now_ts=t0 + 25)
        self.assertIn(flap["miner"].lower(), cooling)
        self.assertNotIn(other["miner"].lower(), cooling)
        # Next pick during cooldown: other miner, never the flap.
        tier, pool, _, floor = sup.select_escrow_tier(
            [flap, other], tiers, banned=cooling)
        self.assertIsNotNone(tier)
        self.assertEqual([m["name"] for m in pool], ["mOther"])
        # Only the flapped miner exists: no tier/pool, so the
        # worker idle-scans instead of spawning spend in a loop.
        tier, pool, _, floor = sup.select_escrow_tier(
            [flap], tiers, banned=cooling)
        self.assertIsNone(tier)
        self.assertEqual(pool, [])
        # Still cooling one second before expiry...
        self.assertIn(flap["miner"].lower(),
                      sup.strict_flap_cooldown_miners(
                          now_ts=t0 + 1799))
        # ...and pickable again once the 10 minutes are up.
        expired = sup.strict_flap_cooldown_miners(now_ts=t0 + 1801)
        self.assertNotIn(flap["miner"].lower(), expired)
        tier, pool, _, floor = sup.select_escrow_tier(
            [flap], tiers, banned=expired)
        self.assertIsNotNone(tier)
        self.assertEqual([m["name"] for m in pool], ["mFlap"])
        # Worker wiring: flap records cooldown, pick merges it
        # into the banned set, open_lock re-checks it.
        import inspect
        src = inspect.getsource(sup.worker)
        self.assertIn("record_strict_flap(", src)
        parsed = sup.parse_spend(
            "Skip miner X (endpoint unreachable: aborted)\n"
            "ERROR: All candidate miners failed before opening a channel")
        self.assertTrue(parsed["allMinersFailed"])
        self.assertTrue(parsed["endpointUnreachable"])
        self.assertIn('r.get("endpointUnreachable")', src)
        self.assertFalse(sup.open_paused("/nonexistent/OPEN_PAUSED"))
        flag = os.path.join(self.tmp, "OPEN_PAUSED")
        open(flag, "w").close()
        self.assertTrue(sup.open_paused(flag))
        self.assertIn("not pending and open_paused()", src)
        self.assertIn("banned = banned | flap_cooldown", src)
        self.assertIn("not in flap_cooldown", src)

    def test_strict_flap_cooldown_persists_and_escalates(self):
        sup = self.sup
        miner = "5FlapPersist"
        key = miner.lower()
        t0 = 2_000_000.0

        sup.record_strict_flap([miner], now_ts=t0)
        # Simulate a supervisor restart: the in-memory cache is gone,
        # but the persisted cooldown must still exclude the miner.
        sup._strict_flap_until.clear()
        self.assertIn(key, sup.strict_flap_cooldown_miners(now_ts=t0 + 25))
        self.assertNotIn(
            key, sup.strict_flap_cooldown_miners(now_ts=t0 + 601))

        # A repeat flap inside the escalation window cools down for
        # 20 minutes, then 40 minutes, capped at one hour.
        sup.record_strict_flap([miner], now_ts=t0 + 700)
        self.assertIn(
            key, sup.strict_flap_cooldown_miners(now_ts=t0 + 700 + 1199))
        self.assertNotIn(
            key, sup.strict_flap_cooldown_miners(now_ts=t0 + 700 + 1201))
        sup.record_strict_flap([miner], now_ts=t0 + 2000)
        self.assertIn(
            key, sup.strict_flap_cooldown_miners(now_ts=t0 + 2000 + 2399))
        sup.record_strict_flap([miner], now_ts=t0 + 4500)
        self.assertIn(
            key, sup.strict_flap_cooldown_miners(now_ts=t0 + 4500 + 3599))
        self.assertNotIn(
            key, sup.strict_flap_cooldown_miners(now_ts=t0 + 4500 + 3601))

        # A proven open clears both the cooldown and its history.
        sup.record_strict_flap([miner], now_ts=t0 + 5000)
        sup.clear_strict_flap(miner)
        sup._strict_flap_until.clear()
        self.assertNotIn(
            key, sup.strict_flap_cooldown_miners(now_ts=t0 + 5001))
        self.assertNotIn(key, sup.load_state().get(
            "strictFlapCooldowns", {}))

    def test_fallback_voucher_floor_can_be_medium_minimum(self):
        sup = self.sup
        parse = sup.parse_fallback_min_voucher_est_env
        self.assertEqual(parse({}, first_pass=0.20), -1.0)
        self.assertEqual(
            parse({"FLOP_FALLBACK_MIN_VOUCHER_EST": "0.15"},
                  first_pass=0.20), 0.15)
        with self.assertRaises(SystemExit):
            parse({"FLOP_FALLBACK_MIN_VOUCHER_EST": "0.25"},
                  first_pass=0.20)
        with self.assertRaises(SystemExit):
            parse({"FLOP_FALLBACK_MIN_VOUCHER_EST": "abc"},
                  first_pass=0.20)

        # With fallback raised to 0.15, a 0.109 tiny job no longer
        # serves at any balance, while a 0.183 medium job serves
        # on the second pass. First pass remains 0.20.
        tiny = self._miner("mTinyFloor", 0.0, cap=90000, max_dur=3600)
        tiny.update({"model": "qwen/qwen3-4b", "maxTurns": 12})
        medium = self._miner("mMediumFloor", 0.0, cap=900000,
                             max_dur=3600)
        medium.update({"maxTurns": 8})
        old = sup.FALLBACK_MIN_VOUCHER_EST
        try:
            sup.FALLBACK_MIN_VOUCHER_EST = 0.15
            tier, pool, _, floor = sup.select_escrow_tier([tiny], (0.8,))
            self.assertIsNone(tier)
            self.assertEqual(pool, [])
            self.assertEqual(floor, 0.15)
            tier, pool, _, floor = sup.select_escrow_tier([medium], (0.8,))
            self.assertEqual(tier, 0.8)
            self.assertEqual([m["name"] for m in pool], ["mMediumFloor"])
            self.assertEqual(floor, 0.15)
        finally:
            sup.FALLBACK_MIN_VOUCHER_EST = old

    def test_min_planned_escrow_floor_is_opt_in(self):
        sup = self.sup
        parse = sup.parse_min_planned_escrow_env
        self.assertEqual(parse({}), -1.0)
        self.assertEqual(parse({"FLOP_MIN_PLANNED_ESCROW": "1.0"}), 1.0)
        self.assertEqual(parse({"FLOP_MIN_PLANNED_ESCROW": "20.0"}), 20.0)
        self.assertEqual(parse({"FLOP_MIN_PLANNED_ESCROW": "50.0"}), 50.0)
        with self.assertRaises(SystemExit):
            parse({"FLOP_MIN_PLANNED_ESCROW": "abc"})
        with self.assertRaises(SystemExit):
            parse({"FLOP_MIN_PLANNED_ESCROW": "51"})
        src = open(sup.__file__).read()
        self.assertIn('job.get("plannedEscrow") or 0) < MIN_PLANNED_ESCROW', src)
        self.assertIn('"--min-planned-escrow", str(MIN_PLANNED_ESCROW)', src)

    def test_slot_escrow_targets_env_and_isolation(self):
        sup = self.sup
        parse = sup.parse_slot_escrow_targets_env
        self.assertEqual(parse({}, 3), (0.0, 0.0, 0.0))
        self.assertEqual(
            parse({"FLOP_SLOT_ESCROW_TARGETS": ",,2.0"}, 3),
            (0.0, 0.0, 2.0))
        self.assertEqual(
            parse({"FLOP_SLOT_ESCROW_TARGETS": "20.0,50.0,"}, 3),
            (20.0, 50.0, 0.0))
        for raw in ("1,2,3,4", "abc", "51", "-1"):
            with self.assertRaises(SystemExit):
                parse({"FLOP_SLOT_ESCROW_TARGETS": raw}, 3)
        with self.assertRaises(SystemExit):
            parse({"FLOP_SLOT_ESCROW_TARGETS": ",,0.5"}, 3,
                  min_planned_escrow=1.0)

        # Same miner/job: normal slot job-sizes below 2, target
        # slot plans exactly 2 with unchanged voucher potential,
        # 1200 close margin, refill unlock 4, and priced capital.
        row = self._miner("mTarget", 0.10, cap=1100000, max_dur=3600)
        row.update({"operator": "test-op", "offerOnly": False,
                    "maxTurns": 32})
        outcomes = sup.load_miner_outcomes()
        normal = sup.canonical_job_plan(row, 1.18, outcomes)
        target = sup.canonical_job_plan(
            row, 2.0, outcomes, escrow_target=2.0)
        self.assertLess(normal["plannedEscrow"], 2.0)
        self.assertEqual(target["plannedEscrow"], 2.0)
        self.assertEqual(target["gate"]["plannedEscrow"], 2.0)
        self.assertAlmostEqual(
            target["voucherEstimate"], normal["voucherEstimate"])
        self.assertEqual(target["expected"]["closeMarginBlocks"], 1200)
        self.assertEqual(target["expected"]["refillUnlock"], 4.0)
        self.assertTrue(target["expected"]["targetForced"])
        self.assertGreater(
            target["expected"]["capitalEstimate"],
            normal["expected"]["capitalEstimate"])
        self.assertTrue(target["gate"]["evGateOk"])

        # Target gate: duration >= 2400 and finishTier >= 3 only.
        self.assertTrue(sup.miner_passes_gate(
            row, 2.0, outcomes=outcomes, min_voucher_est=0.55,
            escrow_target=2.0))
        self.assertTrue(sup.miner_passes_gate(
            dict(row, maxDurationSeconds=2400), 2.0,
            outcomes=outcomes, min_voucher_est=0.55,
            escrow_target=2.0))
        short = dict(row, maxDurationSeconds=1800)
        self.assertFalse(sup.miner_passes_gate(
            short, 2.0, outcomes=outcomes, min_voucher_est=0.55,
            escrow_target=2.0))
        unknown = dict(row, operator="unknown-op")
        self.assertFalse(sup.miner_passes_gate(
            unknown, 2.0, outcomes={"miners": {}, "operators": {}},
            min_voucher_est=0.55, escrow_target=2.0))
        tier, pool, _, floor = sup.select_escrow_tier(
            [row], (2.0,), escrow_target=2.0)
        self.assertEqual((tier, len(pool)), (2.0, 1))

        # Spend receives exact target/min-planned/min-duration;
        # normal slots keep defaults.
        cmd = sup.spend_cmd(2, miner=row["miner"], escrow=2.0,
                            escrow_target=2.0)
        self.assertEqual(cmd[cmd.index("--escrow-target") + 1], "2.0")
        self.assertEqual(
            cmd[cmd.index("--min-planned-escrow") + 1], "2.0")
        self.assertEqual(cmd[cmd.index("--min-duration") + 1], "2400")
        normal_cmd = sup.spend_cmd(0, miner=row["miner"], escrow=1.18)
        self.assertEqual(
            normal_cmd[normal_cmd.index("--escrow-target") + 1], "0.0")
        self.assertEqual(
            normal_cmd[normal_cmd.index("--min-duration") + 1], "1800")
        # Reserve accounting prices the full target channel.
        self.assertAlmostEqual(
            sup.channel_cost(2.0),
            2.0 + sup.SIGNED_OFFER_FEE_EST + float(sup.OPEN_TIP_FLOP))

    def test_slot_escrow_target_stop_loss_persists_and_resets(self):
        sup = self.sup
        old = sup.SLOT_ESCROW_TARGETS
        try:
            sup.SLOT_ESCROW_TARGETS = (0.0, 0.0, 2.0)
            self.assertEqual(sup.active_slot_escrow_target(2), 2.0)
            self.assertEqual(sup.active_slot_escrow_target(0), 0.0)
            # Smaller-escrow failure does not count.
            self.assertFalse(sup.record_slot_escrow_outcome(
                2, 1.18, False, channel_id="0xsmall"))
            self.assertFalse(sup.record_slot_escrow_outcome(
                2, 2.0, False, channel_id="0xone"))
            # Dedupe across restart/replay.
            self.assertFalse(sup.record_slot_escrow_outcome(
                2, 2.0, False, channel_id="0xone"))
            # Success resets the streak.
            self.assertFalse(sup.record_slot_escrow_outcome(
                2, 2.0, True, channel_id="0xwin"))
            self.assertFalse(sup.record_slot_escrow_outcome(
                2, 2.0, False, channel_id="0xtwo"))
            self.assertTrue(sup.record_slot_escrow_outcome(
                2, 2.0, False, channel_id="0xthree"))
            self.assertEqual(sup.active_slot_escrow_target(2), 0.0)
            entry = sup.slot_escrow_target_state(2)
            self.assertEqual(entry["consecutiveFailures"], 2)
            self.assertTrue(entry["disabled"])
        finally:
            sup.SLOT_ESCROW_TARGETS = old

    def test_record_channel_failure_breaker_and_dedupe(self):
        # Ack timeout on resume must count toward the breaker;
        # same channel counted once even across restarts.
        self.assertFalse(self.sup.record_channel_failure(
            0, "resume terminal expired-open", "0xaaa"))
        st = self.sup.load_state()
        self.assertEqual(st["consecFail"], 1)
        self.assertEqual(st["channelsFailed"], 1)
        self.assertFalse(self.sup.record_channel_failure(
            0, "resume terminal expired-open", "0xaaa"))
        self.assertEqual(self.sup.load_state()["consecFail"], 1)
        self.assertTrue(self.sup.record_channel_failure(
            1, "resume terminal expired-open", "0xbbb"))
        st = self.sup.load_state()
        self.assertEqual(st["consecFail"], 0)  # reset on trip
        self.assertGreater(st["stopUntil"], 0)
        self.assertEqual(st["channelsFailed"], 2)

    def test_adaptive_breaker_different_operator_and_class_no_global_pause(self):
        # Live 2026-12-25: mtk984 retired-session and tlaumonier
        # retired-cap0 paused every slot for one hour despite
        # different operators, different causes, and a deployed
        # fix for the second cause. Idle slots mint zero.
        self.assertFalse(self.sup.record_channel_failure(
            2, "resume terminal retired-session", "0xmtk",
            operator="mtk984-hash", now_ts=1000))
        self.assertFalse(self.sup.record_channel_failure(
            1, "resume terminal retired-cap0", "0xtla",
            operator="tlaumonier-bc", now_ts=1100))
        st = self.sup.load_state()
        self.assertEqual(st["consecFail"], 2)
        self.assertFalse(st.get("stopUntil"))
        self.assertEqual([e["class"] for e in st["failureEvents"]],
                         ["retired-session", "retired-cap0"])

    def test_adaptive_breaker_unknown_operator_stays_none(self):
        # Regression: str(None) is "none", which disabled the
        # operator-is-None fail-closed branch and logged
        # operator=none instead of operator=unknown.
        self.sup.journal_record = lambda slot: {}
        self.assertFalse(self.sup.record_channel_failure(
            0, "resume terminal retired-session", "0xunknown1",
            operator=None, now_ts=1000))
        self.assertTrue(self.sup.record_channel_failure(
            1, "resume terminal retired-cap0", "0xunknown2",
            operator=None, now_ts=1100))
        st = self.sup.load_state()
        self.assertEqual(
            [e["operator"] for e in st["failureEvents"]], [None, None])
        self.assertGreater(st["stopUntil"], 1100)

    def test_adaptive_breaker_same_operator_still_pauses(self):
        self.assertFalse(self.sup.record_channel_failure(
            0, "resume terminal retired-session", "0xone",
            operator="same-operator", now_ts=1000))
        self.assertTrue(self.sup.record_channel_failure(
            1, "resume terminal retired-cap0", "0xtwo",
            operator="same-operator", now_ts=1100))
        st = self.sup.load_state()
        self.assertGreater(st["stopUntil"], 1100)
        self.assertEqual(st["consecFail"], 0)

    def test_closed_unverified_reader_outage_does_not_trip_breaker(self):
        # Two channels can close during one reader outage. Their
        # mint reads are unverified, but that is not repeated miner
        # failure evidence and must not pause every slot for an hour.
        self.assertFalse(self.sup.record_channel_failure(
            1, "resume terminal closed-unverified", "0xclosed1",
            operator="operator-a", now_ts=1000))
        self.assertFalse(self.sup.record_channel_failure(
            2, "resume terminal closed-unverified", "0xclosed2",
            operator="operator-b", now_ts=1100))
        st = self.sup.load_state()
        self.assertFalse(st.get("stopUntil"))
        self.assertEqual(st.get("consecFail", 0), 0)
        self.assertEqual(st.get("channelsFailed", 0), 0)
        self.assertEqual(st.get("failureEvents", []), [])

    def test_terminal_resume_backoff_keeps_closed_slots_moving(self):
        backoff = self.sup.terminal_resume_backoff_seconds
        self.assertEqual(backoff("closed-unverified"), 60)
        self.assertEqual(backoff("retired-cap0"), 60)
        self.assertEqual(backoff("retired-session"), 60)
        self.assertEqual(backoff("expired-open"), 300)
        self.assertEqual(backoff("close-unknown"), 300)
        self.assertEqual(backoff(None, "ack timed out"), 300)

    def test_job_sized_escrow_examples_and_small_4b_gate(self):
        jse = self.sup.job_sized_escrow
        # Mandatory examples: 0.1092/0.10 cap 0.8|0.96 -> 0.15;
        # minEscrow 0.5 binds for 0.1365.
        self.assertEqual(jse(0.1092, 0.10, 0.8), 0.15)
        self.assertEqual(jse(0.1092, 0.10, 0.96), 0.15)
        self.assertEqual(jse(0.1365, 0.5, 0.8), 0.5)
        self.assertIsNone(jse(0.1, 0.9, 0.8))
        # Ambitiouslabs-like 4b maxTurns12 dur2400 under 1.18
        # ceiling: planned 0.15, voucher 0.1092. Below first-pass
        # 0.20, but the 0.09 fallback serves it when nothing
        # passes at 0.20 (contest: 3/3 settled in this band); idle
        # would mint 0.
        amb = self._miner("mAmbSmall", 0.10, cap=240000, max_dur=2400)
        amb.update({"model": "qwen/qwen3-4b", "maxTurns": 12,
                    "offerOnly": False, "in_progress": 0,
                    "capacity_free_slots": 10})
        eff = self.sup._job_efficiency(amb, 1.18)
        self.assertEqual(eff["turns"], 12)
        self.assertAlmostEqual(eff["voucher"], 0.10920432, places=7)
        self.assertEqual(eff["plannedEscrow"], 0.15)
        self.assertFalse(self.sup.miner_passes_gate(amb, 1.18))
        self.assertTrue(self.sup.miner_passes_gate(
            amb, 1.18, min_voucher_est=0.09))
        tier, pool, _, floor = self.sup.select_escrow_tier([amb], (1.18,))
        self.assertEqual(tier, 1.18)
        self.assertEqual(pool, [amb])
        self.assertEqual(floor, 0.09)
        # Floor job: 22x4b voucher 0.2002, planned escrow
        # ceil(0.20/0.75*100)/100 = 0.27, gate accepts by
        # default (4b, 3600 window at margin 1200).
        self.assertEqual(jse(0.20, 0.10, 0.8), 0.27)
        floor_job = self._miner("mFloor4b", 0.10, cap=240000, max_dur=3600)
        floor_job.update({"model": "qwen/qwen3-4b", "maxTurns": 22,
                          "offerOnly": False, "in_progress": 0,
                          "capacity_free_slots": 10})
        feff = self.sup._job_efficiency(floor_job, 1.18)
        self.assertEqual(feff["turns"], 22)
        self.assertGreaterEqual(feff["voucher"], 0.20)
        self.assertEqual(feff["plannedEscrow"], 0.27)
        self.assertTrue(self.sup.miner_passes_gate(floor_job, 1.18))
        # Ranking score: small 0.1092/0.15/729-block job beats
        # big proven 0.2061/1.18/1718-block job on raw and
        # risk-adjusted efficiency (fee force-open 0.851137 +
        # tip 0.065 in both capitals).
        big = self._miner("mBigSlow", 1.18, cap=192000, max_dur=3600)
        big.update({"offerOnly": False, "in_progress": 0,
                    "capacity_free_slots": 10, "operator": "big-op"})
        outcomes = {"miners": {big["miner"]: {
                        "coopSettles": 1, "lastCoopGn": 18320704}},
                    "operators": {}}
        small_eff = self.sup._job_efficiency(amb, 1.18, outcomes)
        big_eff = self.sup._job_efficiency(big, 1.18, outcomes)
        self.assertAlmostEqual(small_eff["capitalEstimate"],
                               1.06613744657, places=9)
        self.assertAlmostEqual(big_eff["capitalEstimate"],
                               2.09613744657, places=9)
        self.assertGreater(small_eff["rawScore"], 2 * big_eff["rawScore"])
        self.assertGreater(small_eff["score"], big_eff["score"])

    def test_gate_voucher_floor_rejects_tiny_job(self):
        # First-pass floor 0.20, fallback 0.09: 4b maxTurns=8
        # voucherEst 0.0728 rejects at both; 12 turns 0.1092 and
        # 14b 8 turns 0.183 serve via fallback alone.
        self.assertEqual(self.sup.MIN_VOUCHER_EST, 0.20)
        tiny = self._miner("mTiny", 0.0, cap=90000, max_dur=1800)
        tiny.update({"model": "qwen/qwen3-4b", "maxTurns": 8})
        self.assertFalse(self.sup.miner_passes_gate(tiny, 1.18))
        self.assertFalse(self.sup.miner_passes_gate(
            tiny, 1.18, min_voucher_est=0.09))
        # 14b 8 turns = 0.183: fallback band (planned 0.25);
        # 12 turns = 0.275 clears Tier A on a 3600 window.
        big = self._miner("mBig8", 0.0, cap=900000, max_dur=3600)
        big.update({"maxTurns": 8})
        self.assertFalse(self.sup.miner_passes_gate(big, 1.18))
        self.assertTrue(self.sup.miner_passes_gate(
            big, 1.18, min_voucher_est=0.09))
        big.update({"maxTurns": 12})
        self.assertTrue(self.sup.miner_passes_gate(big, 1.18))
        short = self._miner("mShort12", 0.0, cap=900000, max_dur=2400)
        short.update({"maxTurns": 12})
        # Planned escrow sizes to 0.37 under the 1.18 ceiling, so
        # the high-escrow short-window rule does not bind.
        self.assertTrue(self.sup.miner_passes_gate(short, 1.18))
        # minEscrow 1.18 forces planned 1.18: shrunken 1800-margin
        # job (10 turns/0.229) fails >=16 turns / >=0.30 voucher.
        dear = self._miner("mShortDear", 1.18, cap=900000, max_dur=2400)
        dear.update({"maxTurns": 12})
        self.assertFalse(self.sup.miner_passes_gate(dear, 1.18))
        # Learned ratio16 cap40434, minEscrow 1.0: at margin 900
        # planned would size to 1.17, same close bet as 1.18, so
        # the >=1.10 threshold replans at margin 1800: 21 turns /
        # 0.481 voucher, planned = minEscrow 1.0.
        pale = self._miner("mPale", 1.0, cap=646950, max_dur=2400)
        pale.update({"operator": "pale-op", "maxTurns": 40})
        pale_outcomes = {"miners": {pale["miner"]: {
            "allowanceRatios": [{"ratio": 16}]}},
            "operators": {"pale-op": {"coopSettles": 1}}}
        eff = self.sup._job_efficiency(pale, 1.18, pale_outcomes)
        self.assertEqual(eff["closeMarginBlocks"], 1800)
        self.assertEqual(eff["turns"], 21)
        self.assertAlmostEqual(eff["voucher"], 0.48091848, places=7)
        self.assertTrue(
            self.sup.miner_passes_gate(pale, 1.18, outcomes=pale_outcomes))
        # spend_args carries base margin 1200 at every ceiling;
        # spend upgrades to 1800 at signing when planned >= 1.10.
        self.assertEqual(eff["plannedEscrow"], 1.0)
        args = self.sup.spend_args(1.18)
        self.assertEqual(args[args.index("--close-margin-blocks") + 1], "1200")

    def test_two_pass_fallback_simple(self):
        # Simple -> run: 0.20 first, 0.09 fallback same scan
        # only when nothing serves at 0.20. Core safety unchanged.
        sup = self.sup
        amb = self._miner("mAmbB", 0.10, cap=240000, max_dur=2400)
        amb.update({"model": "qwen/qwen3-4b", "maxTurns": 12,
                    "operator": "amb-op", "in_progress": 0,
                    "capacity_free_slots": 10})
        big_a = self._miner("mBigA", 0.10, cap=240000, max_dur=3600)
        big_a.update({"model": "qwen/qwen3-4b", "maxTurns": 22,
                      "operator": "big-op", "in_progress": 0,
                      "capacity_free_slots": 10})
        # Fallback voucher ~0.109 passes alone, floor 0.09 handed
        # to spend so pick and pre-sign match (no flap).
        tier, pool, _, floor = sup.select_escrow_tier([amb], (1.18,))
        self.assertEqual((tier, pool, floor), (1.18, [amb], 0.09))
        args = sup.spend_args(0.8, min_voucher_est=floor)
        self.assertEqual(args[args.index("--min-voucher-est") + 1], "0.09")
        self.assertEqual(args[args.index("--min-duration") + 1], "1800")
        cmd = sup.spend_cmd(0, miner=amb["miner"], escrow=0.8,
                            min_voucher_est=floor)
        self.assertEqual(cmd[cmd.index("--min-voucher-est") + 1], "0.09")
        # 0.20 candidate present: fallback never enters pool.
        tier, pool, _, floor = sup.select_escrow_tier(
            [amb, big_a], (1.18,))
        self.assertEqual((pool, floor), ([big_a], 0.20))
        # Below 0.09 rejects at fallback too (4b 8 turns 0.0728).
        tiny = self._miner("mTinyB", 0.0, cap=90000, max_dur=1800)
        tiny.update({"model": "qwen/qwen3-4b", "maxTurns": 8,
                     "operator": "tiny-op"})
        tier, pool, _, _ = sup.select_escrow_tier([tiny], (1.18,))
        self.assertIsNone(tier)
        self.assertEqual(pool, [])
        # Calibration inactive rejects fallback: core never loosens.
        dead = dict(amb, miner="5" + "mDeadB".ljust(47, "A"),
                    calibrationActive=False)
        tier, pool, _, _ = sup.select_escrow_tier([dead], (1.18,))
        self.assertIsNone(tier)
        # Disproportionate big escrow rejects at fallback floor:
        # minEscrow 1.18 forces planned 1.18 for voucher ~0.229
        # with no adaptive proof; lowering floor admits no
        # lopsided lock.
        dear = self._miner("mDearB", 1.18, cap=900000, max_dur=2400)
        dear.update({"maxTurns": 12, "operator": "dear-op"})
        self.assertFalse(sup.miner_passes_gate(
            dear, 1.18, min_voucher_est=0.09))
        tier, pool, _, _ = sup.select_escrow_tier([dear], (1.18,))
        self.assertIsNone(tier)

    def test_operator_ack_fail_cooldown_and_demotion(self):
        # ambitiouslabs 2026-12-24: coop long ago, two miners
        # PendingAck to deadline within ~1.5h, supervisor kept
        # picking the family. >=2 operator session fails/6h with
        # no coop after = tier 0 cooldown, excluded from pool.
        import json as _json, time as _time
        now = int(_time.time() * 1000)
        with open(os.path.join(self.tmp, "miner-outcomes.json"), "w") as f:
            _json.dump({"miners": {}, "operators": {
                "amb-like": {"coopSettles": 3, "sessionFails": 2,
                             "lastCoopAt": now - 20 * 3600_000,
                             "lastFailAt": now - 1800_000},
                "op-one": {"coopSettles": 2, "sessionFails": 1,
                           "lastCoopAt": now - 20 * 3600_000,
                           "lastFailAt": now - 1800_000}}}, f)
        amb = self._miner("mAmb", 0.10, cap=648699, max_dur=3600)
        amb.update({"operator": "amb-like"})
        self.assertEqual(self.sup.miner_finish_tier(amb), 0)
        self.assertEqual(
            self.sup._miner_history_factor(amb, self.sup.load_miner_outcomes()),
            0.25)
        tier, pool, _, floor = self.sup.select_escrow_tier([amb], (0.8, 0.96, 1.18))
        self.assertIsNone(tier)
        self.assertEqual(pool, [])
        one = self._miner("mOne", 0.10, cap=648699, max_dur=3600)
        one.update({"operator": "op-one"})
        self.assertEqual(self.sup.miner_finish_tier(one), 2)
        self.assertEqual(
            self.sup._miner_history_factor(one, self.sup.load_miner_outcomes()),
            0.5)
        # Miner that coop-settled after operator last fail keeps 4.
        with open(os.path.join(self.tmp, "miner-outcomes.json"), "w") as f:
            _json.dump({"miners": {amb["miner"]: {
                            "coopSettles": 1, "lastCoopGn": 18320704,
                            "lastCoopAt": now - 600_000}},
                        "operators": {"amb-like": {
                            "coopSettles": 3, "sessionFails": 2,
                            "lastCoopAt": now - 20 * 3600_000,
                            "lastFailAt": now - 1800_000}}}, f)
        self.assertEqual(self.sup.miner_finish_tier(amb), 4)

    def test_history_factor_ack_truncated_below_full_settle(self):
        now = 1_800_000_000_000
        outcomes = {"miners": {
            "5Full": {"coopSettles": 1, "lastCoopGn": 28_626_100},
            "5Cut": {"coopSettles": 1, "lastCoopGn": 9_160_352,
                     "ackTruncates": 1, "lastAckTruncateAt": now - 3600_000},
            "5Seeded": {"coopSettles": 2},
        }, "operators": {}}
        self.assertEqual(self.sup._miner_history_factor(
            {"miner": "5Full"}, outcomes, now), 1.0)
        cut = self.sup._miner_history_factor({"miner": "5Cut"}, outcomes, now)
        self.assertTrue(0.4 < cut < 0.55, cut)
        self.assertEqual(self.sup._miner_history_factor(
            {"miner": "5Seeded"}, outcomes, now), 0.65)
        self.assertEqual(self.sup._miner_history_factor(
            {"miner": "5Unknown"}, outcomes, now), 1.0)

    def test_p0_scan_ratio_band_and_rejection_breakdown(self):
        self.assertEqual(self.sup.SCAN_INTERVAL_SECONDS, 25)
        self.assertEqual(self.sup.MINER_CACHE_TTL_SECONDS, 25)
        row = self._miner("ratio14b", 1.0, cap=646950, max_dur=3600)
        row.update({"operator": "ratio-op", "maxTurns": 40})
        outcomes = {"miners": {row["miner"]: {
            "allowanceRatios": [{"ratio": 16}, {"ratio": 16}, {"ratio": 60}]}},
            "operators": {}}
        self.assertEqual(self.sup.allowance_ratio_estimate(row, outcomes, "expected"), 16)
        self.assertEqual(self.sup.allowance_ratio_estimate(row, outcomes, "conservative"), 60)
        self.assertEqual(self.sup.allowance_cap_estimate(row, outcomes, "expected"), 40434)
        eff = self.sup._job_efficiency(row, 1.18, outcomes)
        # Tariff brake at planned 1.17 caps 40-turn potential
        # 0.916 to 38 turns / 0.870 (75% of planned escrow).
        self.assertEqual(eff["turns"], 38)
        self.assertAlmostEqual(eff["voucher"], 0.87023344, places=7)
        self.assertEqual(eff["plannedEscrow"], 1.17)
        canonical = self.sup.canonical_job_plan(row, 1.18, outcomes)
        self.assertEqual(canonical["expected"]["allowanceRatio"], 16)
        self.assertEqual(canonical["gate"]["allowanceRatio"], 60)
        self.assertLess(canonical["gateVoucherEstimate"],
                        canonical["voucherEstimate"])
        self.assertEqual(canonical["plannedEscrow"],
                         canonical["expected"]["plannedEscrow"])
        # Pick logging must use the same outcomes ledger as the
        # gate; omitting it falls back to ratio 32 and understates
        # voucher/planned escrow versus spend pre-sign.
        src = open(os.path.join(ROOT, "supervisor.py")).read()
        self.assertIn("escrow_target=escrow_target", src)
        # Quality band is the exact offer-probe set; weak miner excluded.
        best = self._miner("bandBest", 0.10, cap=648699, max_dur=3600)
        best["operator"] = "band-op-best"
        near = self._miner("bandNear", 0.10, cap=600000, max_dur=3600)
        near["operator"] = "band-op-near"
        weak = self._miner("bandWeak", 0.10, cap=130000, max_dur=2400)
        weak["operator"] = "band-op-weak"
        band = self.sup.candidate_band_from_pool([best, near, weak], 0.8, 0, 0)
        self.assertEqual({m["name"] for m in band}, {"bandBest", "bandNear"})
        cmd = self.sup.spend_cmd(0, miner=band[0]["miner"], escrow=0.8,
                                 candidates=[m["miner"] for m in band])
        self.assertIn("--miner-candidates", cmd)
        self.assertNotIn("--strict-miner", cmd)
        # Idle scan explains itself: queue vs calibration first-blockers.
        queued = self._miner("queued", 0.10, cap=648699, max_dur=3600)
        queued.update({"in_progress": 16, "capacity_free_slots": 0})
        uncal = self._miner("uncal", 0.10, cap=648699, max_dur=3600)
        uncal["calibrationActive"] = False
        # ft3 signed-offer probe extra joins behind ft4 band; ft1 weak does not.
        ft4 = self._miner("probeFt4", 0.10, cap=648699, max_dur=3600)
        ft4["operator"] = "probe-op4"
        ft3 = self._miner("probeFt3", 0.10, cap=600000, max_dur=3600)
        ft3["operator"] = "probe-op3"
        probe_outcomes = {"miners": {ft4["miner"]: {"coopSettles": 1}},
                          "operators": {"probe-op3": {"coopSettles": 1}}}
        probe_band = self.sup.candidate_band_from_pool(
            [ft4, ft3, weak], 0.8, 0, 0, outcomes=probe_outcomes)
        self.assertEqual([m["name"] for m in probe_band], ["probeFt4", "probeFt3"])
        self.assertEqual(self.sup.parse_skip_slots_env({"FLOP_SKIP_SLOTS": "0"}, 3), frozenset({0}))
        self.assertEqual(self.sup.parse_skip_slots_env({}, 3), frozenset())
        with self.assertRaises(SystemExit):
            self.sup.parse_skip_slots_env({"FLOP_SKIP_SLOTS": "0,1,2"}, 3)
        with self.assertRaises(SystemExit):
            self.sup.parse_skip_slots_env({"FLOP_SKIP_SLOTS": "3"}, 3)
        pricey_uncal = self._miner("priceyUncal", 5.0, cap=648699, max_dur=3600)
        pricey_uncal["calibrationActive"] = False
        short_uncal = self._miner("shortUncal", 0.10, cap=648699, max_dur=600)
        short_uncal["calibrationActive"] = False
        breakdown = self.sup.gate_rejection_breakdown(
            [queued, uncal, pricey_uncal, short_uncal],
            (0.8, 0.96, 1.18), outcomes={"miners": {}, "operators": {}})
        self.assertEqual(breakdown.get("queue"), 1)
        self.assertEqual(breakdown.get("calibration"), 1)
        self.assertEqual(breakdown.get("escrow"), 1)
        self.assertEqual(breakdown.get("duration_turns"), 1)

    def test_operator_reservation_intent_and_external_spend(self):
        # Parallel3 2026-12-25 regression: orphan W2 spend was
        # pre-journal after supervisor restart; W1 picked the same
        # miner/operator because only journals were excluded.
        pale = self._miner("pale", 1.0, cap=646950, max_dur=3600)
        pale["operator"] = "tlaumonier-like"
        sibling = self._miner("sibling", 1.0, cap=646950, max_dur=3600)
        sibling["operator"] = "tlaumonier-like"
        other = self._miner("otherop", 1.0, cap=646950, max_dur=3600)
        other["operator"] = "other-op"
        import json as _json
        with open(os.path.join(self.tmp, "miner-outcomes.json"), "w") as f:
            _json.dump({"miners": {}, "operators": {
                "tlaumonier-like": {"coopSettles": 1},
                "other-op": {"coopSettles": 1}}}, f)
        # Band itself is one candidate per operator.
        band = self.sup.candidate_band_from_pool(
            [pale, sibling, other], 1.18, 1, 0)
        self.assertEqual({m["operator"] for m in band},
                         {"tlaumonier-like", "other-op"})
        self.assertEqual(len(band), 2)
        # Persisted intent reserves candidate miner+operator for
        # other slots even with no journal yet.
        self.sup.write_open_intent(2, [pale], escrow=1.18)
        miners, ops, blockers = self.sup.reserved_miners_operators(
            1, rows=[pale, sibling, other], external=[])
        self.assertIn(pale["miner"].lower(), miners)
        self.assertIn("tlaumonier-like", ops)
        self.assertEqual(blockers, [])
        tier, pool, _, floor = self.sup.select_escrow_tier(
            [pale, sibling, other], (1.18,),
            exclude_miners=miners, exclude_operators=ops)
        self.assertEqual(tier, 1.18)
        self.assertEqual([m["name"] for m in pool], ["otherop"])
        self.sup.clear_open_intent(2)
        # External cmdline alone (intent lost/manual spend) also
        # reserves miner and, via directory row, its operator.
        parsed = self.sup.parse_spend_cmdline(
            b"node\0spend_multiturn.mjs\0--slot\02\0--journal\0"
            b"/tmp/journal-w2.json\0--miner\0" +
            pale["miner"].encode() + b"\0--strict-miner\0")
        self.assertEqual(parsed["slot"], 2)
        self.assertEqual(parsed["miners"], [pale["miner"]])
        miners, ops, blockers = self.sup.reserved_miners_operators(
            1, rows=[pale, sibling, other],
            external=[{"pid": 4242, "ppid": 1, **parsed}])
        self.assertIn("tlaumonier-like", ops)
        self.assertEqual(blockers, [])
        # External spend with unattributable operator fails closed.
        miners, ops, blockers = self.sup.reserved_miners_operators(
            1, rows=[],
            external=[{"pid": 4243, "ppid": 1, "slot": 2,
                       "journal": None, "miners": [pale["miner"]]}])
        self.assertTrue(blockers)
        # Resume orphan with no --miner flag: its nonterminal slot
        # journal attributes miner+operator, so a third slot may
        # open with a different operator instead of fail-closing
        # until the orphan exits (parallel3 activation regression).
        with open(self.sup.journal_path(2), "w") as f:
            _json.dump({"state": "confirmed", "miner": pale["miner"],
                        "operator": "tlaumonier-like"}, f)
        miners, ops, blockers = self.sup.reserved_miners_operators(
            1, rows=[pale, sibling, other],
            external=[{"pid": 4244, "ppid": 1, "slot": 2,
                       "journal": self.sup.journal_path(2),
                       "miners": []}])
        self.assertIn(pale["miner"].lower(), miners)
        self.assertIn("tlaumonier-like", ops)
        self.assertEqual(blockers, [])
        # The same orphan without journal proof still fails closed.
        os.remove(self.sup.journal_path(2))
        miners, ops, blockers = self.sup.reserved_miners_operators(
            1, rows=[pale, sibling, other],
            external=[{"pid": 4245, "ppid": 1, "slot": 2,
                       "journal": self.sup.journal_path(2),
                       "miners": []}])
        self.assertTrue(blockers)

    def test_close_expiry_and_slow_ack_demote_ranking(self):
        now = 1_800_000_000_000
        row = self._miner("closeExp", 1.0, cap=646950, max_dur=3600)
        row["operator"] = "close-op"
        outcomes = {
            "miners": {row["miner"]: {
                "coopSettles": 1, "lastCoopGn": 44_656_716,
                "lastCoopAt": now - 20 * 3600_000,
                "closeExpiries": 1,
                "lastCloseExpiryAt": now - 3600_000}},
            "operators": {"close-op": {
                "coopSettles": 3,
                "lastCoopAt": now - 20 * 3600_000,
                "closeExpiries": 1,
                "lastCloseExpiryAt": now - 3600_000}}}
        # Ambiguous close expiry: cap proven tier at 2 and
        # penalize efficiency x0.35, no ban.
        self.assertEqual(
            self.sup.miner_finish_tier(row, outcomes, now), 2)
        self.assertAlmostEqual(
            self.sup._miner_history_factor(row, outcomes, now),
            0.35, places=6)
        # Coop settle after expiry clears both.
        outcomes["miners"][row["miner"]]["lastCoopAt"] = now - 60_000
        outcomes["operators"]["close-op"]["lastCoopAt"] = now - 60_000
        self.assertEqual(
            self.sup.miner_finish_tier(row, outcomes, now), 4)
        self.assertEqual(
            self.sup._miner_history_factor(row, outcomes, now), 1.0)
        # Slow ack >300 blocks halves history factor for 24h.
        slow = {"miners": {row["miner"]: {
                    "coopSettles": 1, "lastCoopGn": 44_656_716,
                    "lastCoopAt": now - 20 * 3600_000,
                    "lastAckLatencyBlocks": 450,
                    "lastAckLatencyAt": now - 3600_000}},
                "operators": {}}
        self.assertAlmostEqual(
            self.sup._miner_history_factor(row, slow, now),
            0.5, places=6)
        self.assertEqual(
            self.sup.miner_finish_tier(row, slow, now), 3)

    def test_adaptive_probability_mirror(self):
        sup = self.sup
        now = 1_800_000_000_000
        row = {"miner": "5Adapt", "operator": "adapt-op"}
        unknown = sup.adaptive_outcome_probability(row, {}, now)
        self.assertAlmostEqual(unknown["pServe"], 0.4, places=9)
        self.assertAlmostEqual(unknown["pClose"], 0.5, places=9)
        self.assertAlmostEqual(unknown["pSuccess"], 0.20, places=9)
        def ev(kind, age_h, i=0):
            return {"kind": kind, "at": now - age_h * 3600_000,
                    "channelId": f"0x{kind}{i}"}
        settled = sup.adaptive_outcome_probability(row, {"miners": {
            "5Adapt": {"events": [ev("coop-settle", 1)]}},
            "operators": {}}, now)
        self.assertGreater(settled["pSuccess"], unknown["pSuccess"])
        failed = sup.adaptive_outcome_probability(row, {"miners": {
            "5Adapt": {"events": [ev("session-fail", 0.5)]}},
            "operators": {}}, now)
        self.assertLess(failed["pSuccess"], unknown["pSuccess"])
        self.assertLess(failed["pServe"], 0.32)
        old_fail = sup.adaptive_outcome_probability(row, {"miners": {
            "5Adapt": {"events": [ev("session-fail", 48)]}},
            "operators": {}}, now)
        self.assertGreater(old_fail["pSuccess"], failed["pSuccess"])
        self.assertAlmostEqual(old_fail["pSuccess"],
                               unknown["pSuccess"], delta=0.02)
        rehab = sup.adaptive_outcome_probability(row, {"miners": {
            "5Adapt": {"events": [ev("session-fail", 3),
                                  ev("coop-settle", 2, 1),
                                  ev("coop-settle", 1, 2)]}},
            "operators": {}}, now)
        self.assertGreater(rehab["pSuccess"], unknown["pSuccess"])
        own = sup.adaptive_outcome_probability(row, {"miners": {
            "5Adapt": {"events": [ev("coop-settle", 1),
                                  ev("coop-settle", 1, 1)]}},
            "operators": {}}, now)
        via_op = sup.adaptive_outcome_probability(row, {"miners": {},
            "operators": {"adapt-op": {"events": [
                ev("coop-settle", 1), ev("coop-settle", 1, 1)]}}}, now)
        self.assertGreater(own["pSuccess"], via_op["pSuccess"])
        self.assertGreater(via_op["pSuccess"], unknown["pSuccess"])
        # JS parity spot values (same fixture in common.test.mjs):
        # one settle 1h ago, one session-fail 0.5h ago.
        self.assertAlmostEqual(settled["pServe"], 0.5373819442773076, delta=1e-9)
        self.assertAlmostEqual(failed["pServe"], 0.30426933133780387, delta=1e-9)

    def test_adaptive_ev_gate_disproportionate_min_escrow(self):
        import time as _time
        sup = self.sup
        # minEscrow 1.0, cap 420000, 2400 window: ~13 turns /
        # 0.298 voucher for ~2.23 capital at margin 1200. Unknown/legacy-operator
        # evidence must not pass at the default 0.20 floor.
        dear = self._miner("dearweak", 1.0, cap=420000, max_dur=2400)
        job = sup._job_efficiency(dear, 1.18, {"miners": {},
                                                "operators": {}},
                                  ratio_mode="conservative")
        self.assertTrue(job["disproportionateMinEscrow"])
        self.assertFalse(job["evGateOk"])
        self.assertFalse(sup.miner_passes_gate(
            dear, 1.18, outcomes={"miners": {}, "operators": {}}))
        # Five recent proven coop-settles clear the EV thresholds.
        now_ms = int(_time.time() * 1000)
        proven = {"miners": {dear["miner"]: {"events": [
            {"kind": "coop-settle", "at": now_ms - 3600_000,
             "channelId": f"0xd{i}"} for i in range(5)]}},
            "operators": {}}
        pjob = sup._job_efficiency(dear, 1.18, proven,
                                   ratio_mode="conservative")
        self.assertGreaterEqual(pjob["pSuccess"], 0.50)
        self.assertGreaterEqual(pjob["expectedVoucherPerCapital"], 0.06)
        self.assertTrue(pjob["evGateOk"])
        self.assertTrue(sup.miner_passes_gate(dear, 1.18,
                                              outcomes=proven))
        # Ordinary floor job is not disproportionate.
        floor = self._miner("floorok", 0.45, cap=240000, max_dur=3600)
        fjob = sup._job_efficiency(floor, 0.69, {"miners": {},
                                                 "operators": {}},
                                   ratio_mode="conservative")
        self.assertFalse(fjob["disproportionateMinEscrow"])
        self.assertTrue(fjob["evGateOk"])

    def test_voucher_max_sustainability_mirror(self):
        sup = self.sup
        # Parity spot values with cycleSustainabilityFactor (JS).
        self.assertAlmostEqual(
            sup._cycle_sustainability_factor(0.32, 0.91613744657),
            0.8620303046450271, delta=1e-12)
        self.assertAlmostEqual(
            sup._cycle_sustainability_factor(1.0, 0.91613744657),
            1.0293518937005, delta=1e-12)
        self.assertEqual(
            sup._cycle_sustainability_factor(9, 0.91613744657), 1.20)
        self.assertAlmostEqual(
            sup._cycle_sustainability_factor(0, 0.91613744657),
            0.825, delta=1e-12)
        # Proven big proportionate job outranks unknown small job;
        # fields exposed for logs/audit.
        import time as _time
        now_ms = int(_time.time() * 1000)
        big = self._miner("bigproven", 0.5, cap=600000)
        small = self._miner("smallunknown", 0.10, cap=144128)
        small.update({"model": "qwen/qwen3-4b", "in_progress": 11,
                      "capacity_free_slots": 21, "signed_offer": True})
        outcomes = {"miners": {big["miner"]: {"events": [
            {"kind": "coop-settle", "at": now_ms - 3600_000,
             "channelId": f"0xb{i}"} for i in range(3)]}},
            "operators": {}}
        bjob = sup._job_efficiency(big, 1.18, outcomes,
                                   ratio_mode="expected",
                                   now_ms=now_ms)
        sjob = sup._job_efficiency(small, 1.18,
                                   {"miners": {}, "operators": {}},
                                   ratio_mode="expected",
                                   now_ms=now_ms)
        self.assertGreater(bjob["score"], 5 * sjob["score"])
        self.assertGreater(bjob["expectedVoucherPerHour"],
                           5 * sjob["expectedVoucherPerHour"])
        self.assertGreater(bjob["sustainabilityFactor"],
                           sjob["sustainabilityFactor"])
        self.assertLess(sjob["cycleNetEstimate"], -0.9)
        self.assertTrue(sjob["evGateOk"])  # fallback still passes

    def test_parse_spend_expired_resume_evidence(self):
        text = ("[channel-window] phase=open at=2026-12-25T00:00:00Z "
                "block=1961132 openedAt=1957412 authoredOpenedAt=null "
                "maxDuration=3600 snapshotCap=100 currentCap=100 "
                "state=Open\n"
                "session/info -> 401 unauthorized\n")
        r = self.sup.parse_spend(text)
        self.assertEqual(r["channelWindowBlock"], 1961132)
        self.assertEqual(r["channelOpenedAt"], 1957412)
        self.assertEqual(r["channelMaxDuration"], 3600)
        self.assertEqual(r["channelWindowState"], "Open")
        self.assertTrue(r["sessionInfo401"])
        r2 = self.sup.parse_spend(
            "session/open -> 409 channel retirement requires "
            "reconciliation")
        self.assertTrue(r2["sessionOpen409"])
        r3 = self.sup.parse_spend(
            "409 channel capacity reservation released; "
            "open another channel")
        self.assertTrue(r3["sessionOpen409"])
        # Generic 409 close-in-progress is not session rejection.
        r4 = self.sup.parse_spend("409 close is in progress")
        self.assertFalse(r4["sessionOpen409"])
        self.assertFalse(r4["sessionInfo401"])

    def test_expired_resume_park_decision_and_persistence(self):
        sup = self.sup
        journal = {"channelId": "0xabc", "openedAt": 1957412,
                   "maxDuration": 3600, "ackDeadline": 1957955}
        expired = {"turnsOk": 0, "channelWindowBlock": 1961132,
                   "channelOpenedAt": 1957412,
                   "channelMaxDuration": 3600,
                   "sessionInfo401": True, "sessionOpen409": False}
        d1 = sup.expired_resume_park_decision(journal, expired, 0)
        self.assertTrue(d1["park"])
        self.assertEqual(d1["sleepSeconds"], 300)
        self.assertEqual(d1["expiryBlock"], 1961012)
        # Exponential spacing, capped at 1800s probe interval.
        self.assertEqual(sup.expired_resume_park_decision(
            journal, expired, 1)["sleepSeconds"], 600)
        self.assertEqual(sup.expired_resume_park_decision(
            journal, expired, 2)["sleepSeconds"], 1200)
        self.assertEqual(sup.expired_resume_park_decision(
            journal, expired, 3)["sleepSeconds"], 1800)
        self.assertEqual(sup.expired_resume_park_decision(
            journal, expired, 9)["sleepSeconds"], 1800)
        # Ack-deadline passed + 409 capacity also parks.
        ack = dict(expired, channelWindowBlock=1958000,
                   sessionInfo401=False, sessionOpen409=True)
        self.assertTrue(sup.expired_resume_park_decision(
            journal, ack, 0)["park"])
        # Not expired yet: normal 60s retry, no park.
        early = dict(expired, channelWindowBlock=1957500)
        d = sup.expired_resume_park_decision(journal, early, 0)
        self.assertFalse(d["park"])
        self.assertEqual(d["reason"], "window-not-expired")
        # Expired but no session rejection: no park (close may work).
        quiet = dict(expired, sessionInfo401=False)
        self.assertFalse(sup.expired_resume_park_decision(
            journal, quiet, 0)["park"])
        # Turns progress clears: never park a serving channel.
        serving = dict(expired, turnsOk=3)
        d = sup.expired_resume_park_decision(journal, serving, 4)
        self.assertFalse(d["park"])
        self.assertEqual(d["failures"], 0)
        # Persistence survives supervisor restart (state file):
        # remaining probe wait is honored for the same channel
        # only, and record/clear round-trips.
        rec = sup.record_expired_resume_park(0, journal, expired,
                                             now_ts=1000.0)
        self.assertTrue(rec["park"])
        self.assertEqual(sup.expired_resume_park_remaining(
            0, journal, now_ts=1100.0), 200)
        self.assertEqual(sup.expired_resume_park_remaining(
            0, {"channelId": "0xother"}, now_ts=1100.0), 0)
        self.assertEqual(sup.expired_resume_park_remaining(
            0, journal, now_ts=2000.0), 0)
        rec2 = sup.record_expired_resume_park(0, journal, expired,
                                              now_ts=2000.0)
        self.assertEqual(rec2["failures"], 2)
        self.assertEqual(rec2["sleepSeconds"], 600)
        # Recovery: turns progress clears persisted park.
        sup.record_expired_resume_park(0, journal, serving,
                                       now_ts=2100.0)
        self.assertEqual(sup.expired_resume_park_remaining(
            0, journal, now_ts=2100.0), 0)
        sup.record_expired_resume_park(0, journal, expired,
                                       now_ts=2200.0)
        sup.clear_expired_resume_park(0)
        self.assertEqual(sup.expired_resume_park_remaining(
            0, journal, now_ts=2200.0), 0)

    def test_expired_park_worker_wiring_and_open_paused(self):
        import inspect
        src = inspect.getsource(self.sup.worker)
        # Park check happens inside the pending-journal branch,
        # before launching resume spend; parked slot continues
        # (sleeps) instead of falling through to a new open.
        park_at = src.index("expired_resume_park_remaining(slot, jr)")
        pending_at = src.index("if pending:")
        # OPEN_PAUSED check precedes the pending branch but is
        # conditioned on `not pending`, so resume/park proceed.
        self.assertIn("not pending and open_paused()", src)
        self.assertLess(pending_at, park_at)
        self.assertIn("record_expired_resume_park(slot, jr, r)", src)
        self.assertIn("clear_expired_resume_park(slot)", src)
        # OPEN_PAUSED still only gates new opens, not resume/park.
        self.assertIn("OPEN_PAUSED: new opens paused", src)

    def test_wait_while_paused_ends_with_the_pause(self):
        naps = []
        states = iter([True, True, False])
        with mock.patch.object(self.sup, "open_paused", lambda: next(states)):
            self.sup.wait_while_paused(sleep=naps.append)
        self.assertEqual(naps, [5, 5])
        naps.clear()
        with mock.patch.object(self.sup, "open_paused", lambda: True):
            self.sup.wait_while_paused(limit=20, sleep=naps.append)
        self.assertEqual(naps, [5] * 4)

    def test_flopscan_shadow_env_defaults_and_validation(self):
        parse = self.sup.parse_flopscan_shadow_env
        self.assertEqual(parse({}), {
            "enabled": True,
            "gateEnabled": False,
            "gateFailClosed": False,
            "baseUrl": "https://testnet.flopscan.io",
            "cacheSeconds": 600,
            "timeoutSeconds": 4,
            "minSample6h": 5,
            "minPaid6h": 5,
            "minLongPaid6h": 3,
            "maxStaleLockedRatio": 0.34,
            "staleLockedAgeMinutes": 90,
            "maxLastLongPaidAgeMinutes": 120,
            "maxBadEndRatio": 0.34,
            "minMedianVoucher": 0.10,
        })
        custom = parse({
            "FLOP_FLOPSCAN_GATE": "1",
            "FLOP_FLOPSCAN_GATE_FAIL_CLOSED": "1",
            "FLOP_FLOPSCAN_SHADOW_MIN_PAID_6H": "10",
            "FLOP_FLOPSCAN_SHADOW_MAX_STALE_LOCKED_RATIO": "0.25",
            "FLOP_FLOPSCAN_SHADOW_MAX_LAST_LONG_PAID_AGE_MINUTES": "0",
        })
        self.assertTrue(custom["gateEnabled"])
        self.assertTrue(custom["gateFailClosed"])
        self.assertEqual(custom["minPaid6h"], 10)
        self.assertEqual(custom["maxStaleLockedRatio"], 0.25)
        self.assertEqual(custom["maxLastLongPaidAgeMinutes"], 0)
        self.assertFalse(parse({"FLOP_FLOPSCAN_SHADOW": "0"})["enabled"])
        for env in ({"FLOP_FLOPSCAN_SHADOW": "yes"},
                    {"FLOP_FLOPSCAN_GATE": "yes"},
                    {"FLOP_FLOPSCAN_GATE_FAIL_CLOSED": "2"},
                    {"FLOP_FLOPSCAN_URL": "ftp://example"},
                    {"FLOP_FLOPSCAN_SHADOW_CACHE_SECONDS": "10"},
                    {"FLOP_FLOPSCAN_SHADOW_TIMEOUT_SECONDS": "99"},
                    {"FLOP_FLOPSCAN_SHADOW_MIN_PAID_6H": "-1"},
                    {"FLOP_FLOPSCAN_SHADOW_MAX_STALE_LOCKED_RATIO": "2"},
                    {"FLOP_FLOPSCAN_SHADOW_STALE_LOCKED_AGE_MINUTES": "999"},
                    {"FLOP_FLOPSCAN_SHADOW_MAX_LAST_LONG_PAID_AGE_MINUTES": "-1"},
                    {"FLOP_FLOPSCAN_SHADOW_MIN_MEDIAN_VOUCHER": "x"}):
            with self.assertRaises(SystemExit, msg=str(env)):
                parse(env)

    def _shadow_record(self, now, rows):
        return {"work": {"recentSessions": [
            {"channelId": f"0x{i}", "agent": agent,
             "escrow": str(int(escrow * 10**18)),
             "aggregateGn": gn, "openedAt": now - age_min * 60_000,
             "updatedAt": now - age_min * 60_000 + minutes * 60_000,
             "paymentStatus": payment,
             "status": "open" if payment == "LOCKED" else "closed",
             "capGflopsPerSec": cap}
            for i, (agent, escrow, gn, age_min, minutes, payment, cap)
            in enumerate(rows)]}}

    def test_flopscan_shadow_summary_filters_and_typical_pace(self):
        sup = self.sup
        now = 10_000_000_000
        record = self._shadow_record(now, [
            # Newest first after normalization. Two dropped in the
            # latest three similar-escrow ends -> would-skip miner.
            ("served-a", 1.0, 0, 10, 5, "REFUNDED", 0),
            ("served-a", 1.1, 0, 20, 5, "REFUNDED", 0),
            ("served-a", 0.9, 12_000_000, 30, 20, "PAID", 40000),
            ("served-b", 1.0, 18_000_000, 40, 30, "PAID", 40000),
            ("served-c", 1.2, 24_000_000, 50, 40, "PAID", 40000),
            # Unserved agent refund is noise and must not count.
            ("never-served", 1.0, 0, 60, 5, "REFUNDED", 0),
            # Escrow outside 0.8x..1.25x of planned 1.0.
            ("served-a", 2.0, 30_000_000, 70, 30, "PAID", 40000),
            # Our own channel is deduped before summary.
            (sup.ADDR, 1.0, 0, 5, 5, "REFUNDED", 0),
        ])
        sessions = sup.flopscan_shadow_sessions(
            record, now_ms=now, own_agent=sup.ADDR)
        self.assertNotIn(sup.ADDR, [s["agent"] for s in sessions])
        summary = sup.flopscan_shadow_summary(
            sessions, 1.0, {"served-a", "served-b", "served-c"})
        self.assertEqual(
            (summary["paid"], summary["dropped"],
             summary["refunded"], summary["sample"]), (3, 2, 0, 5))
        self.assertTrue(summary["wouldSkipMiner"])
        self.assertEqual(summary["typicalGn"], 18_000_000)
        self.assertEqual(summary["typicalMedianGn"], 18_000_000)
        self.assertEqual(summary["typicalSample"], 3)
        # Paces: 600k, 600k, 600k Gn/min.
        self.assertEqual(summary["paceGnPerMin"], 600_000)
        self.assertEqual(summary["paceSample"], 3)

    def test_flopscan_shadow_onchain_stats_weak_vs_strong(self):
        # Regression 2026-12-27: dtmvycmcsd had no similar-escrow
        # sample at escrow 5, so the old shadow logged wouldSkip
        # false while 6h on-chain was 3 paid / 31 locked. Overall
        # 6h stats must flag that shape and clear a tora-fleet
        # shape (many paid, minority locked).
        sup = self.sup
        now = 10_000_000_000
        weak = self._shadow_record(now, [
            ("a", 1.3, 24_000_000, 300, 70, "PAID", 14000),
            ("b", 1.2, 100_000, 290, 70, "PAID", 14000),
            ("c", 0.8, 12_000_000, 280, 55, "PAID", 14000),
            ("d", 1.1, 0, 270, 30, "REFUNDED", 14000),
        ] + [("e", 1.2, 0, 10 + i, 0, "LOCKED", 14000)
             for i in range(31)])
        weak_stats = sup.flopscan_shadow_onchain_stats(
            sup.flopscan_shadow_sessions(weak, now_ms=now),
            now_ms=now)
        self.assertEqual(
            (weak_stats["paid6h"], weak_stats["longPaid6h"],
             weak_stats["dropped6h"], weak_stats["refunded6h"],
             weak_stats["locked6h"], weak_stats["open6h"],
             weak_stats["total6h"]), (3, 2, 0, 1, 31, 31, 35))
        self.assertTrue(weak_stats["wouldSkipOnchain"])
        self.assertEqual(
            (weak_stats["freshLocked6h"],
             weak_stats["staleLocked6h"]), (31, 0))
        self.assertEqual(weak_stats["wouldSkipReasons"], [
            "low_paid_6h", "low_long_paid_6h",
            "stale_last_long_paid"])
        self.assertAlmostEqual(weak_stats["medianVoucher"], 0.24)
        self.assertEqual(weak_stats["medianMinutes"], 70.0)

        strong = self._shadow_record(now, [
            (f"agent-{i}", 5.0, 15_000_000, 300 - i * 5, 30,
             "PAID", 21000) for i in range(35)
        ] + [("x", 5.0, 0, 200, 30, "REFUNDED", 21000),
             ("y", 5.0, 0, 190, 30, "REFUNDED", 21000),
        ] + [("z", 5.0, 0, 10 + i, 0, "LOCKED", 21000)
             for i in range(13)])
        strong_stats = sup.flopscan_shadow_onchain_stats(
            sup.flopscan_shadow_sessions(strong, now_ms=now),
            now_ms=now)
        self.assertEqual(
            (strong_stats["paid6h"], strong_stats["longPaid6h"],
             strong_stats["refunded6h"], strong_stats["locked6h"]),
            (35, 35, 2, 13))
        self.assertFalse(strong_stats["wouldSkipOnchain"])
        self.assertEqual(strong_stats["wouldSkipReasons"], [])
        self.assertAlmostEqual(strong_stats["medianVoucher"], 0.30)

        # Thresholds are configurable and shadow-only: relaxing
        # them clears the weak miner without touching any pick.
        relaxed = sup.flopscan_shadow_onchain_stats(
            sup.flopscan_shadow_sessions(weak, now_ms=now),
            thresholds={"minPaid6h": 0, "minLongPaid6h": 0,
                        "maxStaleLockedRatio": 1.0,
                        "maxLastLongPaidAgeMinutes": 0},
            now_ms=now)
        self.assertFalse(relaxed["wouldSkipOnchain"])
        # Empty history is insufficient evidence, not a clean pass.
        empty = sup.flopscan_shadow_onchain_stats([], now_ms=now)
        self.assertTrue(empty["wouldSkipOnchain"])
        self.assertIn("insufficient_sample_6h",
                      empty["wouldSkipReasons"])
        self.assertIsNone(empty["medianVoucher"])

    def test_flopscan_shadow_onchain_stats_audit_regressions(self):
        # Audit 2026-12-27 (b5881bd): recency, fresh-vs-stale
        # locked, dropped double counting, threshold 0 disable.
        sup = self.sup
        now = 10_000_000_000

        def stats(rows, thresholds=None):
            return sup.flopscan_shadow_onchain_stats(
                sup.flopscan_shadow_sessions(
                    self._shadow_record(now, rows), now_ms=now),
                thresholds=thresholds, now_ms=now)

        # HIGH: paid all morning, dead for the last 2 hours. The
        # 6h ratios still pass; only recency catches it.
        recent_death = stats(
            [(f"a{i}", 5.0, 15_000_000, 210 + i * 5, 30,
              "PAID", 21000) for i in range(20)]
            + [("z", 5.0, 0, 5 + i * 8, 0, "LOCKED", 21000)
               for i in range(15)])
        self.assertEqual(recent_death["lastLongPaidAgeMinutes"], 180.0)
        self.assertTrue(recent_death["wouldSkipOnchain"])
        self.assertEqual(recent_death["wouldSkipReasons"],
                         ["stale_last_long_paid"])
        # Recency threshold 0 disables the check.
        self.assertFalse(stats(
            [(f"a{i}", 5.0, 15_000_000, 210 + i * 5, 30,
              "PAID", 21000) for i in range(20)]
            + [("z", 5.0, 0, 5 + i * 8, 0, "LOCKED", 21000)
               for i in range(15)],
            thresholds={"maxLastLongPaidAgeMinutes": 0})
            ["wouldSkipOnchain"])

        # MEDIUM: busy healthy rig (surfai shape) with many fresh
        # in-flight locked channels must not false-skip.
        surfai = stats(
            [(f"a{i}", 5.0, 15_000_000, 40 + i * 5, 30,
              "PAID", 21000) for i in range(18)]
            + [("d", 5.0, 0, 60, 0, "LOCKED", 0)]
            + [("z", 5.0, 0, 5 + i, 0, "LOCKED", 21000)
               for i in range(25)])
        self.assertEqual(
            (surfai["dropped6h"], surfai["locked6h"],
             surfai["freshLocked6h"], surfai["staleLocked6h"],
             surfai["total6h"]), (1, 25, 25, 0, 44))
        self.assertFalse(surfai["wouldSkipOnchain"])

        # MEDIUM: outcrop.vc shape; dropped rows are LOCKED on
        # Flopscan and must not inflate locked, and only the 4
        # stale locked count toward the zombie ratio.
        outcrop = stats(
            [(f"a{i}", 5.0, 15_000_000, 40 + i * 4, 30,
              "PAID", 21000) for i in range(24)]
            + [("d", 5.0, 0, 60 + i, 0, "LOCKED", 0)
               for i in range(5)]
            + [("s", 5.0, 0, 100 + i * 10, 0, "LOCKED", 21000)
               for i in range(4)]
            + [("z", 5.0, 0, 5 + i, 0, "LOCKED", 21000)
               for i in range(16)])
        self.assertEqual(
            (outcrop["dropped6h"], outcrop["locked6h"],
             outcrop["freshLocked6h"], outcrop["staleLocked6h"],
             outcrop["total6h"]), (5, 20, 16, 4, 49))
        self.assertAlmostEqual(outcrop["staleLockedRatio"], 0.1212)
        self.assertFalse(outcrop["wouldSkipOnchain"])

        # Fresh locked channels must not dilute the stale
        # ratio: 10 paid (finished 90m ago) + 14 stale locked
        # + 26 fresh locked is 14/24 = 0.583 among settled-age
        # sessions, not 14/50 = 0.28 over the raw total.
        diluted = stats(
            [(f"a{i}", 5.0, 15_000_000, 120, 30,
              "PAID", 21000) for i in range(10)]
            + [("s", 5.0, 0, 100 + i, 0, "LOCKED", 21000)
               for i in range(14)]
            + [("z", 5.0, 0, 5 + i, 0, "LOCKED", 21000)
               for i in range(26)])
        self.assertEqual(
            (diluted["paid6h"], diluted["freshLocked6h"],
             diluted["staleLocked6h"], diluted["total6h"]),
            (10, 26, 14, 50))
        self.assertAlmostEqual(diluted["staleLockedRatio"], 0.5833)
        self.assertTrue(diluted["wouldSkipOnchain"])
        self.assertEqual(diluted["wouldSkipReasons"],
                         ["high_stale_locked_ratio"])
        # Denominator guard: fresh-only history has ratio 0,
        # not a division by zero.
        fresh_only = stats(
            [("z", 5.0, 0, 5 + i, 0, "LOCKED", 21000)
             for i in range(26)])
        self.assertEqual(fresh_only["staleLockedRatio"], 0.0)

        # MEDIUM PoC: 5 paid + 4 dropped(cap=0, LOCKED) counts
        # each session once.
        double = stats(
            [(f"a{i}", 5.0, 15_000_000, 40 + i * 5, 30,
              "PAID", 21000) for i in range(5)]
            + [("d", 5.0, 0, 30 + i, 0, "LOCKED", 0)
               for i in range(4)])
        self.assertEqual(
            (double["paid6h"], double["dropped6h"],
             double["locked6h"], double["total6h"]), (5, 4, 0, 9))

        # Zombie shape (dtmvycmcsd): stale locked majority.
        zombie = stats(
            [("a", 1.3, 24_000_000, 300, 70, "PAID", 14000),
             ("b", 1.2, 100_000, 290, 70, "PAID", 14000),
             ("c", 0.8, 12_000_000, 280, 55, "PAID", 14000),
             ("d", 1.1, 0, 270, 30, "REFUNDED", 14000)]
            + [("s", 1.2, 0, 95 + i * 5, 0, "LOCKED", 14000)
               for i in range(20)]
            + [("z", 1.2, 0, 5 + i * 5, 0, "LOCKED", 14000)
               for i in range(12)])
        self.assertEqual(
            (zombie["locked6h"], zombie["freshLocked6h"],
             zombie["staleLocked6h"]), (32, 12, 20))
        self.assertIn("high_stale_locked_ratio",
                      zombie["wouldSkipReasons"])
        self.assertIn("stale_last_long_paid",
                      zombie["wouldSkipReasons"])

        # LOW: every threshold disabled (0 / 1.0) on empty
        # history is a clean pass, including median voucher 0.
        disabled = sup.flopscan_shadow_onchain_stats(
            [], thresholds={
                "minSample6h": 0, "minPaid6h": 0,
                "minLongPaid6h": 0, "maxStaleLockedRatio": 1.0,
                "maxBadEndRatio": 1.0, "minMedianVoucher": 0,
                "maxLastLongPaidAgeMinutes": 0}, now_ms=now)
        self.assertFalse(disabled["wouldSkipOnchain"])
        self.assertEqual(disabled["wouldSkipReasons"], [])

    def test_flopscan_gate_filter_band(self):
        # Optional hard gate: default off (log-only), fail-soft
        # for unavailable evidence unless fail-closed opted in.
        sup = self.sup
        band = [{"miner": "clean-miner", "operator": "op-a"},
                {"miner": "zombie-miner", "operator": "op-b"},
                {"miner": "unknown-miner", "operator": "op-c"}]
        summaries = [
            {"miner": "clean-miner", "wouldSkipOnchain": False,
             "wouldSkipReasons": []},
            {"miner": "zombie-miner", "wouldSkipOnchain": True,
             "wouldSkipReasons": ["high_stale_locked_ratio",
                                  "stale_last_long_paid"]},
            # unknown-miner: no summary = unavailable evidence.
        ]
        # Gate off: band untouched even with a would-skip miner.
        kept, rejected = sup.filter_band_by_flopscan_gate(
            band, summaries, gate_enabled=False)
        self.assertEqual(kept, band)
        self.assertEqual(rejected, [])
        # Gate on, fail-soft: zombie removed, unavailable kept.
        kept, rejected = sup.filter_band_by_flopscan_gate(
            band, summaries, gate_enabled=True, fail_closed=False)
        self.assertEqual([m["miner"] for m in kept],
                         ["clean-miner", "unknown-miner"])
        self.assertEqual(len(rejected), 1)
        self.assertEqual(rejected[0]["miner"], "zombie-miner")
        self.assertFalse(rejected[0]["unavailable"])
        self.assertIn("stale_last_long_paid", rejected[0]["reasons"])
        # Gate on, fail-closed: unavailable also removed, flagged
        # unavailable so the caller never cools it down.
        kept, rejected = sup.filter_band_by_flopscan_gate(
            band, summaries, gate_enabled=True, fail_closed=True)
        self.assertEqual([m["miner"] for m in kept], ["clean-miner"])
        self.assertEqual(
            [(r["miner"], r["unavailable"]) for r in rejected],
            [("zombie-miner", False), ("unknown-miner", True)])
        # All rejected: caller spawns nothing.
        kept, rejected = sup.filter_band_by_flopscan_gate(
            band[:2], summaries[:1] + [
                {"miner": "clean-miner", "wouldSkipOnchain": True,
                 "wouldSkipReasons": ["low_paid_6h"]}],
            gate_enabled=True, fail_closed=True)
        self.assertEqual(kept, [])
        self.assertEqual(len(rejected), 2)
        # Defaults come from config: gate off unless opted in.
        self.assertFalse(sup.FLOPSCAN_SHADOW["gateEnabled"])
        self.assertFalse(sup.FLOPSCAN_SHADOW["gateFailClosed"])
        kept, rejected = sup.filter_band_by_flopscan_gate(
            band, summaries)
        self.assertEqual(kept, band)
        self.assertEqual(rejected, [])

    def test_flopscan_gate_worker_wiring_before_spawn(self):
        # Filter runs before pick/spawn; all-rejected spawns
        # nothing; cooldown excludes unavailable miners.
        import inspect
        src = inspect.getsource(self.sup.worker)
        self.assertLess(src.index("filter_band_by_flopscan_gate"),
                        src.index("def run_spend"))
        self.assertLess(src.index("filter_band_by_flopscan_gate"),
                        src.index("pick = band[0]"))
        self.assertIn("all candidates", src)
        self.assertIn('if not r["unavailable"]', src)
        self.assertIn('FLOPSCAN_SHADOW["gateEnabled"]', src)

    def test_flopscan_shadow_observe_is_log_only_cached_and_fail_soft(self):
        sup = self.sup
        sup._flopscan_shadow_cache.clear()
        now = 10_000_000_000
        band = [self._miner("shadow-a", 0.5),
                self._miner("shadow-b", 0.5)]
        band[0]["operator"] = "op-a"
        band[1]["operator"] = "op-b"
        peer = self._miner("shadow-peer", 0.5)
        peer["operator"] = "op-a"
        pool = band + [peer]
        before = [dict(m) for m in band]
        calls = []

        def fetcher(miner):
            calls.append(miner)
            if miner == band[1]["miner"]:
                raise RuntimeError("flopscan down")
            # Six dropped operator ends across miner + peer.
            return self._shadow_record(now, [
                ("served-a", 1.0, 0, 10 + i, 5, "REFUNDED", 0)
                for i in range(3)] + [
                ("served-a", 1.0, 12_000_000, 100, 20, "PAID", 40000)])

        logs = []
        metrics = []
        summaries = sup.flopscan_shadow_observe(
            0, band, pool, 1.18, outcomes={"miners": {}, "operators": {}},
            now_ms=now, fetcher=fetcher,
            log_fn=logs.append, metric_fn=metrics.append)
        # Band order/content untouched; unavailable miner fail-soft.
        self.assertEqual(band, before)
        self.assertEqual(len(summaries), 1)
        self.assertTrue(summaries[0]["wouldSkipMiner"])
        self.assertTrue(summaries[0]["wouldSkipOperator"])
        self.assertEqual(summaries[0]["operatorMiners"], 2)
        self.assertIn("paid6h", summaries[0])
        self.assertIn("wouldSkipReasons", summaries[0])
        self.assertTrue(any("onchain6h paid=" in line
                            and "staleLocked=" in line
                            and "lastLongPaidAgeMin=" in line
                            and "reasons=" in line for line in logs))
        self.assertTrue(any("unavailable" in line for line in logs))
        self.assertTrue(all("pick unchanged" in line for line in logs))
        self.assertEqual(len(metrics), 1)

        # Second observe inside TTL uses cache for successful miners;
        # only the failed miner is retried.
        calls.clear()
        sup.flopscan_shadow_observe(
            0, band, pool, 1.18, outcomes={"miners": {}, "operators": {}},
            now_ms=now + 60_000, fetcher=fetcher,
            log_fn=logs.append, metric_fn=metrics.append)
        self.assertEqual(calls, [band[1]["miner"]])

    def test_escrow_target_priority_reserves_top_operator(self):
        sup = self.sup
        originals = {
            name: getattr(sup, name) for name in (
                "MAX_PARALLEL", "active_slot_escrow_target",
                "journal_record", "read_open_intent",
                "select_escrow_tier")}
        try:
            sup.MAX_PARALLEL = 3
            sup.active_slot_escrow_target = (
                lambda slot: 2.0 if slot == 2 else 0.0)
            sup.journal_record = lambda slot: {"state": "settled"}
            sup.read_open_intent = lambda slot: None
            sup.select_escrow_tier = lambda *a, **k: (
                2.0, [{"operator": "Best-Op"},
                      {"operator": "other-op"}], [], 0.55)
            self.assertEqual(
                sup.escrow_target_priority_operators(0, []),
                {"best-op"})
            # Target slot itself is never blocked by its reservation.
            self.assertEqual(
                sup.escrow_target_priority_operators(2, []), set())
            # Once target slot has an intent, normal reservation ends.
            sup.read_open_intent = lambda slot: {"slot": slot}
            self.assertEqual(
                sup.escrow_target_priority_operators(0, []), set())
        finally:
            for name, value in originals.items():
                setattr(sup, name, value)

    def test_flopscan_shadow_fetch_prefers_curl(self):
        sup = self.sup
        original_run = sup.subprocess.run
        calls = []
        class Result:
            returncode = 0
            stdout = '{"work": {"recentSessions": []}}'
        try:
            sup.subprocess.run = (
                lambda cmd, **kwargs: calls.append(cmd) or Result())
            record = sup.fetch_flopscan_shadow_record(
                "miner-a", "https://example.invalid", 4)
        finally:
            sup.subprocess.run = original_run
        self.assertEqual(record, {"work": {"recentSessions": []}})
        self.assertEqual(calls[0][0], "curl")
        self.assertIn(
            "https://example.invalid/api/miners/miner-a", calls[0])
        self.assertEqual(calls[0][calls[0].index("--retry") + 1], "2")
        self.assertEqual(
            calls[0][calls[0].index("--retry-delay") + 1], "1")
        import inspect
        self.assertIn("max_workers=min(2, len(fetch_rows))",
                      inspect.getsource(sup.flopscan_shadow_observe))

    def test_close_expiry_parity_timestamp_only(self):
        sup = self.sup
        now = 1_000_000_000_000
        own = {"lastCloseExpiryAt": now - 1000}
        self.assertTrue(sup._close_expiry_risk(own, {}, now))

    def test_log_rotation_prunes_old_segments(self):
        import os, tempfile, time
        sup = self.sup
        old_seg, old_metrics, old_log = sup.SEG, sup.METRICS, sup.LOG
        with tempfile.TemporaryDirectory() as td:
            sup.SEG = td
            sup.METRICS = os.path.join(td, "metrics.jsonl")
            sup.LOG = os.path.join(td, "farm.log")
            old_file = os.path.join(td, "old.log")
            open(old_file, "w").write("x")
            old_time = time.time() - 15 * 24 * 3600
            os.utime(old_file, (old_time, old_time))
            with open(sup.METRICS, "wb") as f:
                f.write(b"x" * (10 * 1024 * 1024 + 1))
            try:
                sup.rotate_supervisor_logs()
                self.assertFalse(os.path.exists(old_file))
                self.assertTrue(os.path.exists(sup.METRICS + ".1"))
            finally:
                sup.SEG, sup.METRICS, sup.LOG = old_seg, old_metrics, old_log

    def test_intent_narrows_once_journal_confirmed(self):
        # Audit H3: five candidate operators stayed reserved for
        # the whole channel after one channel was proven open.
        import json as _json
        rows = []
        for i in range(5):
            row = self._miner(f"band{i}", 1.0)
            row["operator"] = f"op{i}"
            rows.append(row)
        self.sup.write_open_intent(0, rows, escrow=3.0)
        # Pre-journal: every candidate may still open, all reserved.
        miners, ops, _ = self.sup.reserved_miners_operators(
            1, rows=rows, external=[])
        self.assertEqual(ops, {f"op{i}" for i in range(5)})
        # Confirmed journal: only the proven operator stays taken,
        # including for an orphan spend seen after a restart.
        with open(self.sup.journal_path(0), "w") as f:
            _json.dump({"state": "confirmed",
                        "channelId": "0x" + "aa" * 32,
                        "miner": rows[0]["miner"],
                        "operator": "op0",
                        "endpoint": rows[0]["endpoint"]}, f)
        miners, ops, blockers = self.sup.reserved_miners_operators(
            1, rows=rows,
            external=[{"pid": 4246, "ppid": 1, "slot": 0,
                       "journal": self.sup.journal_path(0),
                       "miners": [r["miner"] for r in rows]}])
        self.assertEqual(ops, {"op0"})
        self.assertEqual(miners, {rows[0]["miner"].lower()})
        self.assertEqual(blockers, [])
        # Persisted intent was narrowed to the proven candidate.
        intent = self.sup.read_open_intent(0)
        self.assertEqual(len(intent["candidates"]), 1)
        self.assertEqual(intent["candidates"][0]["operator"], "op0")

    def test_reconcile_finalized_claim_orphan_dedup_and_address(self):
        # Audit H1: finalized claim-state was never reconciled, so
        # an orphan claim paying during a restart was claimed again.
        import json as _json, time as _time
        sup = self.sup
        sup.settled_spend_total = lambda: 20.0
        now = _time.time()
        claim = {"address": sup.ADDR, "nonce": "7", "finalized": True,
                 "amount": 22, "settledSpend": 20.0,
                 "updatedAt": _time.strftime(
                     "%Y-%m-%dT%H:%M:%SZ", _time.gmtime(now))}
        with open(os.path.join(self.tmp, "claim-state.json"), "w") as f:
            _json.dump(claim, f)
        st = {"settledTotalAtLastClaim": 10.0, "claimHistory": [],
              "claimsOk": 0}
        out = sup.reconcile_finalized_claim(dict(st))
        self.assertEqual(out["settledTotalAtLastClaim"], 20.0)
        self.assertEqual(out["claimHistory"][0]["amount"], 22)
        self.assertEqual(out["claimHistory"][0]["nonce"], "7")
        self.assertEqual(out["lastClaimNonce"], "7")
        # Same nonce again: no double record.
        out2 = sup.reconcile_finalized_claim(dict(out))
        self.assertEqual(out2["claimsOk"], out["claimsOk"])
        self.assertEqual(len(out2["claimHistory"]), 1)
        # Another address: never recorded.
        claim["address"] = "5" + "B" * 47
        claim["nonce"] = "8"
        with open(os.path.join(self.tmp, "claim-state.json"), "w") as f:
            _json.dump(claim, f)
        out3 = sup.reconcile_finalized_claim(dict(st))
        self.assertEqual(out3["settledTotalAtLastClaim"], 10.0)
        self.assertEqual(out3["claimHistory"], [])

    def test_claim_baseline_max_and_rejected_pause(self):
        # Audit H2/M4: stale startup baseline, REJECTED spam retry.
        baseline = self.sup.claim_baseline_after_success
        self.assertEqual(baseline(10.0, 20.0, 5.0), 20.0)
        self.assertEqual(baseline(20.0, 10.0, 5.0), 20.0)
        self.assertEqual(baseline(None, None, 5.0), 5.0)
        self.assertIsNone(baseline(None, None, None))
        pause = self.sup.claim_rejected_pause_seconds
        self.assertEqual(pause("REJECTED (HTTP 403): cooldown"), 24 * 3600)
        self.assertEqual(pause("REJECTED (HTTP 400): bad request"), 3600)
        self.assertEqual(pause("503 faucet_busy"), 0)

    def test_max_duration_caps_job_plan_and_gate(self):
        # Audit H11: supervisor planned with 3600 while spend was
        # configured for a shorter maximum duration.
        row = self._miner("dur", 0.5, cap=650000, max_dur=3600)
        self.sup.MAX_DURATION = 3600
        long_job = self.sup._job_efficiency(row, 1.18)
        self.sup.MAX_DURATION = 2400
        short_job = self.sup._job_efficiency(row, 1.18)
        self.assertLess(short_job["turns"], long_job["turns"])
        self.assertLess(short_job["voucher"], long_job["voucher"])

    def test_pre_open_exit_never_trips_breaker(self):
        # Audit H12: preflight/fee/balance exits counted as channel
        # failures and two of them paused all opens for an hour.
        for text in ("STOP [preflight]: reader down",
                     "Fee multiplier 200.00x exceeds ceiling 105x",
                     "Balance 1.0000 FLOP is insufficient for "
                     "3 FLOP escrow + fee buffer."):
            parsed = self.sup.parse_spend(text)
            self.assertTrue(self.sup.pre_open_exit_decision(
                parsed, (None, None), (None, None)), text)
            # A changed journal means value may have moved: the
            # pre-open shortcut must not apply.
            self.assertFalse(self.sup.pre_open_exit_decision(
                parsed, (None, None), ("confirmed", "0xabc")), text)
        parsed = self.sup.parse_spend("Cooperative close failed")
        self.assertFalse(self.sup.pre_open_exit_decision(
            parsed, (None, None), (None, None)))


    def test_auto_recover_env_and_safety(self):
        sup = self.sup
        self.assertEqual(sup.parse_auto_recover_env({}),
                         {"enabled": False, "intervalSeconds": 300})
        self.assertEqual(sup.parse_auto_recover_env({
            "FLOP_AUTO_RECOVER": "1",
            "FLOP_AUTO_RECOVER_INTERVAL_SECONDS": "60"}),
            {"enabled": True, "intervalSeconds": 60})
        for env in ({"FLOP_AUTO_RECOVER": "yes"},
                    {"FLOP_AUTO_RECOVER_INTERVAL_SECONDS": "59"},
                    {"FLOP_AUTO_RECOVER_INTERVAL_SECONDS": "3601"},
                    {"FLOP_AUTO_RECOVER_INTERVAL_SECONDS": "soon"}):
            with self.assertRaises(SystemExit):
                sup.parse_auto_recover_env(env)
        self.assertEqual(sup.auto_recover_command(),
                         ["node", "recover.mjs"])
        self.assertNotIn("--force", sup.auto_recover_command())
        self.assertEqual(
            sup.auto_recover_command(["0x" + "cd" * 32]),
            ["node", "recover.mjs",
             "--exclude-channel", "0x" + "cd" * 32])
        # Open-intent guard truth table.
        intent = {"miner": "5Example"}
        self.assertFalse(sup.open_intent_blocks_auto_recover(
            0, intent=None, journal=None))
        self.assertTrue(sup.open_intent_blocks_auto_recover(
            0, intent=intent, journal=None))
        self.assertTrue(sup.open_intent_blocks_auto_recover(
            0, intent=intent, journal={"state": "prepared"}))
        self.assertTrue(sup.open_intent_blocks_auto_recover(
            0, intent=intent, journal={"state": "confirmed"}))
        self.assertFalse(sup.open_intent_blocks_auto_recover(
            0, intent=intent,
            journal={"state": "confirmed",
                     "channelId": "0x" + "ab" * 32}))

        old = sup.AUTO_RECOVER
        try:
            sup.AUTO_RECOVER = {"enabled": True, "intervalSeconds": 300}
            calls = []
            # Open pending: skip without invoking recovery.
            self.assertEqual(sup.auto_recover_once(
                runner=lambda cmd: calls.append(cmd),
                pending_check=lambda: 1), "open-pending")
            self.assertEqual(calls, [])
            # Busy open lock: skip without invoking recovery.
            self.assertTrue(sup.open_lock.acquire(blocking=False))
            try:
                self.assertEqual(sup.auto_recover_once(
                    runner=lambda cmd: calls.append(cmd),
                    pending_check=lambda: None), "open-lock-busy")
            finally:
                sup.open_lock.release()
            self.assertEqual(calls, [])
            # Audit 926e792 MEDIUM: an unproven open intent on any
            # slot skips the tick even with no open pending.
            old_intent = sup.read_open_intent
            old_journal = sup.journal_record
            try:
                sup.read_open_intent = (
                    lambda s: {"miner": "5Example"} if s == 3 else None)
                sup.journal_record = lambda s: None
                self.assertEqual(sup.auto_recover_once(
                    runner=lambda cmd: calls.append(cmd),
                    pending_check=lambda: None), "open-intent")
                # Regression: a confirmed journal (live channel in
                # turns/allowance/close) with its intent still on
                # disk must not block the sweep. That guard starved
                # auto-recover for whole channel lifetimes and left
                # eligible expired channels unrefunded while other
                # slots were already open.
                sup.read_open_intent = (
                    lambda s: {"miner": "5Example"} if s in (0, 1)
                    else None)
                sup.journal_record = lambda s: {
                    "state": "confirmed",
                    "channelId": "0x" + "ab" * 32,
                } if s in (0, 1) else None
                self.assertEqual(sup.auto_recover_once(
                    runner=lambda cmd: calls.append(cmd) or (0, "ok"),
                    pending_check=lambda: None), "ran")
                # Active slot channels are excluded by exact id;
                # still never --force.
                self.assertEqual(calls, [[
                    "node", "recover.mjs",
                    "--exclude-channel", "0x" + "ab" * 32]])
                calls.clear()
            finally:
                sup.read_open_intent = old_intent
                sup.journal_record = old_journal
            # Safe tick: exact command, still no --force. The real
            # runner feeds the passphrase through stdin and strips
            # passphrase environment variables.
            self.assertEqual(sup.auto_recover_once(
                runner=lambda cmd: calls.append(cmd) or (0, "ok"),
                pending_check=lambda: None), "ran")
            self.assertEqual(calls, [["node", "recover.mjs"]])
            # Summary-only sweep log: exit code plus one line, never
            # the full result tuple transcript.
            logged = []
            old_log = sup.log
            try:
                sup.log = logged.append
                self.assertEqual(sup.auto_recover_once(
                    runner=lambda cmd: (0, "line one\n"
                                        "recovered 1 channel"),
                    pending_check=lambda: None), "ran")
            finally:
                sup.log = old_log
            done = [m for m in logged if "sweep done" in m]
            self.assertEqual(len(done), 1)
            self.assertIn("exit=0", done[0])
            self.assertIn("summary=recovered 1 channel", done[0])
            self.assertNotIn("line one", done[0])
            src = open(os.path.join(os.path.dirname(__file__), "..",
                                    "supervisor.py")).read()
            self.assertIn('"FLOP_PASSPHRASE_STDIN": "1"', src)
            self.assertIn('env.pop("FLOP_KPASS", None)', src)
            self.assertIn('env.pop("TECHNOCORE_PASS", None)', src)
        finally:
            sup.AUTO_RECOVER = old




    def test_serving_max_queue_env(self):
        parse = self.sup.parse_serving_max_queue_env
        self.assertEqual(parse({}), 12)
        self.assertEqual(parse({"FLOP_SERVING_MAX_QUEUE": ""}), 12)
        self.assertEqual(parse({"FLOP_SERVING_MAX_QUEUE": "1"}), 1)
        self.assertEqual(parse({"FLOP_SERVING_MAX_QUEUE": "32"}), 32)
        self.assertEqual(parse({"FLOP_SERVING_MAX_QUEUE": "128"}), 128)
        for bad in ("0", "129", "-1", "1.5", "abc", "032"):
            with self.assertRaises(SystemExit, msg=bad):
                parse({"FLOP_SERVING_MAX_QUEUE": bad})
        # Live module value is the parsed env (default in tests).
        self.assertEqual(self.sup.SERVING_MAX_QUEUE, parse(os.environ))
        self.assertEqual(self.sup.SERVING_MIN_FREE_SLOTS, 3)
        self.assertEqual(self.sup.SERVING_MAX_UTILISATION, 0.75)

    def test_spend_timeout_covers_max_duration_plus_close(self):
        timeout = self.sup.spend_timeout_seconds
        self.assertEqual(timeout(3600), int(3600 * 2.5) + 3600)
        self.assertEqual(timeout(14400), int(14400 * 2.5) + 3600)
        self.assertEqual(timeout(600), 5400)
        self.assertEqual(timeout(0), int(3600 * 2.5) + 3600)
        self.assertGreaterEqual(timeout(None), 5400)
        src = open(os.path.join(os.path.dirname(__file__), "..",
                                "supervisor.py")).read()
        self.assertNotIn("timeout=5400", src)
        self.assertNotIn("timeout=3600)", src)
        # Resume and new opens both budget for the channel's own window.
        self.assertIn("cmd, timeout=resume_timeout)", src)
        self.assertIn("timeout=spend_timeout_seconds(\n", src)


class AuditHardeningTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="sup-audit-")
        self.sup = load_supervisor(self.tmp)
        os.makedirs(self.sup.FLOP_DIR, exist_ok=True)
        os.makedirs(self.sup.SUP_DIR, exist_ok=True)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_rotate_supervisor_logs_rotates_slog(self):
        with open(self.sup.SLOG, "wb") as f:
            f.write(b"x" * (11 * 1024 * 1024))
        self.sup.rotate_supervisor_logs()
        self.assertFalse(os.path.exists(self.sup.SLOG))
        self.assertTrue(os.path.isfile(f"{self.sup.SLOG}.1"))

    def test_parse_spend_blocks_untrusted_miner_substring_injection(self):
        evil1 = 'Failed on this miner: HTTP 500: {"error":"cannot cover total_Gn"}'
        evil2 = 'Failed on this miner: HTTP 409: open channels exceeds maxParallel'
        self.assertFalse(self.sup.parse_spend(evil1)["allowanceImpossible"])
        self.assertFalse(self.sup.parse_spend(evil2)["pendingStop"])
        real1 = "ERROR: Miner calibration allowance (cap=100 * maxDur=1800) cannot cover total_Gn=500000"
        real2 = "STOP: 3 active (<2h) open channels exceeds maxParallel 2. Recover them first with recover.mjs."
        self.assertTrue(self.sup.parse_spend(real1)["allowanceImpossible"])
        self.assertTrue(self.sup.parse_spend(real2)["pendingStop"])

    def test_spend_cmd_resume_only_and_auto_recover_local_channels(self):
        cmd = self.sup.spend_cmd(0, resume_only=True)
        self.assertIn("--resume-only", cmd)
        cid_active = "0x" + "aa" * 32
        cid_expired = "0x" + "bb" * 32
        cid_metric = "0x" + "cc" * 32
        with open(self.sup.journal_path(0), "w") as f:
            json.dump({"state": "confirmed", "channelId": cid_active}, f)
        with open(self.sup.journal_path(1), "w") as f:
            json.dump({"state": "expired-open", "channelId": cid_expired}, f)
        with open(self.sup.METRICS, "w") as f:
            f.write(json.dumps({"kind": "channel-open", "channelId": cid_metric}) + "\n")
            f.write(json.dumps({"kind": "channel-open", "channelId": cid_active}) + "\n")
        active = self.sup.active_slot_channel_ids()
        self.assertEqual(active, [cid_active])
        local_ids = self.sup.local_recover_channel_ids(active)
        self.assertIn(cid_expired, local_ids)
        self.assertIn(cid_metric, local_ids)
        self.assertNotIn(cid_active, local_ids)
        rcmd = self.sup.auto_recover_command(active, include_channel_ids=local_ids)
        self.assertIn("--exclude-channel", rcmd)
        self.assertIn("--channel", rcmd)
        self.assertIn(cid_expired, rcmd)
        self.assertIn(cid_metric, rcmd)

    def test_reserved_miners_operators_falls_back_to_directory_when_operator_null(self):
        with open(self.sup.journal_path(0), "w") as f:
            json.dump({"state": "confirmed", "channelId": "0x" + "11" * 32,
                       "miner": "5MinerA", "operator": None}, f)
        rows = [{"miner": "5MinerA", "operator": "euinfer"}]
        miners, ops, blockers = self.sup.reserved_miners_operators(1, rows=rows, external=[])
        self.assertIn("5minera", miners)
        self.assertIn("euinfer", ops)
        self.assertEqual(blockers, [])

    def test_other_slot_open_pending_detects_legacy_journal(self):
        with open(f"{self.sup.FLOP_DIR}/open-journal.json", "w") as f:
            json.dump({"state": "prepared", "txHash": "0x" + "ab" * 32}, f)
        self.assertEqual(self.sup.other_slot_open_pending(1), 0)
        self.assertIsNone(self.sup.other_slot_open_pending(0))

    def test_fresh_spend_failure_uses_actual_journal_state_class(self):
        self.assertEqual(self.sup.failure_class("spend terminal retired-cap0"), "retired-cap0")
        self.assertEqual(self.sup.failure_class("spend terminal expired-open"), "expired-open")


    def test_parse_open_tip_max_env_and_forwarding(self):
        self.assertEqual(self.sup.parse_open_tip_max_env({}), "")
        self.assertEqual(self.sup.parse_open_tip_max_env({"FLOP_OPEN_TIP_MAX_FLOP": "  "}), "")
        self.assertEqual(self.sup.parse_open_tip_max_env({"FLOP_OPEN_TIP_MAX_FLOP": "0"}), "0")
        self.assertEqual(self.sup.parse_open_tip_max_env({"FLOP_OPEN_TIP_MAX_FLOP": "1.20"}), "1.2")
        self.assertEqual(self.sup.parse_open_tip_max_env({"FLOP_RECOVER_TIP_MAX_FLOP": "5"}, "FLOP_RECOVER_TIP_MAX_FLOP"), "5")
        for bad in ("-0.1", "12.01", "nan", "inf", "abc"):
            with self.assertRaises(SystemExit):
                self.sup.parse_open_tip_max_env({"FLOP_OPEN_TIP_MAX_FLOP": bad})

        orig = self.sup.OPEN_TIP_MAX_FLOP
        try:
            self.sup.OPEN_TIP_MAX_FLOP = ""
            self.assertNotIn("--open-tip-max-flop", self.sup.spend_args())
            self.sup.OPEN_TIP_MAX_FLOP = "0"
            self.assertNotIn("--open-tip-max-flop", self.sup.spend_args())
            self.sup.OPEN_TIP_MAX_FLOP = "1.2"
            args = self.sup.spend_args()
            idx = args.index("--open-tip-max-flop")
            self.assertEqual(args[idx + 1], "1.2")
        finally:
            self.sup.OPEN_TIP_MAX_FLOP = orig

    def test_channel_cost_prices_adaptive_tip_ceiling(self):
        orig = self.sup.OPEN_TIP_MAX_FLOP
        fee = self.sup.SIGNED_OFFER_FEE_EST
        try:
            for ceiling, tip in (("", 0.065), ("0", 0.065),
                                 ("0.01", 0.065), ("2.5", 2.5)):
                self.sup.OPEN_TIP_MAX_FLOP = ceiling
                self.assertAlmostEqual(
                    self.sup.channel_cost(10), 10 + fee + tip)
        finally:
            self.sup.OPEN_TIP_MAX_FLOP = orig

    def test_validate_strategy_config_checks_tip_max_envs(self):
        env = dict(os.environ)
        env.update({
            "FLOP_OPEN_TIP_MAX_FLOP": "1.20",
            "FLOP_RECOVER_TIP_MAX_FLOP": "1.00",
        })
        self.sup.validate_strategy_config(env)
        bad_open = dict(env, FLOP_OPEN_TIP_MAX_FLOP="12.5")
        with self.assertRaises(SystemExit):
            self.sup.validate_strategy_config(bad_open)
        bad_rec = dict(env, FLOP_RECOVER_TIP_MAX_FLOP="-0.5")
        with self.assertRaises(SystemExit):
            self.sup.validate_strategy_config(bad_rec)


if __name__ == "__main__":
    unittest.main()
