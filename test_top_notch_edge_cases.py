import sys
import time
import httpx

LIVE_URL = sys.argv[1].rstrip("/") if len(sys.argv) > 1 else "https://ruet-hackathon-2k27.onrender.com"
client = httpx.Client(base_url=LIVE_URL, timeout=30.0, trust_env=False)
tag = str(int(time.time()))


def post(ev):
    return client.post("/decide", json=ev)


def cust(cid="C-TOP", seg="GENERAL", age="26-35", avg=20000, home="Dhaka"):
    return {
        "id": cid, "segment": seg, "age_band": age,
        "account_age_days": 600, "last_active_days": 1,
        "avg_monthly_out": avg, "home_geo": home,
    }


print(f"Running top-notch adversarial edge cases against: {LIVE_URL}\n")

# ------------------------------------------------------------------
# TOP 1: String "7000" vs Number 7000 Type Trap + Missing Memo (is_missing)
# ------------------------------------------------------------------
sid = f"S-TOP1-{tag}"
r = post({
    "session_id": sid, "seq": 1, "type": "SESSION_START",
    "ts": "2026-12-10T22:00:00+06:00", "received_at": "2026-12-10T22:00:00+06:00",
    "config": {
        "night_start": "2026-12-10T22:00:00+06:00", "night_end": "2026-12-11T04:00:00+06:00",
        "hold_capacity_per_hour": 5, "gap_timeout_ms": 2500,
        "accounts": [{"account_id": "A-1", "customer_id": "C-1", "balance": 100000}],
        "rules": {
            "version": "R-TOP1",
            "default": {"decision": "APPROVE", "reason": "NONE"},
            "rules": [
                {
                    "id": "R-STR-7000", "priority": 1, "enabled": True,
                    "text": 'If the memo equals the string "7000", decline it as card testing, and don\'t check any further rules.'
                },
                {
                    "id": "R-MISSING-MEMO", "priority": 2, "enabled": True,
                    "text": "If the memo is missing or null, hold it for the analysts as account takeover, and don't check any further rules."
                },
            ]
        }
    }
})
assert r.status_code == 200, f"T1 start: {r.text}"

# seq 2: memo is number 7000 (not string "7000") -> must NOT match R-STR-7000; memo is present -> APPROVE
r2 = post({
    "session_id": sid, "seq": 2, "type": "BILL_PAY",
    "ts": "2026-12-10T22:01:00+06:00", "received_at": "2026-12-10T22:01:00+06:00",
    "customer": cust("C-1"), "account_id": "A-1", "amount": 1000, "biller_category": "GAS",
    "memo": 7000
})
assert r2.status_code == 200 and r2.json()["decision"] == "APPROVE" and "R-STR-7000" not in r2.json()["matched_rules"], f"T1 seq2: {r2.text}"

# seq 3: memo omitted (missing/null) -> must match R-MISSING-MEMO -> HOLD
r3 = post({
    "session_id": sid, "seq": 3, "type": "BILL_PAY",
    "ts": "2026-12-10T22:02:00+06:00", "received_at": "2026-12-10T22:02:00+06:00",
    "customer": cust("C-1"), "account_id": "A-1", "amount": 1000, "biller_category": "GAS"
})
assert r3.status_code == 200 and r3.json()["decision"] == "HOLD" and "R-MISSING-MEMO" in r3.json()["matched_rules"], f"T1 seq3: {r3.text}"

# seq 4: memo is exact string "7000" -> must match R-STR-7000 -> DECLINE
r4 = post({
    "session_id": sid, "seq": 4, "type": "BILL_PAY",
    "ts": "2026-12-10T22:03:00+06:00", "received_at": "2026-12-10T22:03:00+06:00",
    "customer": cust("C-1"), "account_id": "A-1", "amount": 1000, "biller_category": "GAS",
    "memo": "7000"
})
assert r4.status_code == 200 and r4.json()["decision"] == "DECLINE" and "R-STR-7000" in r4.json()["matched_rules"], f"T1 seq4: {r4.text}"
print("[PASS] TOP 1. String vs int type boundary + missing memo (is_missing)")

# ------------------------------------------------------------------
# TOP 2: Exclusive (f.out_sum_30m) vs Inclusive (f.out_sum_30m_inc) + Declined Side-Effect Check
# ------------------------------------------------------------------
sid = f"S-TOP2-{tag}"
r = post({
    "session_id": sid, "seq": 1, "type": "SESSION_START",
    "ts": "2026-12-10T22:00:00+06:00", "received_at": "2026-12-10T22:00:00+06:00",
    "config": {
        "night_start": "2026-12-10T22:00:00+06:00", "night_end": "2026-12-11T04:00:00+06:00",
        "hold_capacity_per_hour": 5, "gap_timeout_ms": 2500,
        "accounts": [{"account_id": "A-2", "customer_id": "C-2", "balance": 15000}],
        "rules": {
            "version": "R-TOP2",
            "default": {"decision": "APPROVE", "reason": "NONE"},
            "rules": [
                {
                    "id": "R-EXC-SUM", "priority": 1, "enabled": True,
                    "text": "If the total amount of earlier outgoing payments (transfers, MFS cash-outs, card payments or bill payments) of the same account in the last 30 minutes, where the current event does not count, is 10000 or more, decline it as mule activity, and don't check any further rules."
                }
            ]
        }
    }
})
assert r.status_code == 200, f"T2 start: {r.text}"

