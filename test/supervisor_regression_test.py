import importlib.util
import json
import os
import sys
import tempfile
import unittest

SRC = open(os.path.join(os.path.dirname(__file__), "..", "supervisor.py")).read()


def _load_expiry_helpers():
    ns = {}
    start = SRC.index("def _journal_channel_expiry_block")
    end = SRC.index("def reserved_miners_operators")
    exec(SRC[start:end].split("_finalized_block_cache")[0], ns)
    return ns


class SupervisorRegressionTest(unittest.TestCase):
    def test_expired_inactive_journal_releases_operator(self):
        self.assertIn("_journal_channel_expired", SRC)
        self.assertIn("expired_inactive", SRC)
        expired = _load_expiry_helpers()["_journal_channel_expired"]
        journal = {"state": "confirmed", "openedAt": 1000, "maxDuration": 2400}
        self.assertIs(expired(journal, 3401), True)
        self.assertIs(expired(journal, 3400), False)
        self.assertIs(expired(journal, None), False)
        self.assertIs(expired({"state": "confirmed"}, 99999), False)

    def test_expiry_block_from_string_fields(self):
        # spend_multiturn.mjs journals openedAt/maxDuration/expiryBlock
        # as strings; the supervisor must parse them.
        expiry = _load_expiry_helpers()["_journal_channel_expiry_block"]
        journal = {"state": "confirmed", "openedAt": "1000",
                   "maxDuration": "2400", "expiryBlock": "3400"}
        self.assertEqual(expiry(journal), 3400)

    def test_dispatch_failed_regex_covers_finalized_block(self):
        self.assertIn(
            r"tx dispatch failed (?:on chain|in finalized block)", SRC)


if __name__ == "__main__":
    unittest.main()
