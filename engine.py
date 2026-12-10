import unicodedata
from datetime import datetime
from typing import Any, Dict, List, Optional, Set, Tuple

from features import BUILTIN_FACTS, FEATURE_SPECS, parse_ts, resolve_fact

MONEY_IN_TYPES = {"SALARY_CREDIT", "REMITTANCE_IN"}
MONEY_OUT_TYPES = {"TRANSFER", "MFS_CASHOUT", "CARD_TXN", "BILL_PAY"}
MONEY_TYPES = MONEY_IN_TYPES | MONEY_OUT_TYPES

DECISION_SEVERITY = {"APPROVE": 0, "HOLD": 1, "DECLINE": 2}

ACK_RESPONSE: Dict[str, Any] = {
    "decision": "ACK",
    "reason_codes": ["NONE"],
    "matched_rules": [],
    "actions": [],
}


def _is_int(v: Any) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def _is_bool(v: Any) -> bool:
    return isinstance(v, bool)


def _is_str(v: Any) -> bool:
    return isinstance(v, str)


def _same_json_type(a: Any, b: Any) -> bool:
    if _is_bool(a) or _is_bool(b):
        return _is_bool(a) and _is_bool(b)
    if _is_int(a) and _is_int(b):
        return True
    if _is_str(a) and _is_str(b):
        return True
    return False


def _strict_eq(a: Any, b: Any) -> bool:
    return _same_json_type(a, b) and a == b


def _norm_str(s: str) -> str:
    return unicodedata.normalize("NFC", s).lower()


def collect_referenced_facts(cond: Dict[str, Any], out: List[str]) -> None:
    if "all" in cond:
        for c in cond["all"]:
            collect_referenced_facts(c, out)
    elif "any" in cond:
        for c in cond["any"]:
            collect_referenced_facts(c, out)
    elif "not" in cond:
        collect_referenced_facts(cond["not"], out)
    elif "fact" in cond:
        f = cond["fact"]
        if f not in out:
            out.append(f)


def eval_condition(
    cond: Dict[str, Any],
    fact_values: Dict[str, Any],
) -> bool:
    if "all" in cond:
        return all(eval_condition(c, fact_values) for c in cond["all"])
    if "any" in cond:
        return any(eval_condition(c, fact_values) for c in cond["any"])
    if "not" in cond:
        return not eval_condition(cond["not"], fact_values)

    fact_name = cond["fact"]
    op = cond["op"]
    val = cond.get("value")
    fval = fact_values.get(fact_name, None)

    if op == "is_missing":
        return fval is None

    if fval is None:
        return False

    if op == "eq":
        return _strict_eq(fval, val)

    if op == "neq":
        if not _same_json_type(fval, val):
            return False
        return fval != val

    if op in ("gt", "gte", "lt", "lte"):
        if not (_is_int(fval) and _is_int(val)):
            return False
        if op == "gt":
            return fval > val
        if op == "gte":
            return fval >= val
        if op == "lt":
            return fval < val
        return fval <= val

    if op == "in":
        if not isinstance(val, list):
            return False
        return any(_strict_eq(fval, item) for item in val)

    if op == "not_in":
        if not isinstance(val, list):
            return False
        return not any(_strict_eq(fval, item) for item in val)

    if op == "contains_any":
        if not _is_str(fval) or not isinstance(val, list):
            return False
        nf = _norm_str(fval)
        for item in val:
            if _is_str(item) and _norm_str(item) in nf:
                return True
        return False

    return False


