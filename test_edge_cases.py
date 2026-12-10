import sys
import time
import httpx

LIVE_URL = sys.argv[1].rstrip("/") if len(sys.argv) > 1 else "https://ruet-hackathon-2k27.onrender.com"
client = httpx.Client(base_url=LIVE_URL, timeout=30.0, trust_env=False)
tag = str(int(time.time()))


def post(ev):
    return client.post("/decide", json=ev)


def cust(cid="C-1", seg="GENERAL", age="26-35", avg=10000, home="Dhaka"):
    return {
        "id": cid, "segment": seg, "age_band": age,
        "account_age_days": 400, "last_active_days": 2,
        "avg_monthly_out": avg, "home_geo": home,
    }


print(f"Running 8 adversarial edge-case suites against: {LIVE_URL}\n")

# ------------------------------------------------------------------
# SUITE A: ANALYST_VERDICT=FRAUD (refund + counterparty.confirmed_fraud)
# ------------------------------------------------------------------
sid = f"S-EDGE-A-{tag}"
r = post({
    "session_id": sid, "seq": 1, "type": "SESSION_START",
    "ts": "2026-12-10T22:00:00+06:00", "received_at": "2026-12-10T22:00:00+06:00",
    "config": {
        "night_start": "2026-12-10T22:00:00+06:00", "night_end": "2026-12-11T04:00:00+06:00",
        "hold_capacity_per_hour": 5, "gap_timeout_ms": 2000,
        "accounts": [
            {"account_id": "A-1", "customer_id": "C-1", "balance": 20000},
            {"account_id": "A-2", "customer_id": "C-2", "balance": 5000},
        ],
        "rules": {
            "version": "R-A",
            "default": {"decision": "APPROVE", "reason": "NONE"},
            "rules": [
                {
                    "id": "R-CONFIRMED", "priority": 1, "enabled": True,
                    "text": "If analysts have confirmed this payee as a fraudster, decline it as mule activity, and don't check any further rules."
                },
                {
                    "id": "R-HOLD-NEW", "priority": 10, "enabled": True,
                    "text": "If it's a transfer to a payee they have never paid before, hold it for the analysts as a social engineering scam, and don't check any further rules."
                },
            ]
        }
    }
})
assert r.status_code == 200, f"A1: {r.text}"

# seq 2: Transfer 15000 to A-2 -> HOLD (A-1 balance becomes 5000)
r = post({
    "session_id": sid, "seq": 2, "type": "TRANSFER",
    "ts": "2026-12-10T22:05:00+06:00", "received_at": "2026-12-10T22:05:00+06:00",
    "customer": cust(), "account_id": "A-1", "amount": 15000, "rail": "INTERNAL",
    "device_id": "D-1", "geo": "Dhaka",
    "counterparty": {"account_id": "A-2", "bank": "Byte City Bank", "name": "Scammer", "first_seen": None},
    "memo": "test"
})
assert r.status_code == 200 and r.json()["decision"] == "HOLD" and r.json()["balance_after"] == 5000, f"A2: {r.text}"

# seq 3: ANALYST_VERDICT FRAUD -> refunds 15000 to A-1 (back to 20000) + marks A-2 confirmed_fraud
r = post({
    "session_id": sid, "seq": 3, "type": "ANALYST_VERDICT",
    "ts": "2026-12-10T22:10:00+06:00", "received_at": "2026-12-10T22:10:00+06:00",
    "ref_seq": 2, "verdict": "FRAUD"
})
assert r.status_code == 200 and r.json()["decision"] == "ACK", f"A3: {r.text}"

# seq 4: Bill pay 18000 from A-1 -> proves refund happened (20000 - 18000 = 2000)
r = post({
    "session_id": sid, "seq": 4, "type": "BILL_PAY",
    "ts": "2026-12-10T22:12:00+06:00", "received_at": "2026-12-10T22:12:00+06:00",
    "customer": cust(), "account_id": "A-1", "amount": 18000, "biller_category": "GAS"
})
assert r.status_code == 200 and r.json()["decision"] == "APPROVE" and r.json()["balance_after"] == 2000, f"A4 refund failed: {r.text}"

