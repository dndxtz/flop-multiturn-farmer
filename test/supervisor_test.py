#!/usr/bin/env python3
"""Unit tests for supervisor.py state/balance/platform guards.

Run: python3 test/supervisor_test.py
"""
import importlib.util
import os
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def load_supervisor(tmp):
    os.environ.update({
        "FLOP_ADDRESS": "5" + "A" * 47,
        "FLOP_SUPERVISOR_DIR": tmp,
        "FLOP_HOME": tmp,
        "FLOP_SUPERVISOR_STATE": os.path.join(tmp, "state.json"),
        "FLOP_SUPERVISOR_LOG": os.path.join(tmp, "supervisor.log"),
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

    def test_claim_gate_unchanged(self):
        d = self.sup.claim_gate_decision
        self.assertEqual(d("settle", 100, 0.69), "run")
        self.assertEqual(d("reserve", 6.86, 0.69), "skip_sufficient")
        self.assertEqual(d("reserve", 6.85, 0.69), "run")
        self.assertEqual(d("reserve", None, 0.69), "skip_unknown")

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
        self.assertEqual(self.sup.parse_turns_env({}), (8, 8))
        self.assertEqual(
            self.sup.parse_turns_env({"FLOP_TURNS": "16"}), (16, 8))
        self.assertEqual(
            self.sup.parse_turns_env(
                {"FLOP_TURNS": "16", "FLOP_MIN_TURNS": "8"}), (16, 8))
        self.assertEqual(
            self.sup.parse_turns_env({"FLOP_TURNS": "40"}), (40, 8))

    def test_turns_env_rejects_invalid(self):
        for env in ({"FLOP_TURNS": "0"}, {"FLOP_TURNS": "41"},
                    {"FLOP_TURNS": "abc"}, {"FLOP_TURNS": "8.5"},
                    {"FLOP_TURNS": "8", "FLOP_MIN_TURNS": "16"},
                    {"FLOP_MIN_TURNS": "0"}):
            with self.assertRaises(SystemExit, msg=str(env)):
                self.sup.parse_turns_env(env)

    def test_spend_args_carry_adaptive_turns_min_gate(self):
        args = self.sup.spend_args(0.69, max_turns=16, min_turns=8)
        self.assertEqual(args[args.index("--turns") + 1], "16")
        self.assertEqual(args[args.index("--min-turns") + 1], "8")
        # Miner gate target stays the min-turn target, not 16 turns.
        self.assertEqual(args[args.index("--target-gn") + 1], "8671664")


if __name__ == "__main__":
    unittest.main()
