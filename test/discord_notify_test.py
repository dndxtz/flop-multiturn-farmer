"""Channel transitions, idle alerts and config of discord_notify.py."""
import contextlib
import io
import json
import os
import stat
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import discord_notify as notify  # noqa: E402

WALLET = "5" + "B" * 47
WEBHOOK = "https://discord.com/api/" + "webhooks/1/example-Token"


def channel(number, status, **extra):
    return {"channelId": f"0x{number:064x}", "agent": WALLET, "status": status,
            "escrow": str(12 * 10 ** 18), "openedBlock": number,
            "statusBlockNumber": number + 100, "paymentStatus": "REFUNDED",
            "capGflopsPerSec": 20000, **extra}


class NotifyTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = tmp.name
        self.rows, self.sent, self.accept = [], [], True
        self.now, self.state = 0, {}
        self.link = ""
        for name, value in (
                ("STATE_PATH", os.path.join(tmp.name, "state.json")),
                ("api_get", self.api), ("send", self.send),
                ("log", lambda message: None),
                ("voucher_total", lambda address: "1.0000")):
            self.addCleanup(setattr, notify, name, getattr(notify, name))
            setattr(notify, name, value)

    def api(self, path):
        offset = int(path.split("offset=")[1]) if "offset=" in path else 0
        rows = sorted(self.rows, key=lambda r: -r["openedBlock"])
        return {"data": rows[offset:offset + notify.PAGE]}

    def send(self, config, embed, banner=None):
        self.banner = banner
        if self.accept:
            self.sent.append(embed)
        return self.accept

    def poll(self, seconds=60):
        self.now += seconds
        self.sent.clear()
        notify.check_wallet({"webhook": "x", "idle": 60, "mention": "",
                             "link": self.link, "name": "Test"}, self.state,
                            "Main", WALLET, self.now)
        return [embed["title"].split()[1] for embed in self.sent]

    def test_first_run_seeds_then_each_transition_is_sent_once(self):
        self.rows = [channel(1, "open"), channel(2, "settled")]
        self.assertEqual(self.poll(), [])
        self.rows.append(channel(3, "open"))
        self.accept = False
        self.assertEqual(self.poll(), [])
        self.accept = True  # a failed delivery is retried
        self.assertEqual(self.poll(), ["OPEN"])
        self.assertNotIn("url", self.sent[0])
        self.link = "https://example.com/{wallet}"
        self.assertEqual(self.poll(), [])
        self.rows[0] = channel(1, "settling", aggregateGn="5")
        self.assertEqual(self.poll(), ["SETTLING"])
        self.assertEqual(self.sent[0]["url"], f"https://example.com/{WALLET}")
        self.rows[0] = channel(1, "open")  # a lagging host
        self.assertEqual(self.poll(), [])
        self.rows[0] = channel(1, "settled", aggregateGn="200000000")
        self.assertEqual(self.poll(), ["SETTLED"])
        self.assertIn("+4.0000 vouchers", self.sent[0]["title"])
        self.assertEqual((self.banner["kind"], self.banner["vouchers"],
                          self.banner["history"]), ("settled", 4.0, [4.0]))
        self.rows[2] = channel(3, "timedout")
        self.assertEqual(self.poll(), ["TIMEDOUT"])
        self.assertEqual(stat.S_IMODE(os.stat(notify.STATE_PATH).st_mode), 0o600)

    def test_live_channel_is_followed_past_the_first_page(self):
        self.rows = [channel(1, "open")]
        self.poll()
        self.rows += [channel(n, "settled") for n in range(2, 40)]
        self.poll()
        self.rows[0] = channel(1, "timedout")
        self.assertEqual(self.poll(), ["TIMEDOUT"])

    def test_idle_alert_is_sent_once_and_resets_on_an_open(self):
        self.rows = [channel(1, "settled")]
        self.assertEqual(sum((self.poll() for _ in range(60)), []), [])
        self.assertEqual(self.poll(), ["IDLE"])
        self.assertEqual(sum((self.poll() for _ in range(70)), []), [])
        self.rows.append(channel(2, "open"))
        self.assertEqual(self.poll(), ["OPEN"])
        self.rows[1] = channel(2, "timedout")
        self.assertEqual(self.poll(), ["TIMEDOUT"])
        self.assertEqual(self.poll(7200), [])  # no data is not idle time

    def test_config_is_validated_without_leaking_the_webhook(self):
        path = os.path.join(self.dir, "env")

        def load(text):
            with open(path, "w") as f:
                f.write(text)
            return notify.load_config(path)
        config = load(f'DISCORD_WEBHOOK_URL="{WEBHOOK}"\n'
                      f"WATCH_WALLETS=Main:{WALLET}, Other:{WALLET}\n")
        self.assertEqual((config["idle"], len(config["wallets"])), (60, 2))
        for bad in ("DISCORD_WEBHOOK_URL=http://private.example\n",
                    f"DISCORD_WEBHOOK_URL={WEBHOOK}\nWATCH_WALLETS=Main:0xabc\n",
                    f"DISCORD_WEBHOOK_URL={WEBHOOK}\nIDLE_ALERT_MINUTES=nan\n",
                    f"DISCORD_WEBHOOK_URL={WEBHOOK}\nDISCORD_MENTION_USER_ID=@me\n",
                    f"DISCORD_WEBHOOK_URL={WEBHOOK}\nWALLET_LINK=https://x.example\n"):
            with self.assertRaises(SystemExit) as error:
                load(bad)
            self.assertNotIn("private", str(error.exception))
            self.assertNotIn("Token", str(error.exception))

    def test_delivery_errors_do_not_print_the_webhook(self):
        out = io.StringIO()
        original = notify.urllib.request.urlopen
        self.addCleanup(setattr, notify.urllib.request, "urlopen", original)

        def fail(request, timeout):
            raise OSError(request.full_url)
        notify.urllib.request.urlopen = fail
        notify.log = print
        with contextlib.redirect_stdout(out):
            self.assertFalse(REAL_SEND({"webhook": WEBHOOK, "mention": "", "renderer": ""}, {}))
        self.assertIn("OSError", out.getvalue())
        self.assertNotIn("Token", out.getvalue())

    def test_mention_pings_only_the_configured_user(self):
        sent = []

        class Accepted:
            status = 204
            __enter__ = lambda self: self
            __exit__ = lambda self, *error: None

        def accept(request, timeout):
            sent.append(json.loads(request.data))
            return Accepted()
        original = notify.urllib.request.urlopen
        self.addCleanup(setattr, notify.urllib.request, "urlopen", original)
        notify.urllib.request.urlopen = accept
        user = "1" * 18
        for mention in ("", user):
            self.assertTrue(REAL_SEND(
                {"webhook": WEBHOOK, "mention": mention, "renderer": ""}, {}))
        self.assertNotIn("content", sent[0])
        self.assertEqual(sent[1]["content"], f"<@{user}>")
        self.assertEqual(sent[1]["allowed_mentions"], {"parse": [], "users": [user]})

    def test_banner_is_attached_and_failures_fall_back(self):
        script = os.path.join(self.dir, "render")
        config = {"webhook": WEBHOOK, "mention": "", "renderer": script}
        requests = []

        class Accepted:
            status = 200
            __enter__ = lambda self: self
            __exit__ = lambda self, *error: None

        def accept(request, timeout):
            requests.append(request)
            return Accepted()
        original = notify.urllib.request.urlopen
        self.addCleanup(setattr, notify.urllib.request, "urlopen", original)
        notify.urllib.request.urlopen = accept
        for body in ("printf '\\211PNG-data'", "exit 1", "echo text"):
            with open(script, "w") as f:
                f.write(f"#!/bin/sh\ncat >/dev/null\n{body}\n")
            os.chmod(script, 0o700)
            embed = {"title": "t", "fields": [1]}
            self.assertTrue(REAL_SEND(config, embed, {"kind": "open"}))
        self.assertIn(b"\x89PNG-data", requests[0].data)
        self.assertIn(b"attachment://banner.png", requests[0].data)
        for request in requests[1:]:
            self.assertEqual(json.loads(request.data)["embeds"][0]["fields"], [1])


REAL_SEND = notify.send

if __name__ == "__main__":
    unittest.main()
