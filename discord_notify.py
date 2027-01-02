#!/usr/bin/env python3
"""Discord notifier for FLOP compute channels. Standard library only.

Config: ~/.flop-discord.env (DISCORD_WEBHOOK_URL, WATCH_WALLETS,
IDLE_ALERT_MINUTES, optional DISCORD_MENTION_USER_ID,
WALLET_LINK, NOTIFIER_NAME, BANNER_RENDERER). State: ~/.flop-discord-state.json.
The webhook URL is a secret: it is never logged or printed.
"""
import fcntl
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request

HOME = os.path.expanduser("~")
ENV_PATH = os.path.join(HOME, ".flop-discord.env")
STATE_PATH = os.path.join(HOME, ".flop-discord-state.json")
LOCK_PATH = os.path.join(HOME, ".flop-discord.lock")
API_HOSTS = ("https://testnet.flopscan.io", "https://testnet-reader.flop.network")
USER_AGENT = "Mozilla/5.0 (compatible; flop-discord-notify/1.0)"
TIMEOUT = 12
POLL_SECONDS = 60
PAGE = 20
MAX_PAGES = 5
KEEP_CHANNELS = 300
# A longer gap without data breaks the "consecutive" idle count.
IDLE_GAP_SECONDS = 600
VOUCHER_PER_GN = 2e-8
GREEN, BLUE, YELLOW, RED = 0x2ECC71, 0x3498DB, 0xF1C40F, 0xE74C3C
# A failover host can lag behind: a channel never moves backwards.
RANK = {"open": 0, "settling": 1, "settled": 2, "timedout": 2}


def log(message):
    print(time.strftime("%Y-%m-%d %H:%M:%S"), message, flush=True)


