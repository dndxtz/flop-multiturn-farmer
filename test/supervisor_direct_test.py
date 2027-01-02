"""Direct-open slots (FLOP_DIRECT_SLOTS) in supervisor.py."""
import json
import os
import sys
import tempfile
import threading
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from supervisor_test import load_supervisor  # noqa: E402

A, B, C = ("5" + ch * 47 for ch in "BCD")


class DirectSlotTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.sup = load_supervisor(self.tmp.name)
        self.sup.FLOP_DIR = self.tmp.name

    def parse(self, **env):
        base = {"FLOP_DIRECT_SLOTS": "0", "FLOP_DIRECT_MINERS": f"{A},{B}"}
        return self.sup.parse_direct_env({**base, **env}, 2, (10.0, 0.0))

    def enable(self):
        self.sup.SLOT_ESCROW_TARGETS = (10.0, 6.0)
        self.sup.DIRECT = self.parse()

    def test_off_by_default_and_force_command_unchanged(self):
        self.assertIsNone(self.sup.DIRECT)
        self.assertIsNone(self.sup.parse_direct_env({}, 2, (10.0, 0.0)))
        self.assertFalse(self.sup.direct_slot(0))
        cmd = self.sup.spend_cmd(0, A, 6.0, escrow_target=6.0)
        self.assertNotIn("direct", cmd)
        self.assertIn("--strict-miner", cmd)

    def test_config_is_validated(self):
        cfg = self.parse()
        self.assertEqual((cfg["maxDuration"], cfg["minDuration"]), (12000, 10000))
        for bad in ({"FLOP_DIRECT_SLOTS": "1"}, {"FLOP_DIRECT_SLOTS": "2"},
                    {"FLOP_DIRECT_SLOTS": "-1"}, {"FLOP_DIRECT_SLOTS": "x"},
                    {"FLOP_DIRECT_MINERS": ""}, {"FLOP_DIRECT_MINERS": "0xabc"},
                    {"FLOP_DIRECT_MAX_DURATION": "14401"},
                    {"FLOP_DIRECT_MIN_DURATION": "13000"},
                    {"FLOP_DIRECT_MIN_VOUCHER_EST": "nan"}):
            with self.assertRaises(SystemExit, msg=str(bad)):
                self.parse(**bad)
        with self.assertRaises(SystemExit):
            self.sup.parse_open_mode_env({"FLOP_OPEN_MODE": "direct"})

    def test_direct_command_overrides_the_short_window(self):
        self.enable()
        cmd = self.sup.spend_cmd(0, A, 10.0, candidates=[A], escrow_target=10.0,
                                 direct=True)
        last = {flag: cmd[len(cmd) - 1 - cmd[::-1].index(flag) + 1] for flag in
                ("--open-mode", "--max-duration", "--min-duration", "--turns",
                 "--escrow", "--miner")}
        self.assertEqual(last, {"--open-mode": "direct", "--max-duration": "12000",
                                "--min-duration": "10000", "--turns": "240",
                                "--escrow": "10.0", "--miner": A})
        self.assertNotIn("--strict-miner", cmd)
        # The process budget outlives a 12,000-block channel.
        self.assertGreater(self.sup.spend_timeout_seconds(12000), 9 * 3600)

    def test_stop_loss_holds_a_direct_slot_then_allows_one_try(self):
        self.enable()
        self.assertTrue(self.sup.direct_slot(0))
        self.assertFalse(self.sup.direct_slot(1))
        for channel in ("0x1", "0x2"):
            self.sup.record_slot_escrow_outcome(0, 10, False, channel_id=channel)
        self.assertFalse(self.sup.direct_slot(0))
        self.assertTrue(self.sup.direct_slot_held(0))
        self.assertFalse(self.sup.direct_slot_held(1))
        hold = self.sup.DIRECT_STOP_LOSS_HOLD_SECONDS
        state = self.sup.load_state()
        state["slotEscrowTargetStopLoss"]["0"]["lastOutcomeAt"] -= hold + 1
        self.sup.save_state(state)
        self.assertTrue(self.sup.direct_slot(0))
        self.assertFalse(self.sup.direct_slot_held(0))
        # That try failing holds it again; a settle clears it.
        self.sup.record_slot_escrow_outcome(0, 10, False, channel_id="0x3")
        self.assertTrue(self.sup.direct_slot_held(0))
        self.sup.record_slot_escrow_outcome(0, 10, True, channel_id="0x4")
        self.assertTrue(self.sup.direct_slot(0))

    def test_stop_loss_still_returns_other_slots_to_normal_opens(self):
        self.enable()
        for channel in ("0x1", "0x2"):
            self.sup.record_slot_escrow_outcome(1, 6, False, channel_id=channel)
        self.assertEqual(self.sup.active_slot_escrow_target(1), 0.0)
        self.assertFalse(self.sup.direct_slot_held(1))

    def test_lost_race_gets_the_short_cooldown(self):
        self.assertEqual(self.sup.dispatch_cooldown_seconds({"openVia": "direct"}), 0)
        self.assertEqual(self.sup.dispatch_cooldown_seconds({"openVia": "force"}), 1800)
        self.assertEqual(self.sup.dispatch_cooldown_seconds(None), 1800)

    def test_free_memory_counts_swap_in_use(self):
        path = os.path.join(self.tmp.name, "meminfo")
        with open(path, "w") as f:
            f.write("MemTotal: 2048000 kB\nMemAvailable: 1024000 kB\n"
                    "SwapTotal: 2048000 kB\nSwapFree: 1229000 kB\n")
        self.assertEqual(self.sup.free_memory_mb(path), 200)
        self.assertIsNone(self.sup.free_memory_mb(path + ".missing"))
        parse = self.sup.parse_min_free_memory_mb
        self.assertEqual((parse({}), parse({"FLOP_MIN_FREE_MEMORY_MB": "0"})), (500, 0))
        for bad in ("-1", "x", "1.5"):
            with self.assertRaises(SystemExit):
                parse({"FLOP_MIN_FREE_MEMORY_MB": bad})
        for free, limit, want in ((200, 500, 200), (600, 500, None),
                                  (None, 500, None), (200, 0, None)):
            self.sup.free_memory_mb = lambda free=free: free
            self.sup.MIN_FREE_MEMORY_MB = limit
            self.assertEqual(self.sup.memory_too_low(), want)

    def test_only_dead_open_intents_are_cleared(self):
        def setup(pid=999999, age=1000, journal='{"state": "dead"}'):
            path = self.sup.write_open_intent(0, [A])
            with open(path) as f:
                intent = json.load(f)
            intent.update(supervisorPid=pid, createdAt=time.time() - age)
            with open(path, "w") as f:
                json.dump(intent, f)
            if os.path.exists(self.sup.journal_path(0)):
                os.unlink(self.sup.journal_path(0))
            if journal is not None:
                with open(self.sup.journal_path(0), "w") as f:
                    f.write(journal)
        clear = self.sup.clear_stale_open_intents
        for keep, external in (
                ({"pid": os.getpid()}, []), ({"age": 60}, []),
                ({"journal": '{"state": "prepared"}'}, []),
                ({"journal": "{broken"}, []),
                ({}, [{"slot": 0, "journal": None}]),
                ({}, [{"slot": None, "journal": None}])):
            setup(**keep)
            self.assertEqual(clear(external=external), [], str((keep, external)))
            self.assertIsNotNone(self.sup.read_open_intent(0))
        for journal in ('{"state": "dead"}', None):
            setup(journal=journal)
            self.assertEqual(
                clear(external=[{"slot": None, "journal": "/x/journal-direct.json"}]), [0])
            self.assertIsNone(self.sup.read_open_intent(0))

    def test_candidates_keep_order_and_skip_unusable(self):
        self.enable()
        row = {"ready": True, "minEscrowFlop": "6"}
        rows = [{**row, "miner": m} for m in (C, B, A)]
        got = self.sup.direct_candidates(rows, 10.0, set())
        self.assertEqual([m["miner"] for m in got], [A, B])
        got = self.sup.direct_candidates(rows, 10.0, {A.lower()})
        self.assertEqual([m["miner"] for m in got], [B])
        for bad in ({"ready": False}, {"minEscrowFlop": "100"},
                    {"minEscrowFlop": None}, {"gasPaused": True}):
            rows[2] = {**row, "miner": A, **bad}
            got = self.sup.direct_candidates(rows, 10.0, set())
            self.assertEqual([m["miner"] for m in got], [B], str(bad))

    def test_slot_miner_list_replaces_the_shared_one(self):
        self.sup.DIRECT = self.parse(FLOP_DIRECT_MINERS_W0=C)
        row = {"ready": True, "minEscrowFlop": "6"}
        rows = [{**row, "miner": m} for m in (A, B, C)]

        def pick(slot):
            return [m["miner"] for m in
                    self.sup.direct_candidates(rows, 10.0, set(), slot)]
        self.assertEqual(pick(0), [C])
        self.assertEqual(pick(1), [A, B])
        for bad in ({"FLOP_DIRECT_MINERS_W1": C}, {"FLOP_DIRECT_MINERS_Wx": C},
                    {"FLOP_DIRECT_MINERS_W0": "0xabc"},
                    {"FLOP_DIRECT_MINERS_W0": ""}):
            with self.assertRaises(SystemExit, msg=str(bad)):
                self.parse(**bad)

    def test_open_lock_reports_waiters(self):
        lock = self.sup.open_lock
        with lock:
            self.assertFalse(lock.waiting())
            self.assertFalse(lock.acquire(blocking=False))
            t = threading.Thread(target=lambda: (lock.acquire(), lock.release()))
            t.start()
            for _ in range(200):
                if lock.waiting():
                    break
                time.sleep(0.01)
            self.assertTrue(lock.waiting())
        t.join(5)
        self.assertFalse(lock.waiting())
        self.assertFalse(lock.locked())

    def test_opened_manual_spend_reserves_only_its_miner(self):
        path = os.path.join(self.tmp.name, "journal-direct.json")
        with open(path, "w") as f:
            json.dump({"state": "confirmed", "channelId": "0x1", "miner": A}, f)
        rows = [{"miner": A, "operator": "op"}, {"miner": B, "operator": "op"}]
        external = [{"pid": 1, "slot": None, "journal": path, "miners": [A, B]}]
        miners, _, blockers = self.sup.reserved_miners_operators(
            0, rows=rows, external=external)
        self.assertEqual(miners, {A.lower()})
        self.assertEqual(blockers, [])
        external[0]["journal"] = path + ".missing"
        miners, _, _ = self.sup.reserved_miners_operators(
            0, rows=rows, external=external)
        self.assertEqual(miners, {A.lower(), B.lower()})


if __name__ == "__main__":
    unittest.main()
