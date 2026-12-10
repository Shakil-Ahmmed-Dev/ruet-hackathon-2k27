import copy
import json
import sys
import time
from concurrent.futures import ThreadPoolExecutor

import httpx

LIVE_URL = sys.argv[1].rstrip("/") if len(sys.argv) > 1 else "https://ruet-hackathon-2k27.onrender.com"
client = httpx.Client(base_url=LIVE_URL, timeout=30.0, trust_env=False)


def post(path, **kwargs):
    return client.post(path, **kwargs)


print(f"Testing live server: {LIVE_URL}")

# 1. Health check
r = client.get("/health")
assert r.status_code == 200 and r.json() == {"status": "ok"}, f"Health failed: {r.status_code} {r.text}"
print("[PASS] GET /health")

# 2. Night 0 full replay (fresh session_id so repeated runs work cleanly)
with open("Night_Watch_Night_0.json", "r", encoding="utf-8") as f:
    night = json.load(f)

run_tag = str(int(time.time()))
by_seq = {}
for d in night["deliveries"]:
    ev = copy.deepcopy(d["event"])
    ev["session_id"] = f"S-NIGHT0-{run_tag}"
    by_seq[ev["seq"]] = (ev, d["status"], d["body"])

# seq 1 & 2
for seq in (1, 2):
    ev, exp_status, exp_body = by_seq[seq]
    r = post("/decide", json=ev)
    assert r.status_code == exp_status, f"seq {seq} status {r.status_code}: {r.text}"
    assert r.json() == exp_body, f"seq {seq}: {r.json()} != {exp_body}"
print("[PASS] Night 0 seq 1-2 (SESSION_START compiled rules + SIM_SWAP)")

# OOO wave: seq 4 first, seq 3 after 80ms
def send_delayed(seq, delay):
    if delay:
        time.sleep(delay)
    ev, _, _ = by_seq[seq]
    return post("/decide", json=ev)

with ThreadPoolExecutor(max_workers=2) as pool:
    f4 = pool.submit(send_delayed, 4, 0.0)
    f3 = pool.submit(send_delayed, 3, 0.08)
    r4, r3 = f4.result(), f3.result()

assert r4.status_code == 200 and r4.json() == by_seq[4][2], f"seq 4: {r4.text}"
assert r3.status_code == 200 and r3.json() == by_seq[3][2], f"seq 3: {r3.text}"
print("[PASS] Night 0 seq 3-4 (Out-of-order buffering)")

# seq 5, 6, 7
for seq in (5, 6, 7):
    ev, exp_status, exp_body = by_seq[seq]
    r = post("/decide", json=ev)
    assert r.status_code == exp_status, f"seq {seq} status {r.status_code}: {r.text}"
    got = r.json()
    for key in ("decision", "reason_codes", "matched_rules", "actions", "balance_after", "facts"):
        if key in exp_body:
            assert got.get(key) == exp_body[key], f"seq {seq} {key}: {got.get(key)} != {exp_body[key]}"
    if "explanation" in exp_body:
        assert isinstance(got.get("explanation"), str) and got["explanation"]
print("[PASS] Night 0 seq 5-7 (Rule evaluation, HOLD, balance_after, facts)")

# Idempotency + PAYLOAD_MISMATCH
ev6 = by_seq[6][0]
r_dup = post("/decide", json=ev6)
assert r_dup.status_code == 200 and r_dup.json()["decision"] == "HOLD" and r_dup.json()["balance_after"] == 65000
bad6 = copy.deepcopy(ev6)
bad6["amount"] = 99999
r_bad = post("/decide", json=bad6)
assert r_bad.status_code == 409 and r_bad.json() == {"error": "PAYLOAD_MISMATCH"}, r_bad.text
print("[PASS] Idempotent replay + 409 PAYLOAD_MISMATCH")

# Validation errors
r = post("/decide", content=b"{not json")
assert r.status_code == 400 and r.json() == {"error": "MALFORMED_JSON"}
r = post("/decide", json={"session_id": "S-NOPE", "seq": 2, "type": "SESSION_END", "ts": "2026-12-10T22:30:00+06:00", "received_at": "2026-12-10T22:30:00+06:00"})
assert r.status_code == 400 and r.json() == {"error": "UNKNOWN_SESSION"}
r = post("/decide", json={"session_id": "S-NOPE", "seq": 1, "type": "FAKE_EVENT", "ts": "2026-12-10T22:30:00+06:00", "received_at": "2026-12-10T22:30:00+06:00"})
assert r.status_code == 400 and r.json() == {"error": "UNKNOWN_TYPE"}
print("[PASS] 400 validation errors")

# Rush-hour concurrency (15 simultaneous payments against 50,000 balance)
sid_rush = f"S-RUSH-{run_tag}"
r = post("/decide", json={
    "session_id": sid_rush, "seq": 1, "type": "SESSION_START",
    "ts": "2026-12-10T23:00:00+06:00", "received_at": "2026-12-10T23:00:00+06:00",
    "config": {
        "night_start": "2026-12-10T23:00:00+06:00",
        "night_end": "2026-12-11T04:00:00+06:00",
        "hold_capacity_per_hour": 5, "gap_timeout_ms": 1500,
        "accounts": [{"account_id": "A-RUSH", "customer_id": "C-RUSH", "balance": 50000}],
        "rules": {"version": "R-RUSH", "default": {"decision": "APPROVE", "reason": "NONE"}, "rules": []}
    }
})
assert r.status_code == 200, r.text

def fire_rush(seq):
    return post("/decide", json={
        "session_id": sid_rush, "seq": seq, "type": "BILL_PAY",
        "ts": f"2026-12-10T23:01:{seq:02d}+06:00", "received_at": "2026-12-10T23:01:30+06:00",
        "customer": {"id": "C-RUSH", "segment": "BUSINESS", "age_band": "36-45", "account_age_days": 500, "last_active_days": 1, "avg_monthly_out": 50000, "home_geo": "Dhaka"},
        "account_id": "A-RUSH", "amount": 10000, "biller_category": "GAS"
    })

with ThreadPoolExecutor(max_workers=15) as pool:
    resps = list(pool.map(fire_rush, range(16, 1, -1)))

assert all(x.status_code == 200 for x in resps)
bodies = [x.json() for x in resps]
assert sum(1 for b in bodies if b["decision"] == "APPROVE") == 5
assert sum(1 for b in bodies if b["decision"] == "DECLINE" and b["reason_codes"] == ["INSUFFICIENT_FUNDS"]) == 10
print("[PASS] 15-way concurrent rush hour + exact ledger consistency")

print("\nALL LIVE CHECKS PASSED!")