import sys
import time
from concurrent.futures import ThreadPoolExecutor
import httpx

LIVE_URL = sys.argv[1].rstrip("/") if len(sys.argv) > 1 else "https://ruet-hackathon-2k27.onrender.com"
client = httpx.Client(base_url=LIVE_URL, timeout=30.0, trust_env=False)
tag = str(int(time.time()))


def post(payload):
    return client.post("/decide", json=payload)


def post_raw(raw_bytes, content_type="application/json"):
    return client.post("/decide", content=raw_bytes, headers={"Content-Type": content_type})


def cust(cid="C-100", seg="GENERAL", age="26-35", avg=20000, home="Dhaka"):
    return {
        "id": cid, "segment": seg, "age_band": age,
        "account_age_days": 500, "last_active_days": 1,
        "avg_monthly_out": avg, "home_geo": home,
    }


def base_start(sid, balance=10000, cap=5, gap_ms=2500, rules=None, extra_accounts=None):
    accts = [{"account_id": "A-100", "customer_id": "C-100", "balance": balance}]
    if extra_accounts:
        accts.extend(extra_accounts)
    return {
        "session_id": sid, "seq": 1, "type": "SESSION_START",
        "ts": "2026-12-10T22:00:00+06:00", "received_at": "2026-12-10T22:00:00+06:00",
        "config": {
            "night_start": "2026-12-10T22:00:00+06:00",
            "night_end": "2026-12-11T04:00:00+06:00",
            "hold_capacity_per_hour": cap,
            "gap_timeout_ms": gap_ms,
            "accounts": accts,
            "rules": rules or {"version": "V1", "default": {"decision": "APPROVE", "reason": "NONE"}, "rules": []},
        },
    }


print(f"Auditing live server against spec edge cases: {LIVE_URL}\n")

# 1. Validation & Type Edges
sid_v = f"S-VAL-{tag}"
assert post_raw(b"").status_code == 400
assert post_raw(b"[]").status_code == 400
assert post_raw(b'{"session_id":"x"} trailing').status_code == 400
assert post(base_start(sid_v)).status_code == 200

# Invalid seq / bool / zero / float / enum / date / unknown account
bad_cases = [
    {"session_id": sid_v, "seq": 0, "type": "BILL_PAY", "ts": "2026-12-10T22:01:00+06:00", "received_at": "2026-12-10T22:01:00+06:00", "customer": cust(), "account_id": "A-100", "amount": 100, "biller_category": "GAS"},
    {"session_id": sid_v, "seq": 2, "type": "BILL_PAY", "ts": "2026-12-10T22:01:00+06:00", "received_at": "2026-12-10T22:01:00+06:00", "customer": cust(), "account_id": "A-100", "amount": True, "biller_category": "GAS"},
    {"session_id": sid_v, "seq": 2, "type": "BILL_PAY", "ts": "2026-12-10T22:01:00+06:00", "received_at": "2026-12-10T22:01:00+06:00", "customer": cust(), "account_id": "A-100", "amount": 0, "biller_category": "GAS"},
    {"session_id": sid_v, "seq": 2, "type": "BILL_PAY", "ts": "2026-12-10T22:01:00+06:00", "received_at": "2026-12-10T22:01:00+06:00", "customer": cust(), "account_id": "A-100", "amount": 1.5, "biller_category": "GAS"},
    {"session_id": sid_v, "seq": 2, "type": "TRANSFER", "ts": "2026-12-10T22:01:00+06:00", "received_at": "2026-12-10T22:01:00+06:00", "customer": cust(), "account_id": "A-100", "amount": 100, "rail": "npsb", "device_id": "D-1", "geo": "Dhaka", "counterparty": {"account_id": "A-200", "bank": "Byte City Bank", "name": "Receiver", "first_seen": "2026-01-01"}, "memo": "x"},
    {"session_id": sid_v, "seq": 2, "type": "BILL_PAY", "ts": "2026-12-10 22:01:00", "received_at": "2026-12-10T22:01:00+06:00", "customer": cust(), "account_id": "A-100", "amount": 100, "biller_category": "GAS"},
    {"session_id": sid_v, "seq": 2, "type": "BILL_PAY", "ts": "2026-02-30T22:01:00+06:00", "received_at": "2026-12-10T22:01:00+06:00", "customer": cust(), "account_id": "A-100", "amount": 100, "biller_category": "GAS"},
    {"session_id": sid_v, "seq": 2, "type": "BILL_PAY", "ts": "2026-12-10T22:01:00+06:00", "received_at": "2026-12-10T22:01:00+06:00", "customer": cust(), "account_id": "A-MISSING", "amount": 100, "biller_category": "GAS"},
]
for idx, bc in enumerate(bad_cases):
    resp = post(bc)
    assert resp.status_code == 400, f"Validation case {idx} expected 400, got {resp.status_code}: {resp.text}"

