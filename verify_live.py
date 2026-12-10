import copy
import json
import sys
import time
from concurrent.futures import ThreadPoolExecutor

import httpx

LIVE_URL = sys.argv[1].rstrip("/") if len(sys.argv) > 1 else "https://ruet-hackathon-2k27.onrender.com"
client = httpx.Client(base_url=LIVE_URL, timeout=30.0, trust_env=False)
run_tag = str(int(time.time()))


def post(path, **kwargs):
    return client.post(path, **kwargs)


def cust(cid="C-1", seg="ELDERLY", age="60+", avg=10000, home="Dhaka"):
    return {
        "id": cid, "segment": seg, "age_band": age,
        "account_age_days": 500, "last_active_days": 400,
        "avg_monthly_out": avg, "home_geo": home,
    }


print(f"Testing live server: {LIVE_URL}")

# 1. Health check
r = client.get("/health")
assert r.status_code == 200 and r.json() == {"status": "ok"}, f"Health failed: {r.status_code} {r.text}"
print("[PASS] 1. GET /health")

# 2. Night 0 full replay
with open("Night_Watch_Night_0.json", "r", encoding="utf-8") as f:
    night = json.load(f)

by_seq = {}
for d in night["deliveries"]:
    ev = copy.deepcopy(d["event"])
    ev["session_id"] = f"S-NIGHT0-{run_tag}"
    by_seq[ev["seq"]] = (ev, d["status"], d["body"])

for seq in (1, 2):
    ev, exp_status, exp_body = by_seq[seq]
    r = post("/decide", json=ev)
    assert r.status_code == exp_status and r.json() == exp_body, f"seq {seq}: {r.status_code} {r.text}"

def send_delayed(seq, delay):
    if delay:
        time.sleep(delay)
    return post("/decide", json=by_seq[seq][0])

with ThreadPoolExecutor(max_workers=2) as pool:
    # Pre-warm 2 keep-alive TLS connections so seq 3 doesn't eat a cold handshake
    list(pool.map(lambda _: client.get("/health"), range(2)))
    f4 = pool.submit(send_delayed, 4, 0.0)
    f3 = pool.submit(send_delayed, 3, 0.02)
    r4, r3 = f4.result(), f3.result()

assert r4.status_code == 200 and r4.json() == by_seq[4][2], f"seq 4: {r4.text}"
assert r3.status_code == 200 and r3.json() == by_seq[3][2], f"seq 3: {r3.text}"

for seq in (5, 6, 7):
    ev, exp_status, exp_body = by_seq[seq]
    r = post("/decide", json=ev)
    assert r.status_code == exp_status, f"seq {seq}: {r.status_code} {r.text}"
    got = r.json()
    for key in ("decision", "reason_codes", "matched_rules", "actions", "balance_after", "facts"):
        if key in exp_body:
            assert got.get(key) == exp_body[key], f"seq {seq} {key}: {got.get(key)} != {exp_body[key]}"
    if "explanation" in exp_body:
        assert isinstance(got.get("explanation"), str) and got["explanation"]

ev6 = by_seq[6][0]
assert post("/decide", json=ev6).json()["balance_after"] == 65000
bad6 = copy.deepcopy(ev6)
bad6["amount"] = 99999
r_bad = post("/decide", json=bad6)
assert r_bad.status_code == 409 and r_bad.json() == {"error": "PAYLOAD_MISMATCH"}
print("[PASS] 2. Night 0 full replay + OOO + idempotency + PAYLOAD_MISMATCH")

# 3. Validation errors
assert post("/decide", content=b"{not json").json() == {"error": "MALFORMED_JSON"}
assert post("/decide", json={"session_id": "S-NOPE", "seq": 2, "type": "SESSION_END", "ts": "2026-12-10T22:30:00+06:00", "received_at": "2026-12-10T22:30:00+06:00"}).json() == {"error": "UNKNOWN_SESSION"}
assert post("/decide", json={"session_id": "S-NOPE", "seq": 1, "type": "FAKE_EVENT", "ts": "2026-12-10T22:30:00+06:00", "received_at": "2026-12-10T22:30:00+06:00"}).json() == {"error": "UNKNOWN_TYPE"}
print("[PASS] 3. 400 validation errors")