class BankSession:
    def __init__(self, session_id: str, config: Dict[str, Any]) -> None:
        self.session_id = session_id
        self.hold_capacity_per_hour: int = config["hold_capacity_per_hour"]
        self.gap_timeout_ms: int = config["gap_timeout_ms"]

        self.accounts: Set[str] = set()
        self.balances: Dict[str, int] = {}
        for acc in config["accounts"]:
            aid = acc["account_id"]
            self.accounts.add(aid)
            self.balances[aid] = acc["balance"]

        self.frozen_accounts: Set[str] = set()
        self.confirmed_fraud_payees: Set[str] = set()
        self.holds_by_hour: Dict[Tuple[int, int, int, int], int] = {}
        self.open_holds: Dict[int, Dict[str, Any]] = {}
        self.processed_events: Dict[int, Dict[str, Any]] = {}
        self.history: List[Tuple[datetime, Dict[str, Any]]] = []

        self.ruleset: Dict[str, Any] = {
            "version": config["rules"].get("version", ""),
            "default": config["rules"].get("default", {"decision": "APPROVE", "reason": "NONE"}),
            "rules": [],
        }

    def set_ruleset(self, compiled_ruleset: Dict[str, Any]) -> None:
        self.ruleset = compiled_ruleset

    def process_event(self, event: Dict[str, Any]) -> Dict[str, Any]:
        etype = event["type"]
        seq = event["seq"]
        ev_dt = parse_ts(event["ts"])

        if etype == "ANALYST_VERDICT":
            self._handle_verdict(event)
            self._record_history(seq, ev_dt, event)
            return ACK_RESPONSE

        if etype not in MONEY_TYPES:
            self._record_history(seq, ev_dt, event)
            return ACK_RESPONSE

        acc_id = event["account_id"]
        amount = event["amount"]

        # Step 1: Money coming in
        if etype in MONEY_IN_TYPES:
            self.balances[acc_id] += amount
            self._record_history(seq, ev_dt, event)
            return {
                "decision": "APPROVE",
                "reason_codes": ["NONE"],
                "matched_rules": [],
                "actions": [],
                "balance_after": self.balances[acc_id],
                "explanation": f"APPROVE incoming {etype} of {amount} Taka.",
            }

        # Step 2: Frozen account
        if acc_id in self.frozen_accounts:
            self._record_history(seq, ev_dt, event)
            return {
                "decision": "DECLINE",
                "reason_codes": ["ACCOUNT_FROZEN"],
                "matched_rules": [],
                "actions": [],
                "balance_after": self.balances[acc_id],
                "explanation": f"DECLINE because account {acc_id} is frozen.",
            }

        # Step 3: Insufficient funds
        avail = self.balances[acc_id]
        if avail < amount:
            self._record_history(seq, ev_dt, event)
            return {
                "decision": "DECLINE",
                "reason_codes": ["INSUFFICIENT_FUNDS"],
                "matched_rules": [],
                "actions": [],
                "balance_after": avail,
                "explanation": f"DECLINE due to insufficient funds (available {avail}, required {amount}).",
            }

        # Step 4: Rule engine
        all_fact_names: List[str] = []
        for rule in self.ruleset["rules"]:
            collect_referenced_facts(rule["when"], all_fact_names)

        fact_values: Dict[str, Any] = {}
        response_facts: Dict[str, Any] = {}
        for fname in all_fact_names:
            val = resolve_fact(fname, event, avail, self.confirmed_fraud_payees, self.history)
            fact_values[fname] = val
            if fname in BUILTIN_FACTS or fname in FEATURE_SPECS:
                response_facts[fname] = val

        matched_rules: List[str] = []
        matched_objs: List[Dict[str, Any]] = []
        for rule in self.ruleset["rules"]:
            if eval_condition(rule["when"], fact_values):
                matched_rules.append(rule["id"])
                matched_objs.append(rule)
                if rule["stop"]:
                    break

        if not matched_objs:
            default = self.ruleset["default"]
            decision = default["decision"]
            reason_codes = [default["reason"]]
        else:
            decision = "APPROVE"
            reasons: List[str] = []
            for r in matched_objs:
                d = r["then"]["decision"]
                if DECISION_SEVERITY[d] > DECISION_SEVERITY[decision]:
                    decision = d
                rc = r["then"]["reason"]
                if rc != "NONE" and rc not in reasons:
                    reasons.append(rc)
            reason_codes = reasons if reasons else ["NONE"]

        # Step 5: Hold capacity
        hour_key = (ev_dt.year, ev_dt.month, ev_dt.day, ev_dt.hour)
        if decision == "HOLD":
            used = self.holds_by_hour.get(hour_key, 0)
            if used >= self.hold_capacity_per_hour:
                decision = "APPROVE"
                reason_codes = ["HOLD_CAPACITY_EXCEEDED"]
            else:
                self.holds_by_hour[hour_key] = used + 1

        # Step 6: Freeze
        actions: List[Dict[str, str]] = []
        if decision == "DECLINE" and any(
            r["then"]["decision"] == "DECLINE" and r["then"].get("freeze", False)
            for r in matched_objs
        ):
            self.frozen_accounts.add(acc_id)
            actions = [{"type": "FREEZE", "account_id": acc_id}]

        # Step 7: Apply money effect & store
        if decision == "APPROVE":
            self.balances[acc_id] -= amount
            if etype == "TRANSFER" and event["rail"] == "INTERNAL":
                self.balances[event["counterparty"]["account_id"]] += amount
        elif decision == "HOLD":
            self.balances[acc_id] -= amount
            self.open_holds[seq] = event

        self._record_history(seq, ev_dt, event)

        facts_str = ", ".join(f"{k}={v}" for k, v in response_facts.items())
        rules_str = ", ".join(matched_rules) if matched_rules else "default"
        explanation = f"{decision} by {rules_str} ({', '.join(reason_codes)}); facts: {facts_str}."

        return {
            "decision": decision,
            "reason_codes": reason_codes,
            "matched_rules": matched_rules,
            "actions": actions,
            "balance_after": self.balances[acc_id],
            "facts": response_facts,
            "explanation": explanation,
        }

    def _handle_verdict(self, event: Dict[str, Any]) -> None:
        ref_seq = event["ref_seq"]
        verdict = event["verdict"]
        ref_ev = self.processed_events.get(ref_seq)
        if ref_ev is None:
            return

        if verdict == "FRAUD" and ref_ev["type"] == "TRANSFER":
            self.confirmed_fraud_payees.add(ref_ev["counterparty"]["account_id"])

        held_ev = self.open_holds.pop(ref_seq, None)
        if held_ev is None:
            return

        acc_id = held_ev["account_id"]
        amount = held_ev["amount"]
        if verdict == "FRAUD":
            self.balances[acc_id] += amount
        elif verdict == "LEGIT":
            if held_ev["type"] == "TRANSFER" and held_ev["rail"] == "INTERNAL":
                self.balances[held_ev["counterparty"]["account_id"]] += amount

    def _record_history(self, seq: int, ev_dt: datetime, event: Dict[str, Any]) -> None:
        self.processed_events[seq] = event
        self.history.append((ev_dt, event))