# seq 2: 8000 at 22:05 -> APPROVE (earlier sum = 0, balance -> 7000)
r2 = post({"session_id": sid, "seq": 2, "type": "BILL_PAY", "ts": "2026-12-10T22:05:00+06:00", "received_at": "2026-12-10T22:05:00+06:00", "customer": cust("C-2"), "account_id": "A-2", "amount": 8000, "biller_category": "GAS"})
assert r2.json()["decision"] == "APPROVE" and r2.json()["balance_after"] == 7000, f"T2 seq2: {r2.text}"

# seq 3: 5000 at 22:10 -> earlier sum is 8000 (< 10000, even though inclusive would be 13000!) -> must APPROVE (balance -> 2000)
r3 = post({"session_id": sid, "seq": 3, "type": "BILL_PAY", "ts": "2026-12-10T22:10:00+06:00", "received_at": "2026-12-10T22:10:00+06:00", "customer": cust("C-2"), "account_id": "A-2", "amount": 5000, "biller_category": "GAS"})
assert r3.json()["decision"] == "APPROVE" and r3.json()["balance_after"] == 2000, f"T2 seq3 exclusive check failed: {r3.text}"

# seq 4: 9000 at 22:15 -> balance is only 2000 -> DECLINE (INSUFFICIENT_FUNDS); balance stays 2000
r4 = post({"session_id": sid, "seq": 4, "type": "BILL_PAY", "ts": "2026-12-10T22:15:00+06:00", "received_at": "2026-12-10T22:15:00+06:00", "customer": cust("C-2"), "account_id": "A-2", "amount": 9000, "biller_category": "GAS"})
assert r4.json()["decision"] == "DECLINE" and r4.json()["reason_codes"] == ["INSUFFICIENT_FUNDS"] and r4.json()["balance_after"] == 2000, f"T2 seq4: {r4.text}"

# seq 5: 1000 at 22:20 -> earlier approved outgoing sum is 8000+5000 = 13000 (>= 10000) -> DECLINE via R-EXC-SUM
r5 = post({"session_id": sid, "seq": 5, "type": "BILL_PAY", "ts": "2026-12-10T22:20:00+06:00", "received_at": "2026-12-10T22:20:00+06:00", "customer": cust("C-2"), "account_id": "A-2", "amount": 1000, "biller_category": "GAS"})
assert r5.json()["decision"] == "DECLINE" and "R-EXC-SUM" in r5.json()["matched_rules"], f"T2 seq5: {r5.text}"
print("[PASS] TOP 2. Exclusive window (f.out_sum_30m) + declined balance preservation")

# ------------------------------------------------------------------
# TOP 3: Nested Negation ("not" + "any") + Rule Priority Ordering
# ------------------------------------------------------------------
sid = f"S-TOP3-{tag}"
r = post({
    "session_id": sid, "seq": 1, "type": "SESSION_START",
    "ts": "2026-12-10T22:00:00+06:00", "received_at": "2026-12-10T22:00:00+06:00",
    "config": {
        "night_start": "2026-12-10T22:00:00+06:00", "night_end": "2026-12-11T04:00:00+06:00",
        "hold_capacity_per_hour": 5, "gap_timeout_ms": 2500,
        "accounts": [{"account_id": "A-3", "customer_id": "C-3", "balance": 100000}],
        "rules": {
            "version": "R-TOP3",
            "default": {"decision": "APPROVE", "reason": "NONE"},
            "rules": [
                {
                    "id": "R-LOW-PRIO", "priority": 50, "enabled": True,
                    "text": "If the amount is 2000 or more, hold it for the analysts as dormant reactivation, and keep checking the rest."
                },
                {
                    "id": "R-HIGH-PRIO-NOT", "priority": 5, "enabled": True,
                    "text": "If it is not true that the event geo equals the customer's home geo, decline it as account takeover, and don't check any further rules."
                },
            ]
        }
    }
})
assert r.status_code == 200, f"T3 start: {r.text}"

# geo="Khulna" != home_geo="Dhaka" -> R-HIGH-PRIO-NOT (priority 5) must run BEFORE R-LOW-PRIO (priority 50) and stop=true
r2 = post({
    "session_id": sid, "seq": 2, "type": "BILL_PAY",
    "ts": "2026-12-10T22:05:00+06:00", "received_at": "2026-12-10T22:05:00+06:00",
    "customer": cust("C-3", home="Dhaka"), "account_id": "A-3", "amount": 5000,
    "biller_category": "GAS", "geo": "Khulna"
})
got2 = r2.json()
assert got2["decision"] == "DECLINE" and got2["matched_rules"] == ["R-HIGH-PRIO-NOT"], f"T3 priority/not check failed: {got2}"
print("[PASS] TOP 3. Nested negation ('not') + priority ordering + early stop")

print("\nALL TOP-NOTCH EDGE CASES PASSED!")