# Probe amount=100.0 & huge integer (2^64 + 5)
r_float100 = post({"session_id": sid_v, "seq": 2, "type": "BILL_PAY", "ts": "2026-12-10T22:01:00+06:00", "received_at": "2026-12-10T22:01:00+06:00", "customer": cust(), "account_id": "A-100", "amount": 100.0, "biller_category": "GAS", "extra_top": 123})
print("[INFO] amount=100.0 response:", r_float100.status_code, r_float100.text)

# If seq 2 succeeded, advance to seq 3 for huge int probe; else use seq 2
next_s = 3 if r_float100.status_code == 200 else 2
r_big = post({"session_id": sid_v, "seq": next_s, "type": "BILL_PAY", "ts": "2026-12-10T22:02:00+06:00", "received_at": "2026-12-10T22:02:00+06:00", "customer": cust(), "account_id": "A-100", "amount": (1 << 64) + 5, "biller_category": "GAS"})
assert r_big.status_code in (200, 400, 422) and r_big.headers.get("content-type", "").startswith("application/json"), f"Big int failed cleanly: {r_big.status_code} {r_big.text}"
print("[PASS] 1. Validation & type boundary checks")

# 2. Idempotency & Duplicate SESSION_START
sid_id = f"S-ID-{tag}"
s_start = base_start(sid_id, balance=5000)
r_s1 = post(s_start)
r_s2 = post(s_start)
assert r_s1.status_code == 200 and r_s1.json() == r_s2.json()

s_start_diff = base_start(sid_id, balance=9999)
assert post(s_start_diff).status_code == 409

ev_tx = {"session_id": sid_id, "seq": 2, "type": "BILL_PAY", "ts": "2026-12-10T22:01:00+06:00", "received_at": "2026-12-10T22:01:00+06:00", "customer": cust(), "account_id": "A-100", "amount": 1200, "biller_category": "GAS"}
r_t1 = post(ev_tx)
r_t2 = post(ev_tx)
assert r_t1.status_code == 200 and r_t1.json() == r_t2.json() and r_t2.json()["balance_after"] == 3800
print("[PASS] 2. Idempotency & duplicate SESSION_START")

# 3. 30-way parallel 1000 withdrawal on 10000 balance (deterministic seq order)
sid_c = f"S-CONC-{tag}"
assert post(base_start(sid_c, balance=10000, cap=50, gap_ms=6000)).status_code == 200

def send_w(seq):
    return seq, post({"session_id": sid_c, "seq": seq, "type": "BILL_PAY", "ts": f"2026-12-10T22:01:{seq%60:02d}+06:00", "received_at": "2026-12-10T22:01:59+06:00", "customer": cust(), "account_id": "A-100", "amount": 1000, "biller_category": "GAS"})

with ThreadPoolExecutor(max_workers=15) as ex:
    results = dict(ex.map(send_w, range(2, 32)))

approved_seqs = [s for s, resp in sorted(results.items()) if resp.status_code == 200 and resp.json().get("decision") == "APPROVE"]
declined_seqs = [s for s, resp in sorted(results.items()) if resp.status_code == 200 and resp.json().get("decision") == "DECLINE"]
assert approved_seqs == list(range(2, 12)), f"Expected seq 2..11 approved, got {approved_seqs}"
assert len(declined_seqs) == 20, f"Expected 20 declined, got {len(declined_seqs)}"
print("[PASS] 3. 30-way parallel withdrawal deterministic seq 2..11 approval")

# 4. NPSB with internal-looking counterparty must NOT credit counterparty
sid_r = f"S-RAIL-{tag}"
assert post(base_start(sid_r, balance=10000, extra_accounts=[{"account_id": "A-200", "customer_id": "C-200", "balance": 1000}])).status_code == 200
r_npsb = post({"session_id": sid_r, "seq": 2, "type": "TRANSFER", "ts": "2026-12-10T22:01:00+06:00", "received_at": "2026-12-10T22:01:00+06:00", "customer": cust(), "account_id": "A-100", "amount": 2000, "rail": "NPSB", "device_id": "D-1", "geo": "Dhaka", "counterparty": {"account_id": "A-200", "bank": "Byte City Bank", "name": "Receiver", "first_seen": "2026-01-01"}, "memo": "npsb"})
assert r_npsb.status_code == 200 and r_npsb.json()["balance_after"] == 8000
# A-200 must still have 1000 -> 1500 bill pay should fail INSUFFICIENT_FUNDS
r_a200 = post({"session_id": sid_r, "seq": 3, "type": "BILL_PAY", "ts": "2026-12-10T22:02:00+06:00", "received_at": "2026-12-10T22:02:00+06:00", "customer": cust("C-200"), "account_id": "A-200", "amount": 1500, "biller_category": "GAS"})
assert r_a200.status_code == 200 and r_a200.json()["reason_codes"] == ["INSUFFICIENT_FUNDS"]
print("[PASS] 4. NPSB does not credit internal counterparty account")

print("\nSPEC AUDIT SCRIPT COMPLETED!")