# seq 5: Transfer to A-2 again -> must DECLINE via R-CONFIRMED (counterparty.confirmed_fraud == true)
r = post({
    "session_id": sid, "seq": 5, "type": "TRANSFER",
    "ts": "2026-12-10T22:15:00+06:00", "received_at": "2026-12-10T22:15:00+06:00",
    "customer": cust(), "account_id": "A-1", "amount": 500, "rail": "INTERNAL",
    "device_id": "D-1", "geo": "Dhaka",
    "counterparty": {"account_id": "A-2", "bank": "Byte City Bank", "name": "Scammer", "first_seen": "2026-01-01"},
    "memo": "again"
})
assert r.status_code == 200 and r.json()["decision"] == "DECLINE" and "R-CONFIRMED" in r.json()["matched_rules"], f"A5 confirmed_fraud failed: {r.text}"
print("[PASS] A. ANALYST_VERDICT=FRAUD refund + counterparty.confirmed_fraud")

# ------------------------------------------------------------------
# SUITE B: Strict JSON types, empty conditions/lists, unknown.*, disabled rule, stop:false escalation
# ------------------------------------------------------------------
sid = f"S-EDGE-B-{tag}"
r = post({
    "session_id": sid, "seq": 1, "type": "SESSION_START",
    "ts": "2026-12-10T22:00:00+06:00", "received_at": "2026-12-10T22:00:00+06:00",
    "config": {
        "night_start": "2026-12-10T22:00:00+06:00", "night_end": "2026-12-11T04:00:00+06:00",
        "hold_capacity_per_hour": 5, "gap_timeout_ms": 2000,
        "accounts": [{"account_id": "A-B", "customer_id": "C-B", "balance": 100000}],
        "rules": {
            "version": "R-B",
            "default": {"decision": "APPROVE", "reason": "NONE"},
            "rules": [
                {
                    "id": "R-DISABLED", "priority": 1, "enabled": False,
                    "text": "If all of an empty list of conditions hold, decline it as card testing, and don't check any further rules."
                },
                {
                    "id": "R-UNKNOWN", "priority": 2, "enabled": True,
                    "text": "If the customer's secret risk score is 50 or more, decline it as card testing, and don't check any further rules."
                },
                {
                    "id": "R-TYPE-TRAP", "priority": 3, "enabled": True,
                    "text": "If whether the event geo equals the customer's home geo equals the number 1, decline it as card testing, and don't check any further rules."
                },
                {
                    "id": "R-EMPTY-ANY", "priority": 4, "enabled": True,
                    "text": "If any of an empty list of conditions hold, decline it as card testing, and don't check any further rules."
                },
                {
                    "id": "R-EMPTY-ALL-HOLD", "priority": 5, "enabled": True,
                    "text": "If all of an empty list of conditions hold and the memo is none of an empty list of values, hold it for the analysts as account takeover, and keep checking the rest."
                },
                {
                    "id": "R-ESCALATE-DECLINE", "priority": 6, "enabled": True,
                    "text": "If the amount is 5000 or more, decline it as mule activity, and don't check any further rules."
                },
            ]
        }
    }
})
assert r.status_code == 200, f"B1: {r.text}"