# 4. Dropped event (STALE_SEQ), Bangla memo, HOLD_CAPACITY_EXCEEDED, INTERNAL settlement, ANALYST_VERDICT, RULE_UPDATE, FREEZE
sid_adv = f"S-ADV-{run_tag}"
r = post("/decide", json={
    "session_id": sid_adv, "seq": 1, "type": "SESSION_START",
    "ts": "2026-12-10T22:00:00+06:00", "received_at": "2026-12-10T22:00:00+06:00",
    "config": {
        "night_start": "2026-12-10T22:00:00+06:00",
        "night_end": "2026-12-11T04:00:00+06:00",
        "hold_capacity_per_hour": 1,
        "gap_timeout_ms": 400,
        "accounts": [
            {"account_id": "A-1", "customer_id": "C-1", "balance": 50000},
            {"account_id": "A-2", "customer_id": "C-2", "balance": 10000},
        ],
        "rules": {
            "version": "R-ADV-1",
            "default": {"decision": "APPROVE", "reason": "NONE"},
            "rules": [
                {
                    "id": "R-SCAM",
                    "priority": 10,
                    "enabled": True,
                    "text": "If the customer's segment is elderly customers and the memo contains any of these, ignoring case: \"urgent\", \"জরুরি\", hold it for the analysts as a social engineering scam, and don't check any further rules."
                }
            ]
        }
    }
})
assert r.status_code == 200, f"ADV start failed: {r.status_code} {r.text}"

# Skip seq 2 -> seq 3 waits 400ms then executes -> HOLD (uses 1/1 hold cap for hour 22)
r3 = post("/decide", json={
    "session_id": sid_adv, "seq": 3, "type": "TRANSFER",
    "ts": "2026-12-10T22:05:00+06:00", "received_at": "2026-12-10T22:05:01+06:00",
    "customer": cust(), "account_id": "A-1", "amount": 12000, "rail": "INTERNAL",
    "device_id": "D-1", "geo": "Sylhet",
    "counterparty": {"account_id": "A-2", "bank": "Byte City Bank", "name": "Mule", "first_seen": None},
    "memo": "খুব জরুরি টাকা পাঠান"
})
assert r3.status_code == 200 and r3.json()["decision"] == "HOLD" and r3.json()["balance_after"] == 38000, r3.text

# Late dropped seq 2 -> 409 STALE_SEQ
r2_late = post("/decide", json={
    "session_id": sid_adv, "seq": 2, "type": "SIM_SWAP",
    "ts": "2026-12-10T22:02:00+06:00", "received_at": "2026-12-10T22:10:00+06:00",
    "customer": cust()
})
assert r2_late.status_code == 409 and r2_late.json() == {"error": "STALE_SEQ"}, r2_late.text

# Second HOLD in hour 22 -> degraded to APPROVE + HOLD_CAPACITY_EXCEEDED
r4 = post("/decide", json={
    "session_id": sid_adv, "seq": 4, "type": "TRANSFER",
    "ts": "2026-12-10T22:15:00+06:00", "received_at": "2026-12-10T22:15:00+06:00",
    "customer": cust(), "account_id": "A-1", "amount": 5000, "rail": "NPSB",
    "device_id": "D-1", "geo": "Dhaka",
    "counterparty": {"account_id": "X-99", "bank": "Sonali", "name": "Test", "first_seen": "2026-01-01"},
    "memo": "URGENT fee"
})
assert r4.status_code == 200 and r4.json()["decision"] == "APPROVE" and r4.json()["reason_codes"] == ["HOLD_CAPACITY_EXCEEDED"], r4.text

# ANALYST_VERDICT LEGIT on seq 3 -> credits A-2 to 22000
r5 = post("/decide", json={
    "session_id": sid_adv, "seq": 5, "type": "ANALYST_VERDICT",
    "ts": "2026-12-10T22:20:00+06:00", "received_at": "2026-12-10T22:20:00+06:00",
    "ref_seq": 3, "verdict": "LEGIT"
})
assert r5.status_code == 200 and r5.json()["decision"] == "ACK", r5.text

# Verify A-2 received 12000 (10000 + 12000 - 20000 = 2000)
r6 = post("/decide", json={
    "session_id": sid_adv, "seq": 6, "type": "BILL_PAY",
    "ts": "2026-12-10T22:25:00+06:00", "received_at": "2026-12-10T22:25:00+06:00",
    "customer": cust("C-2", "GENERAL", "26-35"),
    "account_id": "A-2", "amount": 20000, "biller_category": "ELECTRICITY"
})
assert r6.status_code == 200 and r6.json()["decision"] == "APPROVE" and r6.json()["balance_after"] == 2000, r6.text

