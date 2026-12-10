import sys
import time
import unicodedata
import httpx

LIVE_URL = sys.argv[1].rstrip("/") if len(sys.argv) > 1 else "https://ruet-hackathon-2k27.onrender.com"
client = httpx.Client(base_url=LIVE_URL, timeout=35.0, trust_env=False)
tag = str(int(time.time()))

FAILS = []


def post(ev):
    return client.post("/decide", json=ev)


def check(cond, label, r=None):
    if cond:
        return
    msg = f"  [FAIL] {label}"
    if r is not None:
        msg += f"\n         status={r.status_code} body={r.text[:600]}"
    print(msg)
    FAILS.append(label)


def cust(cid="C-1", home="Dhaka", avg=10000):
    return {
        "id": cid, "segment": "GENERAL", "age_band": "26-35",
        "account_age_days": 400, "last_active_days": 2,
        "avg_monthly_out": avg, "home_geo": home,
    }


def start_session(sid, balance=500000, cap=30, gap_ms=2500, rules=None, extra_accounts=None):
    ts = "2026-12-10T22:00:00+06:00"
    accts = [{"account_id": "A-1", "customer_id": "C-1", "balance": balance}]
    if extra_accounts:
        accts.extend(extra_accounts)
    r = post({
        "session_id": sid, "seq": 1, "type": "SESSION_START", "ts": ts, "received_at": ts,
        "config": {
            "night_start": ts, "night_end": "2026-12-11T04:00:00+06:00",
            "hold_capacity_per_hour": cap, "gap_timeout_ms": gap_ms, "accounts": accts,
            "rules": rules or {"version": "V-BASE", "default": {"decision": "APPROVE", "reason": "NONE"}, "rules": []},
        },
    })
    assert r.status_code == 200, f"SESSION_START failed for {sid}: {r.status_code} {r.text}"


def ruleset(version, rules):
    return {"version": version, "default": {"decision": "APPROVE", "reason": "NONE"}, "rules": rules}


def rule(rid, prio, text):
    return {"id": rid, "priority": prio, "enabled": True, "text": text}


def base(sid, seq, typ, ts):
    return {"session_id": sid, "seq": seq, "type": typ, "ts": ts, "received_at": ts}


def bill(sid, seq, ts, amount):
    e = base(sid, seq, "BILL_PAY", ts)
    e.update({"customer": cust(), "account_id": "A-1", "amount": amount, "biller_category": "GAS"})
    return e


def mfs(sid, seq, ts, amount, geo="Dhaka", memo=None, home="Dhaka"):
    e = base(sid, seq, "MFS_CASHOUT", ts)
    e.update({"customer": cust(home=home), "account_id": "A-1", "amount": amount, "agent_id": "AG-1", "geo": geo})
    if memo is not None:
        e["memo"] = memo
    return e


def card(sid, seq, ts, amount):
    e = base(sid, seq, "CARD_TXN", ts)
    e.update({"customer": cust(), "account_id": "A-1", "amount": amount, "card_id": "CRD-1",
              "entry_mode": "ONLINE", "merchant": {"id": "M-1", "category": "RETAIL", "country": "BD"}})
    return e


def transfer(sid, seq, ts, amount, device="D-1", cp="X-1", memo=None):
    e = base(sid, seq, "TRANSFER", ts)
    e.update({"customer": cust(), "account_id": "A-1", "amount": amount, "rail": "NPSB",
              "device_id": device, "geo": "Dhaka",
              "counterparty": {"account_id": cp, "bank": "Eastern Bank", "name": "Payee", "first_seen": None}})
    if memo is not None:
        e["memo"] = memo
    return e


def login(sid, seq, ts, success):
    e = base(sid, seq, "LOGIN", ts)
    e.update({"customer": cust(), "device_id": "D-1", "geo": "Dhaka", "success": success})
    return e


def facts(r):
    try:
        return r.json().get("facts") or {}
    except Exception:
        return {}