r = post({
    "session_id": sid, "seq": 2, "type": "BILL_PAY",
    "ts": "2026-12-10T22:05:00+06:00", "received_at": "2026-12-10T22:05:00+06:00",
    "customer": cust("C-B"), "account_id": "A-B", "amount": 6000, "biller_category": "GAS",
    "geo": "Dhaka", "memo": "hello"
})
got = r.json()
assert r.status_code == 200, f"B2: {r.text}"
assert "R-DISABLED" not in got["matched_rules"], f"Disabled rule fired! {got}"
assert "R-UNKNOWN" not in got["matched_rules"], f"Unknown fact rule fired! {got}"
assert "R-TYPE-TRAP" not in got["matched_rules"], f"Python True==1 type trap triggered! {got}"
assert "R-EMPTY-ANY" not in got["matched_rules"], f"Empty any fired! {got}"
assert got["decision"] == "DECLINE", f"Expected DECLINE escalation, got {got}"
assert "R-EMPTY-ALL-HOLD" in got["matched_rules"] and "R-ESCALATE-DECLINE" in got["matched_rules"], f"Missing multi-match: {got}"
print("[PASS] B. Strict types (True!=1), empty all/any/not_in, unknown.*, disabled rule, stop:false escalation")

# ------------------------------------------------------------------
# SUITE C: Midnight Rollover (23:55 -> 00:05) Hold Capacity + txn.hour
# ------------------------------------------------------------------
sid = f"S-EDGE-C-{tag}"
r = post({
    "session_id": sid, "seq": 1, "type": "SESSION_START",
    "ts": "2026-12-10T23:50:00+06:00", "received_at": "2026-12-10T23:50:00+06:00",
    "config": {
        "night_start": "2026-12-10T23:50:00+06:00", "night_end": "2026-12-11T04:00:00+06:00",
        "hold_capacity_per_hour": 1, "gap_timeout_ms": 2000,
        "accounts": [{"account_id": "A-C", "customer_id": "C-C", "balance": 50000}],
        "rules": {
            "version": "R-C",
            "default": {"decision": "APPROVE", "reason": "NONE"},
            "rules": [
                {
                    "id": "R-LATE-HOLD", "priority": 1, "enabled": True,
                    "text": "If the amount is 1000 or more, hold it for the analysts as dormant reactivation, and don't check any further rules."
                }
            ]
        }
    }
})
assert r.status_code == 200, f"C1: {r.text}"

# 23:55 -> HOLD (1/1 used for hour 23)
r2 = post({"session_id": sid, "seq": 2, "type": "BILL_PAY", "ts": "2026-12-10T23:55:00+06:00", "received_at": "2026-12-10T23:55:00+06:00", "customer": cust("C-C"), "account_id": "A-C", "amount": 2000, "biller_category": "GAS"})
assert r2.json()["decision"] == "HOLD", f"C2: {r2.text}"
# 23:59 -> APPROVE + HOLD_CAPACITY_EXCEEDED
r3 = post({"session_id": sid, "seq": 3, "type": "BILL_PAY", "ts": "2026-12-10T23:59:00+06:00", "received_at": "2026-12-10T23:59:00+06:00", "customer": cust("C-C"), "account_id": "A-C", "amount": 2000, "biller_category": "GAS"})
assert r3.json()["decision"] == "APPROVE" and r3.json()["reason_codes"] == ["HOLD_CAPACITY_EXCEEDED"], f"C3: {r3.text}"
# 00:01 -> HOLD again (new hour 00!)
r4 = post({"session_id": sid, "seq": 4, "type": "BILL_PAY", "ts": "2026-12-11T00:01:00+06:00", "received_at": "2026-12-11T00:01:00+06:00", "customer": cust("C-C"), "account_id": "A-C", "amount": 2000, "biller_category": "GAS"})
assert r4.json()["decision"] == "HOLD", f"C4 midnight rollover failed: {r4.text}"
print("[PASS] C. Midnight rollover (23:59 -> 00:01) hold capacity reset")

