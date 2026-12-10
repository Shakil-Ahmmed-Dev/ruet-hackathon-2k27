import re
from datetime import datetime
from typing import Any, Dict, Optional, Set, Tuple

VALID_TYPES = {
    "SESSION_START", "SESSION_END", "RULES_UPDATE",
    "LOGIN", "DEVICE_CHANGE", "SIM_SWAP", "PASSWORD_RESET",
    "BENEFICIARY_ADD", "TRANSFER", "MFS_CASHOUT", "CARD_TXN",
    "BILL_PAY", "SALARY_CREDIT", "REMITTANCE_IN", "ANALYST_VERDICT",
}

MONEY_TYPES = {"TRANSFER", "MFS_CASHOUT", "CARD_TXN", "BILL_PAY", "SALARY_CREDIT", "REMITTANCE_IN"}
VALID_RAILS = {"NPSB", "BEFTN", "RTGS", "INTERNAL"}
VALID_ENTRY_MODES = {"ONLINE", "POS"}
VALID_VERDICTS = {"FRAUD", "LEGIT"}
VALID_SEGMENTS = {"STUDENT", "SALARIED", "BUSINESS", "ELDERLY", "EXPAT_FAMILY", "GENERAL"}
VALID_AGE_BANDS = {"18-25", "26-35", "36-45", "46-59", "60+"}

TS_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+06:00$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def is_int(v: Any) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def is_str(v: Any) -> bool:
    return isinstance(v, str)


def is_bool(v: Any) -> bool:
    return isinstance(v, bool)


def valid_ts(v: Any) -> bool:
    if not is_str(v) or not TS_RE.match(v):
        return False
    try:
        datetime.fromisoformat(v)
        return True
    except ValueError:
        return False


def valid_date(v: Any) -> bool:
    if not is_str(v) or not DATE_RE.match(v):
        return False
    try:
        datetime.strptime(v, "%Y-%m-%d")
        return True
    except ValueError:
        return False


def _req(obj: Dict[str, Any], keys: Tuple[str, ...]) -> Optional[Tuple[int, str]]:
    for k in keys:
        if k not in obj or obj[k] is None:
            return (400, "MISSING_FIELD")
    return None


def _validate_customer(c: Any) -> Optional[Tuple[int, str]]:
    if not isinstance(c, dict):
        return (400, "INVALID_FIELD")
    err = _req(c, ("id", "segment", "age_band", "account_age_days", "last_active_days", "avg_monthly_out", "home_geo"))
    if err:
        return err
    if not is_str(c["id"]) or not is_str(c["home_geo"]):
        return (400, "INVALID_FIELD")
    if c["segment"] not in VALID_SEGMENTS or c["age_band"] not in VALID_AGE_BANDS:
        return (400, "INVALID_FIELD")
    if not (is_int(c["account_age_days"]) and c["account_age_days"] >= 0):
        return (400, "INVALID_FIELD")
    if not (is_int(c["last_active_days"]) and c["last_active_days"] >= 0):
        return (400, "INVALID_FIELD")
    if not (is_int(c["avg_monthly_out"]) and c["avg_monthly_out"] >= 0):
        return (400, "INVALID_FIELD")
    return None