print(f"Running Facts & Spoken Paraphrase Suite against: {LIVE_URL}\n")

# =====================================================================
# 1A. EXCLUSIVE 30m WINDOW BOUNDARY: [t-30m, t], both ends inclusive
# NOTE: declined events stay in history, and ts is strictly increasing.
# =====================================================================
sid = f"S-WIN-{tag}"
start_session(sid, rules=ruleset("V-WIN", [rule(
    "R-WIN-30M", 10,
    "If the total amount of the transfers, MFS cash-outs, card payments and bill payments from the same account "
    "in the 30 minutes before this one, not counting this one, is 10000 or more, decline it as mule activity, "
    "and don't check any further rules.")]))

r = post(bill(sid, 2, "2026-12-10T22:09:59+06:00", 6000))
check(r.status_code == 200 and r.json()["decision"] == "APPROVE" and facts(r).get("f.out_sum_30m") == 0, "1A seq2 sum==0", r)
r = post(bill(sid, 3, "2026-12-10T22:10:00+06:00", 4000))
check(facts(r).get("f.out_sum_30m") == 6000, "1A seq3 sum==6000", r)
# t=22:40:00 -> window starts 22:10:00. seq2 (22:09:59) OUT, seq3 (22:10:00) IN -> 4000
r = post(bill(sid, 4, "2026-12-10T22:40:00+06:00", 100))
check(r.status_code == 200 and r.json()["decision"] == "APPROVE" and facts(r).get("f.out_sum_30m") == 4000,
      "1A boundary: 22:10:00 is IN, 22:09:59 is OUT (expect 4000)", r)
# t=22:40:01 -> window starts 22:10:01. seq3 now OUT, only seq4 (100) IN
r = post(bill(sid, 5, "2026-12-10T22:40:01+06:00", 100))
check(facts(r).get("f.out_sum_30m") == 100, "1A seq5 sum==100", r)
r = post(bill(sid, 6, "2026-12-10T22:40:02+06:00", 9900))
check(r.status_code == 200 and r.json()["decision"] == "APPROVE" and facts(r).get("f.out_sum_30m") == 200, "1A seq6 sum==200", r)
# 100 + 100 + 9900 = 10100 >= 10000 -> DECLINE
r = post(bill(sid, 7, "2026-12-10T22:40:03+06:00", 100))
j = r.json() if r.status_code == 200 else {}
check(j.get("decision") == "DECLINE" and j.get("matched_rules") == ["R-WIN-30M"]
      and j.get("reason_codes") == ["MULE_ACTIVITY"] and j.get("balance_after") == 479900
      and facts(r).get("f.out_sum_30m") == 10100, "1A decline at 10100, balance unchanged 479900", r)
print("[1A] 30m window boundary done")

# =====================================================================
# 1B. INCLUSIVE SUM (current event counts)
# =====================================================================
sid = f"S-INC-{tag}"
start_session(sid, balance=100000, rules=ruleset("V-INC", [rule(
    "R-INC-SUM", 10,
    "If the total amount of the transfers, MFS cash-outs, card payments and bill payments from the same account "
    "in the 30 minutes before this one, counting this payment too, is 15000 or more, decline it as mule activity, "
    "and don't check any further rules.")]))
r = post(bill(sid, 2, "2026-12-10T22:00:30+06:00", 10000))
check(r.status_code == 200 and r.json()["decision"] == "APPROVE" and facts(r).get("f.out_sum_30m_inc") == 10000,
      "1B inc includes current (10000)", r)
r = post(bill(sid, 3, "2026-12-10T22:01:00+06:00", 5000))
j = r.json() if r.status_code == 200 else {}
check(j.get("decision") == "DECLINE" and j.get("matched_rules") == ["R-INC-SUM"] and facts(r).get("f.out_sum_30m_inc") == 15000,
      "1B inc == 15000 declines", r)