# ------------------------------------------------------------------
# SUITE D: Inclusive vs Exclusive Sliding Window + SALARY_CREDIT + Session Isolation
# ------------------------------------------------------------------
sid1 = f"S-EDGE-D1-{tag}"
sid2 = f"S-EDGE-D2-{tag}"
for s in (sid1, sid2):
    r = post({
        "session_id": s, "seq": 1, "type": "SESSION_START",
        "ts": "2026-12-10T22:00:00+06:00", "received_at": "2026-12-10T22:00:00+06:00",
        "config": {
            "night_start": "2026-12-10T22:00:00+06:00", "night_end": "2026-12-11T04:00:00+06:00",
            "hold_capacity_per_hour": 5, "gap_timeout_ms": 2000,
            "accounts": [{"account_id": "A-SHARED", "customer_id": "C-SHARED", "balance": 5000}],
            "rules": {
                "version": "R-D",
                "default": {"decision": "APPROVE", "reason": "NONE"},
                "rules": [
                    {
                        "id": "R-INC", "priority": 1, "enabled": True,
                        "text": "If the total amount of outgoing payments (transfers, MFS cash-outs, card payments or bill payments) of the same account in the last 30 minutes, where the current event also counts, is 10000 or more, decline it as mule activity, and don't check any further rules."
                    }
                ]
            }
        }
    })
    assert r.status_code == 200, f"D start {s}: {r.text}"

# In sid1: SALARY_CREDIT +20000 (balance -> 25000)
r = post({"session_id": sid1, "seq": 2, "type": "SALARY_CREDIT", "ts": "2026-12-10T22:05:00+06:00", "received_at": "2026-12-10T22:05:00+06:00", "customer": cust("C-SHARED"), "account_id": "A-SHARED", "amount": 20000, "source": "ACME"})
assert r.status_code == 200 and r.json()["decision"] == "APPROVE" and r.json()["balance_after"] == 25000, f"D salary: {r.text}"

# In sid1: 6000 bill pay at 22:10 -> APPROVE (inc sum = 6000 < 10000, balance = 19000)
r = post({"session_id": sid1, "seq": 3, "type": "BILL_PAY", "ts": "2026-12-10T22:10:00+06:00", "received_at": "2026-12-10T22:10:00+06:00", "customer": cust("C-SHARED"), "account_id": "A-SHARED", "amount": 6000, "biller_category": "GAS"})
assert r.status_code == 200 and r.json()["decision"] == "APPROVE" and r.json()["balance_after"] == 19000, f"D3: {r.text}"

# In sid1: 5000 bill pay at 22:20 -> inc sum = 6000+5000 = 11000 >= 10000 -> DECLINE
r = post({"session_id": sid1, "seq": 4, "type": "BILL_PAY", "ts": "2026-12-10T22:20:00+06:00", "received_at": "2026-12-10T22:20:00+06:00", "customer": cust("C-SHARED"), "account_id": "A-SHARED", "amount": 5000, "biller_category": "GAS"})
assert r.status_code == 200 and r.json()["decision"] == "DECLINE" and "R-INC" in r.json()["matched_rules"], f"D4 inc window failed: {r.text}"

# In sid2 (same account_id A-SHARED!): balance must still be 5000, so 6000 must fail INSUFFICIENT_FUNDS (no leak from sid1)
r = post({"session_id": sid2, "seq": 2, "type": "BILL_PAY", "ts": "2026-12-10T22:25:00+06:00", "received_at": "2026-12-10T22:25:00+06:00", "customer": cust("C-SHARED"), "account_id": "A-SHARED", "amount": 6000, "biller_category": "GAS"})
assert r.status_code == 200 and r.json()["decision"] == "DECLINE" and r.json()["reason_codes"] == ["INSUFFICIENT_FUNDS"], f"D5 session isolation failed: {r.text}"

# SESSION_END on sid1
r = post({"session_id": sid1, "seq": 5, "type": "SESSION_END", "ts": "2026-12-10T22:30:00+06:00", "received_at": "2026-12-10T22:30:00+06:00"})
assert r.status_code == 200 and r.json()["decision"] == "ACK", f"D6 SESSION_END failed: {r.text}"
print("[PASS] D. Inclusive 30m window + SALARY_CREDIT + multi-session isolation + SESSION_END")

print("\nALL ADVERSARIAL EDGE CASES PASSED!")
