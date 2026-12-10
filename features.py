from datetime import date, datetime
from typing import Any, Dict, List, Optional, Set, Tuple

OUTGOING_TYPES = {"TRANSFER", "MFS_CASHOUT", "CARD_TXN", "BILL_PAY"}
MONEY_OUT_TYPES = OUTGOING_TYPES

BUILTIN_FACTS = {
    "account.balance",
    "txn.hour",
    "txn.geo_is_home",
    "txn.amount_pct_of_monthly_avg",
    "counterparty.is_new",
    "counterparty.first_seen_days",
    "counterparty.confirmed_fraud",
    "counterparty.mins_since_beneficiary_add",
}


def parse_ts(ts_str: str) -> datetime:
    return datetime.fromisoformat(ts_str)


def get_path(obj: Dict[str, Any], dotted: str) -> Any:
    cur: Any = obj
    for part in dotted.split("."):
        if not isinstance(cur, dict) or part not in cur:
            return None
        cur = cur[part]
    return cur


def _strict_key(val: Any) -> Tuple[type, Any]:
    return (type(val), val)


def _is_int(v: Any) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def _is_bool(v: Any) -> bool:
    return isinstance(v, bool)


# Feature definitions:
# (kind, event_types, key_path, window_mins, include_current, target_field, filter_fn)
# kind: "count", "sum", "max", "distinct", "mins_since", "last_field"
def _build_feature_specs() -> Dict[str, Dict[str, Any]]:
    specs: Dict[str, Dict[str, Any]] = {
        "f.agents_90m": {
            "kind": "distinct", "types": {"MFS_CASHOUT"}, "key": "account_id",
            "window": 90, "inc": True, "field": "agent_id",
        },
        "f.bills_20m": {
            "kind": "count", "types": {"BILL_PAY"}, "key": "account_id",
            "window": 20, "inc": False,
        },
        "f.card_30m": {
            "kind": "count", "types": {"CARD_TXN"}, "key": "card_id",
            "window": 30, "inc": False,
        },
        "f.card_cnt_5m": {
            "kind": "count", "types": {"CARD_TXN"}, "key": "card_id",
            "window": 5, "inc": False,
        },
        "f.card_count_10m": {
            "kind": "count", "types": {"CARD_TXN"}, "key": "card_id",
            "window": 10, "inc": False,
        },
        "f.card_max_120m": {
            "kind": "max", "types": {"CARD_TXN"}, "key": "card_id",
            "window": 120, "inc": True, "field": "amount",
        },
        "f.card_max_30m": {
            "kind": "max", "types": {"CARD_TXN"}, "key": "card_id",
            "window": 30, "inc": False, "field": "amount",
        },
        "f.card_txn_15m": {
            "kind": "count", "types": {"CARD_TXN"}, "key": "card_id",
            "window": 15, "inc": False,
        },
        "f.cash_count_60m": {
            "kind": "count", "types": {"MFS_CASHOUT"}, "key": "customer.id",
            "window": 60, "inc": False,
        },
        "f.cash_max_45m": {
            "kind": "max", "types": {"MFS_CASHOUT"}, "key": "account_id",
            "window": 45, "inc": False, "field": "amount",
        },
        "f.cashouts_10m": {
            "kind": "count", "types": {"MFS_CASHOUT"}, "key": "account_id",
            "window": 10, "inc": False,
        },
        "f.cp_senders_30m": {
            "kind": "distinct", "types": {"TRANSFER"}, "key": "counterparty.account_id",
            "window": 30, "inc": True, "field": "account_id",
        },
        "f.cust_amt_60m": {
            "kind": "sum", "types": {"TRANSFER", "LOGIN"}, "key": "customer.id",
            "window": 60, "inc": False, "field": "amount",
        },
        "f.dev_big_60m": {
            "kind": "count", "types": {"TRANSFER", "MFS_CASHOUT"}, "key": "device_id",
            "window": 60, "inc": False,
            "filter": lambda e: _is_int(e.get("amount")) and e["amount"] >= 10000,
        },
        "f.dev_fail_30m": {
            "kind": "count", "types": {"LOGIN"}, "key": "device_id",
            "window": 30, "inc": False,
            "filter": lambda e: _is_bool(e.get("success")) and e["success"] is False,
        },
        "f.dev_people_60m": {
            "kind": "distinct", "types": {"LOGIN", "TRANSFER"}, "key": "device_id",
            "window": 60, "inc": False, "field": "customer.id",
        },
        "f.devices_60m": {
            "kind": "distinct", "types": {"LOGIN"}, "key": "customer.id",
            "window": 60, "inc": False, "field": "device_id",
        },
        "f.failed_25m": {
            "kind": "count", "types": {"LOGIN"}, "key": "customer.id",
            "window": 25, "inc": False,
            "filter": lambda e: _is_bool(e.get("success")) and e["success"] is False,
        },
        "f.last_memo": {
            "kind": "last_field", "types": {"TRANSFER"}, "key": "account_id",
            "field": "memo",
        },
        "f.last_out_memo": {
            "kind": "last_field", "types": {"TRANSFER", "MFS_CASHOUT"}, "key": "account_id",
            "field": "memo",
        },
        "f.last_reset_method": {
            "kind": "last_field", "types": {"PASSWORD_RESET"}, "key": "customer.id",
            "field": "method",
        },
        "f.mins_since_device_change": {
            "kind": "mins_since", "types": {"DEVICE_CHANGE"}, "key": "customer.id",
        },
        "f.mins_since_fail": {
            "kind": "mins_since", "types": {"LOGIN"}, "key": "customer.id",
            "filter": lambda e: _is_bool(e.get("success")) and e["success"] is False,
        },
        "f.mins_since_login": {
            "kind": "mins_since", "types": {"LOGIN"}, "key": "customer.id",
            "filter": lambda e: _is_bool(e.get("success")) and e["success"] is True,
        },
        "f.mins_since_out": {
            "kind": "mins_since", "types": OUTGOING_TYPES, "key": "account_id",
        },
        "f.mins_since_reset": {
            "kind": "mins_since", "types": {"PASSWORD_RESET"}, "key": "customer.id",
        },
        "f.mins_since_sim_swap": {
            "kind": "mins_since", "types": {"SIM_SWAP"}, "key": "customer.id",
        },
        "f.new_device": {
            "kind": "last_field", "types": {"DEVICE_CHANGE"}, "key": "customer.id",
            "field": "new_device_id",
        },
        "f.out_cnt_60m": {
            "kind": "count", "types": OUTGOING_TYPES, "key": "account_id",
            "window": 60, "inc": False,
        },
        "f.out_new_sum_90m": {
            "kind": "sum", "types": {"TRANSFER"}, "key": "account_id",
            "window": 90, "inc": False, "field": "amount",
            "filter": lambda e: get_path(e, "counterparty.first_seen") is None,
        },
        "f.out_sum_30m_inc": {
            "kind": "sum", "types": OUTGOING_TYPES, "key": "account_id",
            "window": 30, "inc": True, "field": "amount",
        },
        "f.payers_60m": {
            "kind": "distinct", "types": {"TRANSFER"}, "key": "counterparty.account_id",
            "window": 60, "inc": False, "field": "account_id",
        },
        "f.senders_15m": {
            "kind": "distinct", "types": {"TRANSFER"}, "key": "counterparty.account_id",
            "window": 15, "inc": True, "field": "account_id",
        },
        "f.senders_to_cp_60m": {
            "kind": "distinct", "types": {"TRANSFER"}, "key": "counterparty.account_id",
            "window": 60, "inc": True, "field": "account_id",
        },
        "f.small_card_10m": {
            "kind": "count", "types": {"CARD_TXN"}, "key": "card_id",
            "window": 10, "inc": False,
            "filter": lambda e: _is_int(e.get("amount")) and e["amount"] <= 100,
        },
        "f.tr_max_60m": {
            "kind": "max", "types": {"TRANSFER"}, "key": "account_id",
            "window": 60, "inc": False, "field": "amount",
        },
    }

    for n in (20, 30, 45, 60):
        specs[f"f.failed_logins_{n}m"] = {
            "kind": "count", "types": {"LOGIN"}, "key": "customer.id",
            "window": n, "inc": False,
            "filter": lambda e: _is_bool(e.get("success")) and e["success"] is False,
        }

    for n in (10, 15, 20, 25, 30):
        specs[f"f.out_count_{n}m"] = {
            "kind": "count", "types": OUTGOING_TYPES, "key": "account_id",
            "window": n, "inc": False,
        }

    for n in (15, 30, 60, 90):
        specs[f"f.out_sum_{n}m"] = {
            "kind": "sum", "types": OUTGOING_TYPES, "key": "account_id",
            "window": n, "inc": False, "field": "amount",
        }

    return specs