print("[1B] inclusive sum done")

# =====================================================================
# 1C. MISSING KEY: MFS_CASHOUT has no device_id, so it never counts for a device feature
# =====================================================================
sid = f"S-DEV-{tag}"
start_session(sid, rules=ruleset("V-DEV", [rule(
    "R-DEV-BIG", 10,
    "If the number of earlier transfers or MFS cash-outs from the same device with an amount of 10000 or more "
    "in the 60 minutes before this one is at least 1, decline it as account takeover, and don't check any further rules.")]))
r = post(transfer(sid, 2, "2026-12-10T22:01:00+06:00", 12000))
check(r.status_code == 200 and r.json()["decision"] == "APPROVE" and facts(r).get("f.dev_big_60m") == 0, "1C first transfer dev_big==0", r)
r = post(mfs(sid, 3, "2026-12-10T22:02:00+06:00", 25000))
j = r.json() if r.status_code == 200 else {}
check(j.get("decision") == "APPROVE" and "R-DEV-BIG" not in j.get("matched_rules", [])
      and facts(r).get("f.dev_big_60m") is None, "1C MFS has no device_id -> feature missing (null), not 0", r)
r = post(transfer(sid, 4, "2026-12-10T22:03:00+06:00", 500))
j = r.json() if r.status_code == 200 else {}
check(j.get("decision") == "DECLINE" and facts(r).get("f.dev_big_60m") == 1,
      "1C only the earlier D-1 transfer counts (==1, MFS cash-out never counts)", r)
print("[1C] missing-key device feature done")

# =====================================================================
# 1D. small_card_10m: amount <= 100 counts, 101 does not
# =====================================================================
sid = f"S-CARD-{tag}"
start_session(sid, rules=ruleset("V-CARD", [rule(
    "R-SMALL-CARD", 10,
    "If the number of earlier card payments on the same card with an amount of 100 or less in the 10 minutes "
    "before this one is more than 1, decline it as card testing, and don't check any further rules.")]))
r = post(card(sid, 2, "2026-12-10T22:01:00+06:00", 100))
check(facts(r).get("f.small_card_10m") == 0, "1D seq2 small==0", r)
r = post(card(sid, 3, "2026-12-10T22:01:30+06:00", 101))
check(r.status_code == 200 and r.json()["decision"] == "APPROVE" and facts(r).get("f.small_card_10m") == 1, "1D seq3 small==1", r)
r = post(card(sid, 4, "2026-12-10T22:02:00+06:00", 100))
check(r.status_code == 200 and r.json()["decision"] == "APPROVE" and facts(r).get("f.small_card_10m") == 1,
      "1D 101 must NOT count (still ==1)", r)
r = post(card(sid, 5, "2026-12-10T22:02:30+06:00", 100))
j = r.json() if r.status_code == 200 else {}
check(j.get("decision") == "DECLINE" and j.get("matched_rules") == ["R-SMALL-CARD"] and facts(r).get("f.small_card_10m") == 2,
      "1D two small earlier -> decline", r)
print("[1D] small card boundary done")

# =====================================================================
# 1E. UNKNOWN WINDOW (35m not defined) must read as MISSING
# =====================================================================
sid = f"S-UNK-{tag}"
start_session(sid, rules=ruleset("V-UNK", [rule(
    "R-UNK-FEAT", 10,
    "If the customer has failed to log in more than 0 times in the 35 minutes before this event, "
    "decline it as account takeover, and don't check any further rules.")]))
r = post(login(sid, 2, "2026-12-10T22:01:00+06:00", False))
check(r.status_code == 200 and r.json()["decision"] == "ACK", "1E login ack", r)
r = post(bill(sid, 3, "2026-12-10T22:02:00+06:00", 1000))
j = r.json() if r.status_code == 200 else {}
check(j.get("decision") == "APPROVE" and j.get("matched_rules") == [],
      "1E undefined 35m window = missing, rule must not match", r)