def validate_event(
    data: Any,
    known_sessions: Set[str],
    session_accounts: Optional[Set[str]] = None,
) -> Optional[Tuple[int, str]]:
    if not isinstance(data, dict):
        return (400, "MALFORMED_JSON")

    err = _req(data, ("session_id", "seq", "type", "ts", "received_at"))
    if err:
        return err

    if not is_str(data["session_id"]) or not data["session_id"]:
        return (400, "INVALID_FIELD")
    if not is_int(data["seq"]) or data["seq"] < 1:
        return (400, "INVALID_FIELD")
    if not is_str(data["type"]):
        return (400, "INVALID_FIELD")
    if data["type"] not in VALID_TYPES:
        return (400, "UNKNOWN_TYPE")
    if not valid_ts(data["ts"]) or not valid_ts(data["received_at"]):
        return (400, "INVALID_FIELD")

    etype = data["type"]
    sid = data["session_id"]

    if etype != "SESSION_START" and sid not in known_sessions:
        return (400, "UNKNOWN_SESSION")

    if etype == "SESSION_START":
        err = _req(data, ("config",))
        if err:
            return err
        cfg = data["config"]
        if not isinstance(cfg, dict):
            return (400, "INVALID_FIELD")
        err = _req(cfg, ("night_start", "night_end", "hold_capacity_per_hour", "gap_timeout_ms", "accounts", "rules"))
        if err:
            return err
        if not valid_ts(cfg["night_start"]) or not valid_ts(cfg["night_end"]):
            return (400, "INVALID_FIELD")
        if not is_int(cfg["hold_capacity_per_hour"]) or cfg["hold_capacity_per_hour"] < 0:
            return (400, "INVALID_FIELD")
        if not is_int(cfg["gap_timeout_ms"]) or cfg["gap_timeout_ms"] < 0:
            return (400, "INVALID_FIELD")
        if not isinstance(cfg["accounts"], list) or not isinstance(cfg["rules"], dict):
            return (400, "INVALID_FIELD")
        for acc in cfg["accounts"]:
            if not isinstance(acc, dict):
                return (400, "INVALID_FIELD")
            a_err = _req(acc, ("account_id", "customer_id", "balance"))
            if a_err:
                return a_err
            if not is_str(acc["account_id"]) or not is_str(acc["customer_id"]) or not is_int(acc["balance"]):
                return (400, "INVALID_FIELD")
        return None

    if etype == "SESSION_END":
        return None

    if etype == "RULES_UPDATE":
        err = _req(data, ("rules",))
        if err:
            return err
        if not isinstance(data["rules"], dict):
            return (400, "INVALID_FIELD")
        return None

    if etype == "ANALYST_VERDICT":
        err = _req(data, ("ref_seq", "verdict"))
        if err:
            return err
        if not is_int(data["ref_seq"]) or data["ref_seq"] < 1:
            return (400, "INVALID_FIELD")
        if data["verdict"] not in VALID_VERDICTS:
            return (400, "INVALID_FIELD")
        return None

    err = _req(data, ("customer",))
    if err:
        return err
    err = _validate_customer(data["customer"])
    if err:
        return err

    if etype == "SIM_SWAP":
        return None

    if etype == "LOGIN":
        err = _req(data, ("device_id", "geo", "success"))
        if err:
            return err
        if not is_str(data["device_id"]) or not is_str(data["geo"]) or not is_bool(data["success"]):
            return (400, "INVALID_FIELD")
        return None

    if etype == "DEVICE_CHANGE":
        err = _req(data, ("old_device_id", "new_device_id"))
        if err:
            return err
        if not is_str(data["old_device_id"]) or not is_str(data["new_device_id"]):
            return (400, "INVALID_FIELD")
        return None

    if etype == "PASSWORD_RESET":
        err = _req(data, ("device_id", "method"))
        if err:
            return err
        if not is_str(data["device_id"]) or not is_str(data["method"]):
            return (400, "INVALID_FIELD")
        return None

    if etype == "BENEFICIARY_ADD":
        err = _req(data, ("beneficiary",))
        if err:
            return err
        b = data["beneficiary"]
        if not isinstance(b, dict):
            return (400, "INVALID_FIELD")
        err = _req(b, ("account_id", "bank", "name"))
        if err:
            return err
        if not (is_str(b["account_id"]) and is_str(b["bank"]) and is_str(b["name"])):
            return (400, "INVALID_FIELD")
        return None

    if etype in MONEY_TYPES:
        err = _req(data, ("account_id", "amount"))
        if err:
            return err
        if not is_str(data["account_id"]):
            return (400, "INVALID_FIELD")
        if not is_int(data["amount"]) or data["amount"] <= 0:
            return (400, "INVALID_FIELD")
        if session_accounts is not None and data["account_id"] not in session_accounts:
            return (400, "UNKNOWN_ACCOUNT")

    if etype == "TRANSFER":
        err = _req(data, ("rail", "device_id", "geo", "counterparty"))
        if err:
            return err
        if data["rail"] not in VALID_RAILS:
            return (400, "INVALID_FIELD")
        if not is_str(data["device_id"]) or not is_str(data["geo"]):
            return (400, "INVALID_FIELD")
        if "memo" in data and data["memo"] is not None and not is_str(data["memo"]):
            return (400, "INVALID_FIELD")
        cp = data["counterparty"]
        if not isinstance(cp, dict):
            return (400, "INVALID_FIELD")
        err = _req(cp, ("account_id", "bank", "name"))
        if err:
            return err
        if "first_seen" not in cp:
            return (400, "MISSING_FIELD")
        if cp["first_seen"] is not None and not valid_date(cp["first_seen"]):
            return (400, "INVALID_FIELD")
        if not (is_str(cp["account_id"]) and is_str(cp["bank"]) and is_str(cp["name"])):
            return (400, "INVALID_FIELD")
        if data["rail"] == "INTERNAL" and session_accounts is not None and cp["account_id"] not in session_accounts:
            return (400, "UNKNOWN_ACCOUNT")
        return None

    if etype == "MFS_CASHOUT":
        err = _req(data, ("agent_id", "geo"))
        if err:
            return err
        if not is_str(data["agent_id"]) or not is_str(data["geo"]):
            return (400, "INVALID_FIELD")
        if "memo" in data and data["memo"] is not None and not is_str(data["memo"]):
            return (400, "INVALID_FIELD")
        return None

    if etype == "CARD_TXN":
        err = _req(data, ("card_id", "merchant", "entry_mode"))
        if err:
            return err
        if not is_str(data["card_id"]) or data["entry_mode"] not in VALID_ENTRY_MODES:
            return (400, "INVALID_FIELD")
        m = data["merchant"]
        if not isinstance(m, dict):
            return (400, "INVALID_FIELD")
        err = _req(m, ("id", "category", "country"))
        if err:
            return err
        if not (is_str(m["id"]) and is_str(m["category"]) and is_str(m["country"])):
            return (400, "INVALID_FIELD")
        return None

    if etype == "BILL_PAY":
        err = _req(data, ("biller_category",))
        if err:
            return err
        if not is_str(data["biller_category"]):
            return (400, "INVALID_FIELD")
        return None

    if etype == "SALARY_CREDIT":
        err = _req(data, ("source",))
        if err:
            return err
        if not is_str(data["source"]):
            return (400, "INVALID_FIELD")
        return None

    if etype == "REMITTANCE_IN":
        err = _req(data, ("source_country",))
        if err:
            return err
        if not is_str(data["source_country"]):
            return (400, "INVALID_FIELD")
        return None

    return None