FEATURE_SPECS = _build_feature_specs()


def compute_builtin_fact(
    name: str,
    event: Dict[str, Any],
    account_balance: int,
    confirmed_fraud_payees: Set[str],
    history: List[Tuple[datetime, Dict[str, Any]]],
) -> Any:
    etype = event["type"]
    is_money_out = etype in MONEY_OUT_TYPES

    if name == "account.balance":
        return account_balance if is_money_out else None

    if name == "txn.hour":
        if not is_money_out:
            return None
        return parse_ts(event["ts"]).hour

    if name == "txn.geo_is_home":
        if not is_money_out:
            return None
        geo = event.get("geo")
        if geo is None:
            return None
        home_geo = get_path(event, "customer.home_geo")
        if home_geo is None:
            return None
        return geo == home_geo

    if name == "txn.amount_pct_of_monthly_avg":
        if not is_money_out:
            return None
        amt = event["amount"]
        avg = get_path(event, "customer.avg_monthly_out")
        if avg is None:
            return None
        return (amt * 100) // max(1, avg)

    if etype != "TRANSFER":
        return None

    cp = event["counterparty"]

    if name == "counterparty.is_new":
        return cp.get("first_seen") is None

    if name == "counterparty.first_seen_days":
        fs = cp.get("first_seen")
        if fs is None:
            return None
        ev_date = parse_ts(event["ts"]).date()
        fs_date = date.fromisoformat(fs)
        return (ev_date - fs_date).days

    if name == "counterparty.confirmed_fraud":
        return cp["account_id"] in confirmed_fraud_payees

    if name == "counterparty.mins_since_beneficiary_add":
        cust_id = get_path(event, "customer.id")
        cp_acc = cp["account_id"]
        ev_dt = parse_ts(event["ts"])
        latest_dt: Optional[datetime] = None
        for past_dt, past_ev in history:
            if (
                past_ev["type"] == "BENEFICIARY_ADD"
                and get_path(past_ev, "customer.id") == cust_id
                and get_path(past_ev, "beneficiary.account_id") == cp_acc
            ):
                latest_dt = past_dt
        if latest_dt is None:
            return None
        return int((ev_dt - latest_dt).total_seconds() // 60)

    return None


def compute_feature(
    name: str,
    event: Dict[str, Any],
    history: List[Tuple[datetime, Dict[str, Any]]],
) -> Any:
    spec = FEATURE_SPECS.get(name)
    if spec is None:
        return None

    cur_key = get_path(event, spec["key"])
    if cur_key is None:
        return None

    ev_dt = parse_ts(event["ts"])
    allowed_types = spec["types"]
    flt = spec.get("filter")
    kind = spec["kind"]

    if kind == "mins_since":
        latest_dt: Optional[datetime] = None
        for past_dt, past_ev in history:
            if past_ev["type"] not in allowed_types:
                continue
            if get_path(past_ev, spec["key"]) != cur_key:
                continue
            if flt and not flt(past_ev):
                continue
            latest_dt = past_dt
        if latest_dt is None:
            return None
        return int((ev_dt - latest_dt).total_seconds() // 60)

    if kind == "last_field":
        latest_ev: Optional[Dict[str, Any]] = None
        for _, past_ev in history:
            if past_ev["type"] not in allowed_types:
                continue
            if get_path(past_ev, spec["key"]) != cur_key:
                continue
            if flt and not flt(past_ev):
                continue
            latest_ev = past_ev
        if latest_ev is None:
            return None
        return get_path(latest_ev, spec["field"])

    window_secs = spec["window"] * 60
    candidates: List[Dict[str, Any]] = []
    for past_dt, past_ev in history:
        if past_ev["type"] not in allowed_types:
            continue
        if get_path(past_ev, spec["key"]) != cur_key:
            continue
        diff = (ev_dt - past_dt).total_seconds()
        if diff < 0 or diff > window_secs:
            continue
        if flt and not flt(past_ev):
            continue
        candidates.append(past_ev)

    if spec.get("inc", False):
        if event["type"] in allowed_types and (not flt or flt(event)):
            candidates.append(event)

    if kind == "count":
        return len(candidates)

    if kind == "sum":
        field = spec["field"]
        total = 0
        for e in candidates:
            v = get_path(e, field)
            if _is_int(v):
                total += v
        return total

    if kind == "max":
        field = spec["field"]
        vals = [get_path(e, field) for e in candidates]
        vals = [v for v in vals if _is_int(v)]
        return max(vals) if vals else None

    if kind == "distinct":
        field = spec["field"]
        seen = set()
        for e in candidates:
            v = get_path(e, field)
            if v is not None:
                seen.add(_strict_key(v))
        return len(seen)

    return None


def resolve_fact(
    name: str,
    event: Dict[str, Any],
    account_balance: int,
    confirmed_fraud_payees: Set[str],
    history: List[Tuple[datetime, Dict[str, Any]]],
) -> Any:
    if name.startswith("event."):
        return get_path(event, name[6:])
    if name in BUILTIN_FACTS:
        return compute_builtin_fact(name, event, account_balance, confirmed_fraud_payees, history)
    if name in FEATURE_SPECS:
        return compute_feature(name, event, history)
    return None