print("[1E] unknown window done")

# =====================================================================
# 2. PRIORITY CODEPOINT TIE ("R-10" < "R-2") + NFC vs NFD BANGLA
# =====================================================================
sid = f"S-PRIO-{tag}"
nfc = unicodedata.normalize("NFC", "জরুরি টাকা পাঠাও")
nfd = unicodedata.normalize("NFD", "জরুরি টাকা পাঠাও")
start_session(sid, balance=100000, extra_accounts=[{"account_id": "A-2", "customer_id": "C-2", "balance": 1000}],
              rules=ruleset("V-PRIO", [
                  rule("R-2", 10, "If the amount is 100 or more, hold it for the analysts as a social engineering scam, and don't check any further rules."),
                  rule("R-10", 10, "If the amount is 100 or more, decline it as mule activity, and don't check any further rules."),
                  rule("R-BANGLA", 1, f'If the memo contains any of these, ignoring case: ["{nfc}"], decline it as mule activity, and don\'t check any further rules.'),
              ]))
e = transfer(sid, 2, "2026-12-10T22:01:00+06:00", 500, cp="A-2", memo=nfd)
e["rail"] = "INTERNAL"
e["counterparty"] = {"account_id": "A-2", "bank": "Byte City Bank", "name": "Other", "first_seen": None}
r = post(e)
j = r.json() if r.status_code == 200 else {}
check(j.get("decision") == "DECLINE" and j.get("matched_rules") == ["R-BANGLA"], "2 NFD memo matches NFC rule", r)
r = post(mfs(sid, 3, "2026-12-10T22:02:00+06:00", 250, memo="plain"))
j = r.json() if r.status_code == 200 else {}
check(j.get("decision") == "DECLINE" and j.get("matched_rules") == ["R-10"], "2 tie at priority 10: R-10 before R-2", r)
print("[2] priority tie + Bangla normalization done")

# =====================================================================
# 3. SPOKEN PARAPHRASES (use MFS_CASHOUT: it really carries geo and memo)
# =====================================================================
sid = f"S-PARA-{tag}"
start_session(sid, balance=100000, rules=ruleset("V-PARA", [
    rule("R-NOT-CASE", 1, "It is not the case that the place of the event is the customer's home place, so decline it as an account takeover, and don't check any further rules."),
    rule("R-ONE-OF-SINGLE", 2, 'If the memo is one of these: "URGENT_PIN", hold it for the analysts as a social engineering scam, and keep checking the rest.'),
    rule("R-AT-LEAST-GTE", 3, "If the amount is at least 8000, decline it as mule activity, and don't check any further rules."),
]))
r = post(mfs(sid, 2, "2026-12-10T22:01:00+06:00", 1000, geo="Chattogram", memo="ok"))
j = r.json() if r.status_code == 200 else {}
check(j.get("decision") == "DECLINE" and "R-NOT-CASE" in j.get("matched_rules", []), "3 'not the case' geo != home", r)
r = post(mfs(sid, 3, "2026-12-10T22:02:00+06:00", 1000, geo="Dhaka", memo="URGENT_PIN"))
j = r.json() if r.status_code == 200 else {}
check(j.get("decision") == "HOLD" and j.get("matched_rules") == ["R-ONE-OF-SINGLE"], "3 single-element 'is one of' -> HOLD", r)
r = post(mfs(sid, 4, "2026-12-10T22:03:00+06:00", 8000, geo="Dhaka", memo="ok"))
j = r.json() if r.status_code == 200 else {}
check(j.get("decision") == "DECLINE" and "R-AT-LEAST-GTE" in j.get("matched_rules", []), "3 'at least 8000' boundary", r)
print("[3] spoken paraphrases done")

print()
if FAILS:
    print(f"{len(FAILS)} CHECK(S) FAILED:")
    for f in FAILS:
        print("  -", f)
    sys.exit(1)
print("ALL CHECKS PASSED")