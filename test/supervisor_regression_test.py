import importlib.util, os, sys, tempfile, json
spec = importlib.util.spec_from_file_location("supervisor", os.path.join(os.path.dirname(__file__), "..", "supervisor.py"))
# supervisor.py runs config at import; only test pure helpers via exec of definitions if import is heavy
src = open(os.path.join(os.path.dirname(__file__), "..", "supervisor.py")).read()
assert "_journal_channel_expired" in src and "expired_inactive" in src
ns = {}
start = src.index("def _journal_channel_expiry_block")
end = src.index("def reserved_miners_operators")
exec(src[start:end].split("_finalized_block_cache")[0], ns)
expired = ns["_journal_channel_expired"]
j = {"state": "confirmed", "openedAt": 1000, "maxDuration": 2400}
assert expired(j, 3401) is True
assert expired(j, 3400) is False
assert expired(j, None) is False
assert expired({"state": "confirmed"}, 99999) is False
print("supervisor regression tests OK")
