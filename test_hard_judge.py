import sys
import time
from concurrent.futures import ThreadPoolExecutor
import httpx

LIVE_URL = sys.argv[1].rstrip("/") if len(sys.argv) > 1 else "https://ruet-hackathon-2k27.onrender.com"
client = httpx.Client(base_url=LIVE_URL, timeout=35.0, trust_env=False)
tag = str(int(time.time()))


def post(ev):
    return client.post("/decide", json=ev)


def cust(cid="C-113", seg="GENERAL", age="26-35", avg=20000, home="Dhaka"):
    return {
        "id": cid, "segment": seg, "age_band": age,
        "account_age_days": 500, "last_active_days": 1,
        "avg_monthly_out": avg, "home_geo": home,
    }


def start_session(sid, balance=10000, cap=5, gap_ms=1500, rules=None, extra_accounts=None):
    accts = [{"account_id": "A-113", "customer_id": "C-113", "balance": balance}]
    if extra_accounts:
        accts.extend(extra_accounts)
    r = post({
        "session_id": sid, "seq": 1, "type": "SESSION_START",
        "ts": "2026-12-10T22:00:00+06:00", "received_at": "2026-12-10T22:00:00+06:00",
        "config": {
            "night_start": "2026-12-10T22:00:00+06:00",
            "night_end": "2026-12-11T04:00:00+06:00",
            "hold_capacity_per_hour": cap,
            "gap_timeout_ms": gap_ms,
            "accounts": accts,
            "rules": rules or {"version": "V-HARD", "default": {"decision": "APPROVE", "reason": "NONE"}, "rules": []},
        },
    })
    assert r.status_code == 200, f"Start failed for {sid}: {r.text}"


print(f"Running Hard-Judge Audit against: {LIVE_URL}\n")

# ------------------------------------------------------------------
# HJ 1: Exact balance boundary (== balance vs +1), frozen vs insufficient, credit on frozen
# ------------------------------------------------------------------
sid1 = f"S-HJ1-{tag}"
rules_hj1 = {
    "version": "V-HJ1",
    "default": {"decision": "APPROVE", "reason": "NONE"},
    "rules": [
        {
            "id": "R-FREEZE-BIG", "priority": 1, "enabled": True,
            "text": "If the amount is 7000 or more, decline it as mule activity, freeze the account, and don't check any further rules."
        }
    ],
}
start_session(sid1, balance=10000, cap=5, gap_ms=1500, rules=rules_hj1)

# seq 2: balance + 1 (10001) -> DECLINE INSUFFICIENT_FUNDS, no freeze, balance stays 10000
r = post({"session_id": sid1, "seq": 2, "type": "BILL_PAY", "ts": "2026-12-10T22:01:00+06:00", "received_at": "2026-12-10T22:01:00+06:00", "customer": cust(), "account_id": "A-113", "amount": 10001, "biller_category": "GAS"})
d = r.json()
assert r.status_code == 200 and d["decision"] == "DECLINE" and d["reason_codes"] == ["INSUFFICIENT_FUNDS"] and d["matched_rules"] == [] and d["actions"] == [] and d["balance_after"] == 10000, f"HJ1 seq2: {d}"

# seq 3: exact balance (10000) -> triggers R-FREEZE-BIG -> DECLINE + FREEZE, balance stays 10000
r = post({"session_id": sid1, "seq": 3, "type": "BILL_PAY", "ts": "2026-12-10T22:02:00+06:00", "received_at": "2026-12-10T22:02:00+06:00", "customer": cust(), "account_id": "A-113", "amount": 10000, "biller_category": "GAS"})
d = r.json()
assert r.status_code == 200 and d["decision"] == "DECLINE" and {"type": "FREEZE", "account_id": "A-113"} in d["actions"] and d["balance_after"] == 10000, f"HJ1 seq3: {d}"

# seq 4: account is FROZEN and amount (20000) > balance (10000) -> step order must return ACCOUNT_FROZEN (not INSUFFICIENT_FUNDS)
r = post({"session_id": sid1, "seq": 4, "type": "BILL_PAY", "ts": "2026-12-10T22:03:00+06:00", "received_at": "2026-12-10T22:03:00+06:00", "customer": cust(), "account_id": "A-113", "amount": 20000, "biller_category": "GAS"})
d = r.json()
assert r.status_code == 200 and d["decision"] == "DECLINE" and d["reason_codes"] == ["ACCOUNT_FROZEN"] and d["matched_rules"] == [], f"HJ1 seq4 frozen priority: {d}"