def load_config(path=ENV_PATH):
    values = {}
    try:
        with open(path, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if line.startswith("export "):
                    line = line[7:].lstrip()
                if line and not line.startswith("#") and "=" in line:
                    key, value = line.split("=", 1)
                    values[key.strip()] = value.strip().strip("\"'")
    except FileNotFoundError:
        raise SystemExit(f"Config not found: {path}")
    webhook = values.get("DISCORD_WEBHOOK_URL", "")
    if not re.fullmatch(
            r"https://(?:\w+\.)?discord(?:app)?\.com/api/(?:v\d+/)?webhooks/\d+/[\w-]+",
            webhook):
        raise SystemExit("DISCORD_WEBHOOK_URL is missing or not a Discord webhook URL")
    wallets = []
    for part in values.get("WATCH_WALLETS", "").split(","):
        if not part.strip():
            continue
        label, _, address = part.strip().rpartition(":")
        if not re.fullmatch(r"[1-9A-HJ-NP-Za-km-z]{47,48}", address.strip()):
            raise SystemExit("WATCH_WALLETS must look like Label:SS58,Label2:SS58")
        wallets.append((label.strip() or address[:6], address.strip()))
    try:
        idle = float(values.get("IDLE_ALERT_MINUTES") or 60)
    except ValueError:
        idle = -1
    if not 0 < idle < 1e6:
        raise SystemExit("IDLE_ALERT_MINUTES must be a positive number")
    mention = values.get("DISCORD_MENTION_USER_ID", "")
    if mention and not re.fullmatch(r"\d{15,21}", mention):
        raise SystemExit("DISCORD_MENTION_USER_ID must be a numeric Discord user ID")
    link = values.get("WALLET_LINK", "")
    if link and not (link.startswith("https://") and "{wallet}" in link):
        raise SystemExit("WALLET_LINK must be an https URL containing {wallet}")
    renderer = os.path.expanduser(values.get("BANNER_RENDERER", ""))
    if renderer and not (os.path.isabs(renderer) and os.access(renderer, os.X_OK)):
        raise SystemExit("BANNER_RENDERER must be the absolute path of a program")
    return {"webhook": webhook, "wallets": wallets, "idle": idle,
            "mention": mention, "link": link, "renderer": renderer,
            "name": values.get("NOTIFIER_NAME") or "FLOP Discord Notifier"}


def api_get(path):
    errors = []
    for host in API_HOSTS:
        try:
            request = urllib.request.Request(
                host + path, headers={"User-Agent": USER_AGENT,
                                      "Accept": "application/json"})
            with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
                body = json.load(response)
            if isinstance(body, dict):
                return body
            errors.append("unexpected JSON")
        except Exception as e:
            errors.append(f"HTTP {e.code}" if isinstance(e, urllib.error.HTTPError)
                          else type(e).__name__)
    raise RuntimeError("API unavailable: " + ", ".join(errors))


def fetch_channels(address, tracked):
    """Latest channels, paging further only while a live one is missing."""
    found = {}
    for page in range(MAX_PAGES):
        suffix = f"&offset={page * PAGE}" if page else ""
        body = api_get(f"/api/compute-channels?agent={address}&limit={PAGE}{suffix}")
        rows = body.get("data")
        if not isinstance(rows, list):
            raise RuntimeError("API unavailable: no channel list")
        for row in rows:
            if row.get("channelId") and row.get("agent", address) == address:
                found[row["channelId"]] = row
        if len(rows) < PAGE or not tracked - set(found):
            break
    return found


def voucher_total(address):
    try:
        streams = api_get(f"/api/accounts/{address}/vouchers")["streams"]
        return f"{sum(int(s['totalUnits']) for s in streams) / 1e18:,.4f}"
    except Exception:
        return "unavailable"


def render_banner(config, banner):
    """PNG from BANNER_RENDERER (JSON on stdin, PNG on stdout), or None.
    A separate program keeps image libraries out of this process."""
    if not config["renderer"] or not banner:
        return None
    try:
        png = subprocess.run(
            [config["renderer"]], input=json.dumps(banner).encode(),
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            timeout=30, check=True).stdout
        if png.startswith(b"\x89PNG") and len(png) < 8_000_000:
            return png
        log("banner skipped: not a usable PNG")
    except Exception as e:
        log(f"banner skipped: {type(e).__name__}")
    return None


def multipart(payload, png):
    boundary = os.urandom(16).hex()
    head = (f'--{boundary}\r\nContent-Disposition: form-data; name="payload_json"'
            f"\r\nContent-Type: application/json\r\n\r\n{json.dumps(payload)}\r\n"
            f'--{boundary}\r\nContent-Disposition: form-data; name="files[0]"; '
            'filename="banner.png"\r\nContent-Type: image/png\r\n\r\n')
    return (head.encode() + png + f"\r\n--{boundary}--\r\n".encode(),
            f"multipart/form-data; boundary={boundary}")


def send(config, embed, banner=None):
    """True when Discord accepted the message."""
    payload = {"embeds": [embed], "allowed_mentions": {"parse": []}}
    # A mention only pings from the message text, never from an embed.
    if config["mention"]:
        payload["content"] = f"<@{config['mention']}>"
        payload["allowed_mentions"]["users"] = [config["mention"]]
    png = render_banner(config, banner)
    if png:
        # The banner already carries the numbers.
        payload["embeds"] = [{**embed, "fields": [],
                              "image": {"url": "attachment://banner.png"}}]
        data, content_type = multipart(payload, png)
    else:
        data, content_type = json.dumps(payload).encode(), "application/json"
    for _ in range(3):
        try:
            request = urllib.request.Request(
                config["webhook"], data=data, method="POST",
                headers={"Content-Type": content_type,
                         "User-Agent": USER_AGENT})
            with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
                # 204 for plain JSON; an upload may answer 200.
                if response.status not in (200, 204):
                    log(f"discord HTTP {response.status}")
                return response.status in (200, 204)
        except urllib.error.HTTPError as e:
            log(f"discord HTTP {e.code}")
            if e.code != 429:
                return False
            try:
                wait = float(e.headers.get("Retry-After") or 2)
            except ValueError:
                wait = 2
            time.sleep(min(max(wait, 1), 30))
        except Exception as e:
            log(f"discord send failed: {type(e).__name__}")
            return False
    return False


def make_embed(config, title, color, label, address, fields):
    link = config["link"].replace("{wallet}", address)
    embed = {
        "title": title[:256], "color": color,
        "description": f"**{label}** · `{address[:6]}…{address[-4:]}`"
                       + (f" · [View wallet]({link})" if link else ""),
        "fields": [{"name": n, "value": str(v), "inline": True} for n, v in fields],
        "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "footer": {"text": config["name"]},
    }
    if link:
        embed["url"] = link
    return embed


def channel_embed(config, row, label, address):
    status = row["status"]
    escrow = f"{int(row.get('escrow') or 0) / 1e18:,.2f} FLOP"
    short = f"`{row['channelId'][:10]}…{row['channelId'][-4:]}`"
    gn = row.get("aggregateGn")
    vouchers = (f"{int(gn) * VOUCHER_PER_GN:.4f}" if gn not in (None, "")
                else None)
    if status == "open":
        cap = row.get("capGflopsPerSec")
        return make_embed(config, "🔵 OPEN", BLUE, label, address, [
            ("Escrow", escrow), ("Cap", "?" if cap is None else f"{cap:,} Gflops/s"),
            ("Channel", short)])
    if status == "settling":
        return make_embed(config, "🟡 SETTLING (force settle)", YELLOW, label, address, [
            ("Estimated saved",
             f"{vouchers} vouchers" if vouchers else "unavailable"),
            ("Escrow", escrow), ("Channel", short)])
    if status == "settled":
        try:
            blocks = f"{int(row['statusBlockNumber']) - int(row['openedBlock']):,} blocks"
        except (KeyError, TypeError, ValueError):
            blocks = "?"
        return make_embed(
            config, f"🟢 SETTLED  +{vouchers or '?'} vouchers", GREEN, label, address, [
                ("Escrow", escrow), ("Duration", blocks),
                ("Total vouchers", voucher_total(address)), ("Channel", short)])
    return make_embed(config, "🔴 TIMEDOUT", RED, label, address, [
        ("Escrow", escrow), ("Escrow status", row.get("paymentStatus") or "?"),
        ("Channel", short)])


def channel_banner(row, label, address, history):
    """Facts for the optional renderer; unknown values are None."""
    gn = row.get("aggregateGn")
    try:
        blocks = int(row["statusBlockNumber"]) - int(row["openedBlock"])
    except (KeyError, TypeError, ValueError):
        blocks = None
    return {
        "kind": row["status"], "label": label, "wallet": address,
        "channel": row["channelId"],
        "escrow": int(row.get("escrow") or 0) / 1e18,
        "vouchers": None if gn in (None, "") else int(gn) * VOUCHER_PER_GN,
        "cap": row.get("capGflopsPerSec"), "blocks": blocks,
        "payment": row.get("paymentStatus"), "history": history,
        "total": voucher_total(address) if row["status"] == "settled" else None,
    }


def settled_history(rows):
    """Vouchers of the latest settled channels, oldest first."""
    settled = [r for r in rows.values()
               if r.get("status") == "settled" and r.get("aggregateGn")]
    settled.sort(key=lambda r: r.get("statusBlockNumber") or 0)
    return [int(r["aggregateGn"]) * VOUCHER_PER_GN for r in settled[-12:]]


def load_state():
    try:
        with open(STATE_PATH, encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return {}


def save_state(state):
    temp = STATE_PATH + ".tmp"
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(state, f)
    os.replace(temp, STATE_PATH)


def check_wallet(config, state, label, address, now):
    entry = state.get(address)
    seen = entry["channels"] if entry else {}
    live = {cid for cid, c in seen.items() if c["status"] in ("open", "settling")}
    rows = fetch_channels(address, live)
    if entry is None:
        entry = state[address] = {"channels": {}, "idleSince": None,
                                  "idleSent": False, "lastOk": now}
        for cid, row in rows.items():
            entry["channels"][cid] = {"status": row.get("status"),
                                      "block": row.get("openedBlock") or 0}
        log(f"{label}: seeded {len(rows)} channels without notifying")
        save_state(state)
    seen = entry["channels"]
    for cid, row in sorted(rows.items(), key=lambda x: x[1].get("openedBlock") or 0):
        status = row.get("status")
        before = seen.get(cid, {}).get("status")
        if status not in RANK or status == before or (
                before in RANK and RANK[status] <= RANK[before]):
            continue
        # Recorded only once delivered, so a failed send is retried.
        if send(config, channel_embed(config, row, label, address),
                channel_banner(row, label, address, settled_history(rows))):
            seen[cid] = {"status": status, "block": row.get("openedBlock") or 0}
            save_state(state)
            log(f"{label}: {cid[:10]} {before or 'new'} -> {status}")

    # Count what the API shows, not what Discord accepted.
    merged = {cid: c["status"] for cid, c in seen.items()}
    for cid, row in rows.items():
        if RANK.get(row.get("status"), -1) >= RANK.get(merged.get(cid), -1):
            merged[cid] = row.get("status")
    if "open" in merged.values():
        entry["idleSince"], entry["idleSent"] = None, False
    else:
        if entry["idleSince"] is None or (
                not entry["idleSent"]
                and now - entry["lastOk"] > IDLE_GAP_SECONDS):
            entry["idleSince"] = now
        minutes = (now - entry["idleSince"]) / 60
        if not entry["idleSent"] and minutes >= config["idle"]:
            entry["idleSent"] = send(config, make_embed(
                config,
                "🟡 IDLE ALERT", YELLOW, label, address,
                [("Open channels", "0"), ("Idle for", f"{minutes:.0f} min")]),
                {"kind": "idle", "label": label, "wallet": address,
                 "minutes": round(minutes), "history": settled_history(rows)})
            if entry["idleSent"]:
                log(f"{label}: idle alert sent")
    entry["lastOk"] = now
    if len(seen) > KEEP_CHANNELS:
        newest = sorted(seen.items(), key=lambda x: x[1]["block"], reverse=True)
        entry["channels"] = {cid: c for i, (cid, c) in enumerate(newest)
                             if i < KEEP_CHANNELS
                             or c["status"] in ("open", "settling")}
    save_state(state)


def main():
    config = load_config()
    if "--test" in sys.argv[1:]:
        ok = send(config, {
            "title": f"{config['name']} is active", "color": GREEN})
        print("Test embed: " + ("OK" if ok else "FAILED"))
        return 0 if ok else 1
    if not config["wallets"]:
        raise SystemExit("WATCH_WALLETS is empty")
    if "--preview" in sys.argv[1:]:
        label, address = config["wallets"][0]
        rows = fetch_channels(address, set())
        newest = max((r for r in rows.values() if r.get("status") == "settled"),
                     key=lambda r: r.get("statusBlockNumber") or 0, default=None)
        if newest is None:
            raise SystemExit("No settled channel to preview")
        embed = channel_embed(config, newest, label, address)
        embed["title"] = "PREVIEW · " + embed["title"]
        ok = send(config, embed, channel_banner(
            newest, label, address, settled_history(rows)))
        print("Preview: " + ("OK" if ok else "FAILED"))
        return 0 if ok else 1
    lock = open(LOCK_PATH, "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        raise SystemExit("Another notifier is already running")
    state = load_state()
    log(f"watching {len(config['wallets'])} wallet(s), "
        f"idle alert after {config['idle']:g} minutes")
    while True:
        started = time.time()
        for label, address in config["wallets"]:
            try:
                check_wallet(config, state, label, address, time.time())
            except Exception as e:
                detail = f": {e}" if isinstance(e, RuntimeError) else ""
                log(f"{label}: {type(e).__name__}{detail}")
        time.sleep(max(1, POLL_SECONDS - (time.time() - started)))


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(0)
