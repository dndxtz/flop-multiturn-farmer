#!/usr/bin/env python3
"""Regression tests for audit M4 (supervisor.py remainder).

Run: python3 test/supervisor_audit_m4_test.py
"""
import inspect
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from supervisor_test import load_supervisor  # noqa: E402


class SupervisorAuditM4Test(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.sup = load_supervisor(self.tmp)
        with open(os.path.join(self.tmp, "miner-outcomes.json"), "w") as f:
            json.dump({"miners": {},
                       "operators": {"test-op": {"coopSettles": 2}}}, f)

    def test_strategy_config_rejects_non_finite_reserve(self):
        # FLOP_RESERVE=nan used to pass validation because every NaN
        # comparison is false, silently disabling the reserve gate.
        for bad in ("nan", "inf", "-inf"):
            env = dict(os.environ)
            env["FLOP_RESERVE"] = bad
            with self.assertRaises(SystemExit) as raised:
                self.sup.validate_strategy_config(env)
            self.assertIn("FLOP_RESERVE", str(raised.exception))
        env = dict(os.environ)
        env["FLOP_RESERVE"] = "5.0"
        self.sup.validate_strategy_config(env)  # valid config passes

    def test_slot_scans_cover_max_parallel_above_eight(self):
        # Slot 9 used to escape both range(8) scans, so its pending
        # open neither staggered other opens nor reserved its miner.
        self.sup.MAX_PARALLEL = 12
        miner9 = "5" + "Z" * 47
        with open(self.sup.journal_path(9), "w") as f:
            json.dump({"state": "prepared", "miner": miner9,
                       "operator": "op9", "channelId": None}, f)
        self.assertEqual(self.sup.other_slot_open_pending(0), 9)
        miners, operators, _ = self.sup.reserved_miners_operators(
            0, rows=[], external=[])
        self.assertIn(miner9.lower(), miners)
        self.assertIn("op9", operators)

    def test_slot_scans_still_cover_orphan_slots_below_eight(self):
        # A narrower current config must still see an orphan journal
        # from a wider earlier configuration.
        self.sup.MAX_PARALLEL = 2
        with open(self.sup.journal_path(7), "w") as f:
            json.dump({"state": "submitted", "miner": "5" + "Y" * 47,
                       "operator": "op7", "channelId": None}, f)
        self.assertEqual(self.sup.other_slot_open_pending(0), 7)

    def test_short_high_escrow_gate_respects_floor_above_030(self):
        # 21 turns / 0.4809 voucher at planned escrow 1.18 in a
        # 2400-second window: the short-window early return used to
        # admit it at any floor because it only checked 0.30.
        miner = {
            "name": "mPale", "miner": "5" + "mPale".ljust(47, "A"),
            "endpoint": "https://mPale.example", "ready": True,
            "gasPaused": False, "capacity_free_slots": 5, "waiting": 0,
            "in_progress": 2, "calibrationActive": True,
            "model": "qwen/qwen3-14b", "maxTurns": 40,
            "operator": "pale-op", "cap_gflops": 646950,
            "minEscrowFlop": "1.18", "maxDurationSeconds": 2400,
        }
        outcomes = {
            "miners": {miner["miner"]: {"allowanceRatios": [{"ratio": 16}]}},
            "operators": {"pale-op": {"coopSettles": 1}},
        }
        job = self.sup._job_efficiency(miner, 1.18, outcomes)
        self.assertEqual(job["turns"], 21)
        self.assertAlmostEqual(job["voucher"], 0.48091848, places=7)
        self.assertEqual(job["plannedEscrow"], 1.18)
        self.assertTrue(self.sup.miner_passes_gate(
            miner, 1.18, outcomes=outcomes, min_voucher_est=0.48))
        self.assertFalse(self.sup.miner_passes_gate(
            miner, 1.18, outcomes=outcomes, min_voucher_est=0.50))
        self.assertFalse(self.sup.miner_passes_gate(
            miner, 1.18, outcomes=outcomes,
            min_voucher_est=float("nan")))

    def test_balance_unknown_wait_does_not_hold_open_lock(self):
        # The 120-second retry wait after a failed balance read used
        # to run inside open_lock, starving every other worker even
        # though no open was in flight and no intent was written.
        src = inspect.getsource(self.sup.worker)
        lock_block = src[src.index("with open_lock:"):
                         src.index("if balance_unknown:")]
        self.assertIn("balance_unknown = True", lock_block)
        self.assertNotIn("time.sleep(120)", lock_block)
        after_lock = src[src.index("if balance_unknown:"):]
        self.assertIn("time.sleep(120); continue", after_lock)
        self.assertLess(after_lock.index("time.sleep(120)"),
                        after_lock.index("if need_claim:"))

    def test_slot_scans_cover_orphan_high_slots_when_max_parallel_lowered(self):
        # Running with a high MAX_PARALLEL (e.g. 16) and later dropping
        # back to 2 must still see orphan high-slot journals and open
        # intents for stagger, reservations, and local recover.
        self.sup.MAX_PARALLEL = 2
        miner15 = "5" + "H" * 47
        cid16 = "0x" + "ab" * 32
        with open(self.sup.journal_path(15), "w") as f:
            json.dump({"state": "prepared", "miner": miner15,
                       "operator": "op15", "channelId": None}, f)
        with open(self.sup.journal_path(16), "w") as f:
            json.dump({"state": "confirmed", "miner": "5" + "I" * 47,
                       "operator": "op16", "channelId": cid16}, f)
        self.sup.write_open_intent(14, [{"miner": "5" + "J" * 47,
                                         "operator": "op14"}], escrow=6.0)
        slots = list(self.sup.known_journal_slots())
        self.assertIn(14, slots)
        self.assertIn(15, slots)
        self.assertIn(16, slots)
        self.assertEqual(self.sup.other_slot_open_pending(0), 15)
        miners, operators, _ = self.sup.reserved_miners_operators(
            0, rows=[], external=[])
        self.assertIn(miner15.lower(), miners)
        self.assertIn("op15", operators)
        self.assertIn("op14", operators)
        self.assertIn(cid16, self.sup.local_recover_channel_ids())
        self.assertTrue(self.sup.open_intent_blocks_auto_recover(14))


if __name__ == "__main__":
    unittest.main()