# seq 5: SALARY_CREDIT on FROZEN account -> must still APPROVE and add balance (10000 + 5000 = 15000)
r = post({"session_id": sid1, "seq": 5, "type": "SALARY_CREDIT", "ts": "2026-12-10T22:04:00+06:00", "received_at": "2026-12-10T22:04:00+06:00", "customer": cust(), "account_id": "A-113", "amount": 5000, "source": "EMPLOYER"})
d = r.json()
assert r.status_code == 200 and d["decision"] == "APPROVE" and d["reason_codes"] == ["NONE"] and d["balance_after"] == 15000, f"HJ1 seq5 credit on frozen: {d}"

# seq 6: small money-out (500) on FROZEN account (even with balance 15000) -> still ACCOUNT_FROZEN
r = post({"session_id": sid1, "seq": 6, "type": "BILL_PAY", "ts": "2026-12-10T22:05:00+06:00", "received_at": "2026-12-10T22:05:00+06:00", "customer": cust(), "account_id": "A-113", "amount": 500, "biller_category": "GAS"})
d = r.json()
assert r.status_code == 200 and d["decision"] == "DECLINE" and d["reason_codes"] == ["ACCOUNT_FROZEN"] and d["balance_after"] == 15000, f"HJ1 seq6 still frozen: {d}"
print("[PASS] HJ 1. Exact balance boundary, ACCOUNT_FROZEN vs INSUFFICIENT_FUNDS, incoming credit on frozen")

# ------------------------------------------------------------------
# HJ 2: Duplicate race + Verdict edge cases (non-HOLD, duplicate verdict, future ref_seq)
# ------------------------------------------------------------------
sid2 = f"S-HJ2-{tag}"
rules_hj2 = {
    "version": "V-HJ2",
    "default": {"decision": "APPROVE", "reason": "NONE"},
    "rules": [
        {
            "id": "R-HOLD-5K", "priority": 1, "enabled": True,
            "text": "If the amount is 5000 or more, hold it for the analysts as dormant reactivation, and don't check any further rules."
        }
    ],
}
start_session(sid2, balance=20000, cap=5, gap_ms=2000, rules=rules_hj2)

# seq 2: 6000 -> HOLD (balance 20000 -> 14000)
r = post({"session_id": sid2, "seq": 2, "type": "BILL_PAY", "ts": "2026-12-10T22:01:00+06:00", "received_at": "2026-12-10T22:01:00+06:00", "customer": cust(), "account_id": "A-113", "amount": 6000, "biller_category": "GAS"})
assert r.json()["decision"] == "HOLD" and r.json()["balance_after"] == 14000

# seq 3: 1000 -> APPROVE (balance 14000 -> 13000)
r = post({"session_id": sid2, "seq": 3, "type": "BILL_PAY", "ts": "2026-12-10T22:02:00+06:00", "received_at": "2026-12-10T22:02:00+06:00", "customer": cust(), "account_id": "A-113", "amount": 1000, "biller_category": "GAS"})
assert r.json()["decision"] == "APPROVE" and r.json()["balance_after"] == 13000

# seq 4: verdict on non-HOLD seq 3 -> ACK with no balance change
r = post({"session_id": sid2, "seq": 4, "type": "ANALYST_VERDICT", "ts": "2026-12-10T22:03:00+06:00", "received_at": "2026-12-10T22:03:00+06:00", "ref_seq": 3, "verdict": "FRAUD"})
assert r.status_code == 200 and r.json()["decision"] == "ACK"

# seq 5: verdict on future seq 99 -> ACK with no crash
r = post({"session_id": sid2, "seq": 5, "type": "ANALYST_VERDICT", "ts": "2026-12-10T22:04:00+06:00", "received_at": "2026-12-10T22:04:00+06:00", "ref_seq": 99, "verdict": "LEGIT"})
assert r.status_code == 200 and r.json()["decision"] == "ACK"

# seq 6: race of identical seq 6 (amount 2000 -> APPROVE, balance 13000 -> 11000 once)
ev_race = {"session_id": sid2, "seq": 6, "type": "BILL_PAY", "ts": "2026-12-10T22:05:00+06:00", "received_at": "2026-12-10T22:05:00+06:00", "customer": cust(), "account_id": "A-113", "amount": 2000, "biller_category": "GAS"}
with ThreadPoolExecutor(max_workers=2) as ex:
    ra, rb = list(ex.map(lambda _: post(ev_race), range(2)))