# Mid-night RULE_UPDATE adding a FREEZE rule
r7 = post("/decide", json={
    "session_id": sid_adv, "seq": 7, "type": "RULES_UPDATE",
    "ts": "2026-12-10T22:30:00+06:00", "received_at": "2026-12-10T22:30:00+06:00",
    "rules": {
        "version": "R-ADV-2",
        "default": {"decision": "APPROVE", "reason": "NONE"},
        "rules": [
            {
                "id": "R-FREEZE",
                "priority": 1,
                "enabled": True,
                "text": "If the amount is 10000 Taka or more, decline it as mule activity, freeze the account, and don't check any further rules."
            }
        ]
    }
})
assert r7.status_code == 200 and r7.json()["decision"] == "ACK", r7.text

# Trigger R-FREEZE on A-1 -> DECLINE + FREEZE_ACCOUNT
r8 = post("/decide", json={
    "session_id": sid_adv, "seq": 8, "type": "BILL_PAY",
    "ts": "2026-12-10T22:35:00+06:00", "received_at": "2026-12-10T22:35:00+06:00",
    "customer": cust(), "account_id": "A-1", "amount": 10000, "biller_category": "GAS"
})
assert r8.status_code == 200 and r8.json()["decision"] == "DECLINE" and {"type": "FREEZE", "account_id": "A-1"} in r8.json()["actions"], r8.text

# Subsequent payment on frozen A-1 -> DECLINE + ACCOUNT_FROZEN (without evaluating rules)
r9 = post("/decide", json={
    "session_id": sid_adv, "seq": 9, "type": "BILL_PAY",
    "ts": "2026-12-10T22:36:00+06:00", "received_at": "2026-12-10T22:36:00+06:00",
    "customer": cust(), "account_id": "A-1", "amount": 500, "biller_category": "GAS"
})
assert r9.status_code == 200 and r9.json()["decision"] == "DECLINE" and r9.json()["reason_codes"] == ["ACCOUNT_FROZEN"], r9.text
print("[PASS] 4. STALE_SEQ + Bangla memo + HOLD_CAPACITY + INTERNAL settlement + RULE_UPDATE + FREEZE")

# 5. Rush-hour concurrency (15 simultaneous reverse-order payments)
sid_rush = f"S-RUSH-{run_tag}"
r = post("/decide", json={
    "session_id": sid_rush, "seq": 1, "type": "SESSION_START",
    "ts": "2026-12-10T23:00:00+06:00", "received_at": "2026-12-10T23:00:00+06:00",
    "config": {
        "night_start": "2026-12-10T23:00:00+06:00",
        "night_end": "2026-12-11T04:00:00+06:00",
        "hold_capacity_per_hour": 5, "gap_timeout_ms": 3000,
        "accounts": [{"account_id": "A-RUSH", "customer_id": "C-RUSH", "balance": 50000}],
        "rules": {"version": "R-RUSH", "default": {"decision": "APPROVE", "reason": "NONE"}, "rules": []}
    }
})
assert r.status_code == 200, r.text

def fire_rush(seq):
    return post("/decide", json={
        "session_id": sid_rush, "seq": seq, "type": "BILL_PAY",
        "ts": f"2026-12-10T23:01:{seq:02d}+06:00", "received_at": "2026-12-10T23:01:30+06:00",
        "customer": cust("C-RUSH", "BUSINESS", "36-45", 50000),
        "account_id": "A-RUSH", "amount": 10000, "biller_category": "GAS"
    })

with ThreadPoolExecutor(max_workers=15) as pool:
    resps = list(pool.map(fire_rush, range(16, 1, -1)))

assert all(x.status_code == 200 for x in resps), [(i, x.status_code, x.text) for i, x in enumerate(resps) if x.status_code != 200]
bodies = [x.json() for x in resps]
assert sum(1 for b in bodies if b["decision"] == "APPROVE") == 5
assert sum(1 for b in bodies if b["decision"] == "DECLINE" and b["reason_codes"] == ["INSUFFICIENT_FUNDS"]) == 10
print("[PASS] 5. 15-way reverse-order rush-hour concurrency + exact ledger")

print("\nALL 5 LIVE SUITES PASSED!")