assert ra.status_code == 200 and rb.status_code == 200 and ra.json() == rb.json() and ra.json()["balance_after"] == 11000, f"HJ2 race failed: {ra.text} | {rb.text}"

# seq 7: FRAUD verdict on held seq 2 -> refunds 6000 (11000 -> 17000)
r = post({"session_id": sid2, "seq": 7, "type": "ANALYST_VERDICT", "ts": "2026-12-10T22:06:00+06:00", "received_at": "2026-12-10T22:06:00+06:00", "ref_seq": 2, "verdict": "FRAUD"})
assert r.status_code == 200 and r.json()["decision"] == "ACK"

# seq 8: check balance is 17000 via 1000 bill pay -> 16000
r = post({"session_id": sid2, "seq": 8, "type": "BILL_PAY", "ts": "2026-12-10T22:07:00+06:00", "received_at": "2026-12-10T22:07:00+06:00", "customer": cust(), "account_id": "A-113", "amount": 1000, "biller_category": "GAS"})
assert r.status_code == 200 and r.json()["balance_after"] == 16000, f"HJ2 refund check failed: {r.text}"
print("[PASS] HJ 2. Verdict edge cases + duplicate race idempotency")

# ------------------------------------------------------------------
# HJ 3: Hold capacity = 0 + Cross-session isolation (A-113 / C-113)
# ------------------------------------------------------------------
sid3 = f"S-HJ3-{tag}"
start_session(sid3, balance=50000, cap=0, gap_ms=2000, rules=rules_hj2)

# With cap=0, first HOLD-matching event must become APPROVE + HOLD_CAPACITY_EXCEEDED and keep R-HOLD-5K in matched_rules
r = post({"session_id": sid3, "seq": 2, "type": "BILL_PAY", "ts": "2026-12-10T22:01:00+06:00", "received_at": "2026-12-10T22:01:00+06:00", "customer": cust(), "account_id": "A-113", "amount": 5000, "biller_category": "GAS"})
d = r.json()
assert r.status_code == 200 and d["decision"] == "APPROVE" and d["reason_codes"] == ["HOLD_CAPACITY_EXCEEDED"] and "R-HOLD-5K" in d["matched_rules"] and d["balance_after"] == 45000, f"HJ3 cap=0: {d}"

# Cross-session check: sid1 froze A-113, sid3 has same A-113/C-113 and must NOT be frozen
r = post({"session_id": sid3, "seq": 3, "type": "BILL_PAY", "ts": "2026-12-10T22:02:00+06:00", "received_at": "2026-12-10T22:02:00+06:00", "customer": cust(), "account_id": "A-113", "amount": 1000, "biller_category": "GAS"})
d = r.json()
assert r.status_code == 200 and d["decision"] == "APPROVE" and d["balance_after"] == 44000, f"HJ3 session isolation failed: {d}"
print("[PASS] HJ 3. Hold capacity=0 + cross-session state isolation")

# ------------------------------------------------------------------
# HJ 4: Parallel gaps (seq 3 and 5 both missing, seq 2, 4, 6, 7 sent)
# ------------------------------------------------------------------
sid4 = f"S-HJ4-{tag}"
start_session(sid4, balance=50000, cap=20, gap_ms=1200)

def send_gap_ev(seq):
    return seq, post({"session_id": sid4, "seq": seq, "type": "BILL_PAY", "ts": f"2026-12-10T22:01:{seq:02d}+06:00", "received_at": "2026-12-10T22:01:59+06:00", "customer": cust(), "account_id": "A-113", "amount": 100, "biller_category": "GAS"})

t0 = time.time()
with ThreadPoolExecutor(max_workers=4) as ex:
    g_res = dict(ex.map(send_gap_ev, [2, 4, 6, 7]))
elapsed = time.time() - t0

for s in [2, 4, 6, 7]:
    assert g_res[s].status_code == 200 and g_res[s].json()["decision"] == "APPROVE", f"HJ4 seq {s}: {g_res[s].text}"
assert elapsed < 7.5, f"HJ4 took too long ({elapsed:.2f}s) - possible serial gap wait!"
print(f"[PASS] HJ 4. Multiple parallel gaps resolved cleanly in {elapsed:.2f}s")

print("\nHARD-JUDGE AUDIT PASSED!")