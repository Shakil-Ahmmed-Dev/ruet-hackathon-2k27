import asyncio
import itertools
import json
import os
from typing import Any, Dict, List, Optional

import httpx

GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/models"
OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions"

VALID_OPS = {"eq", "neq", "gt", "gte", "lt", "lte", "in", "not_in", "contains_any", "is_missing"}
VALID_DECISIONS = {"APPROVE", "HOLD", "DECLINE"}
VALID_REASONS = {
    "ACCOUNT_TAKEOVER",
    "MULE_ACTIVITY",
    "SOCIAL_ENGINEERING_SCAM",
    "CARD_TESTING",
    "DORMANT_REACTIVATION",
    "NONE",
}

SYSTEM_PROMPT = """You are an exact fraud-rule compiler for Byte City Bank's Night Watch engine.
You will receive a JSON array of objects: [{"idx": 0, "text": "<English rule>"}, ...].
Return a JSON array of the same length, each object having this EXACT schema:
{
  "idx": <integer matching input>,
  "when": <condition>,
  "then": { "decision": "APPROVE"|"HOLD"|"DECLINE", "reason": <reason>, "freeze": <boolean> },
  "stop": <boolean>
}

CONDITION FORMS:
- Leaf: { "fact": "<keyword>", "op": "<op>", "value": <json_value> }
- All:  { "all": [ <condition>, ... ] }
- Any:  { "any": [ <condition>, ... ] }
- Not:  { "not": <condition> }

OPERATORS:
- "eq" (equals / is), "neq" (is not equal to / is something other than)
- "gt" (more than X), "gte" (X or more / at least X), "lt" (less than X), "lte" (X or less / no more than X)
- "in" (is one of), "not_in" (is none of) -> value MUST be a JSON array (even for 1 item or 0 items)
- "contains_any" (contains any of these, ignoring case) -> value MUST be a JSON array of strings
- "is_missing" (is missing or null) -> value: true

REASONS:
- "account takeover" -> "ACCOUNT_TAKEOVER"
- "mule activity" -> "MULE_ACTIVITY"
- "social engineering scam" -> "SOCIAL_ENGINEERING_SCAM"
- "card testing" -> "CARD_TESTING"
- "dormant reactivation" -> "DORMANT_REACTIVATION"
- "no fraud reason" -> "NONE"

OUTCOME:
- "approve" -> "APPROVE", "hold" -> "HOLD", "decline" -> "DECLINE"
- "freeze the account" -> "freeze": true (only on DECLINE; otherwise false)
- "don't check any further rules" -> "stop": true
- "keep checking the rest" -> "stop": false

CRITICAL CONVENTIONS:
- Empty conditions: "all of an empty list of conditions" -> {"all": []}; "any of an empty list of conditions" -> {"any": []}.
- Empty value lists: "one of an empty list of values" -> op "in", value []; "none of an empty list of values" -> op "not_in", value [].
- Preserve EXACT JSON types! If the text says "the number 1", value is integer 1 (NOT boolean). If the text says "the string \"7000\"", value is string "7000" (NOT integer). Keep exact case, spacing, and Bangla inside quoted strings.
- Enums:
  - event.type: LOGIN, DEVICE_CHANGE, SIM_SWAP, PASSWORD_RESET, BENEFICIARY_ADD, TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY, SALARY_CREDIT, REMITTANCE_IN, ANALYST_VERDICT
  - event.customer.segment: STUDENT, SALARIED, BUSINESS, ELDERLY, EXPAT_FAMILY, GENERAL
  - event.customer.age_band: "18-25", "26-35", "36-45", "46-59", "60+"
  - event.rail: NPSB, BEFTN, RTGS, INTERNAL
  - event.entry_mode: ONLINE, POS
  - event.verdict: FRAUD, LEGIT
- If a rule mentions a concept or time window NOT defined in the keyword table below (e.g., risk score or 12 minutes), map it to "unknown.<short_name>" (NEVER substitute a different defined keyword!).
- Pay close attention to whether "the current event also counts" vs "earlier" / "does not count":
  - f.out_sum_30m_inc (current counts) vs f.out_sum_30m (current does not count)
  - f.senders_to_cp_60m (current counts) vs f.payers_60m (current does not count)
  - f.card_max_120m (current counts) vs f.card_max_30m (current does not count)
  - f.agents_90m, f.cp_senders_30m, f.senders_15m (current counts)

COMPLETE KEYWORD TABLE:
[Event Fields]
event.type, event.amount, event.account_id, event.customer.id, event.customer.segment, event.customer.age_band, event.customer.account_age_days, event.customer.last_active_days, event.customer.avg_monthly_out, event.customer.home_geo, event.geo, event.device_id, event.rail, event.memo, event.counterparty.account_id, event.counterparty.bank, event.counterparty.name, event.counterparty.first_seen, event.agent_id, event.card_id, event.merchant.id, event.merchant.category, event.merchant.country, event.entry_mode, event.biller_category, event.source, event.source_country, event.success, event.old_device_id, event.new_device_id, event.method, event.beneficiary.account_id, event.beneficiary.bank, event.beneficiary.name, event.ref_seq, event.verdict

[Built-in Facts]
account.balance: available balance of account_id just before this event
txn.hour: Dhaka hour (0-23) when event happened
txn.geo_is_home: whether geo equals customer.home_geo (boolean)
txn.amount_pct_of_monthly_avg: amount * 100 / max(1, avg_monthly_out)
counterparty.is_new: transfer to a payee this customer has never paid before (boolean)
counterparty.first_seen_days: days ago (Dhaka calendar) customer first paid this payee
counterparty.confirmed_fraud: analysts confirmed this payee as a fraudster (boolean)
counterparty.mins_since_beneficiary_add: full minutes since customer last added this payee as beneficiary

[Features] ("outgoing payments" = transfers, MFS cash-outs, card payments or bill payments)
f.agents_90m: distinct agent_id among MFS cash-outs of same account in 90m (current counts)
f.bills_20m: count of earlier bill payments of same account in 20m
f.card_30m: count of earlier card payments of same card in 30m
f.card_cnt_5m: count of earlier card payments of same card in 5m
f.card_count_10m: count of earlier card payments of same card in 10m
f.card_max_120m: max amount among card payments of same card in 120m (current counts)
f.card_max_30m: max amount among earlier card payments of same card in 30m
f.card_txn_15m: count of earlier card payments of same card in 15m
f.cash_count_60m: count of earlier MFS cash-outs of same customer in 60m
f.cash_max_45m: max amount among earlier MFS cash-outs of same account in 45m
f.cashouts_10m: count of earlier MFS cash-outs of same account in 10m
f.cp_senders_30m: distinct account_id among transfers to same payee in 30m (current counts)
f.cust_amt_60m: sum of amount over earlier transfers or logins of same customer in 60m
f.dev_big_60m: count of earlier transfers or MFS cash-outs of same device with amount >= 10000 in 60m
f.dev_fail_30m: count of earlier failed logins of same device in 30m
f.dev_people_60m: distinct customer.id among earlier logins or transfers of same device in 60m
f.devices_60m: distinct device_id among earlier logins of same customer in 60m
f.failed_25m: count of earlier failed logins of same customer in 25m
f.failed_logins_20m, f.failed_logins_30m, f.failed_logins_45m, f.failed_logins_60m: count of earlier failed logins of same customer in 20/30/45/60m
f.last_memo: memo of latest earlier transfer of same account
f.last_out_memo: memo of latest earlier transfer or MFS cash-out of same account
f.last_reset_method: method of latest earlier password reset of same customer
f.mins_since_device_change: whole minutes since latest earlier device change of same customer
f.mins_since_fail: whole minutes since latest earlier failed login of same customer
f.mins_since_login: whole minutes since latest earlier successful login of same customer
f.mins_since_out: whole minutes since latest earlier outgoing payment of same account
f.mins_since_reset: whole minutes since latest earlier password reset of same customer
f.mins_since_sim_swap: whole minutes since latest earlier SIM swap of same customer
f.new_device: new_device_id of latest earlier device change of same customer
f.out_cnt_60m: count of earlier outgoing payments of same account in 60m
f.out_count_10m, f.out_count_15m, f.out_count_20m, f.out_count_25m, f.out_count_30m: count of earlier outgoing payments of same account in 10/15/20/25/30m
f.out_new_sum_90m: sum of amount of earlier transfers of same account to new payees (first_seen missing/null) in 90m
f.out_sum_30m_inc: sum of amount of outgoing payments of same account in 30m (current counts)
f.out_sum_15m, f.out_sum_30m, f.out_sum_60m, f.out_sum_90m: sum of amount of earlier outgoing payments of same account in 15/30/60/90m (current does NOT count)
f.payers_60m: distinct account_id among earlier transfers to same payee in 60m (current does NOT count)
f.senders_15m: distinct account_id among transfers to same payee in 15m (current counts)
f.senders_to_cp_60m: distinct account_id among transfers to same payee in 60m (current counts)
f.small_card_10m: count of earlier card payments of same card with amount <= 100 in 10m
f.tr_max_60m: max amount among earlier transfers of same account in 60m

EXAMPLE:
Input:
[{"idx": 0, "text": "If the customer's SIM was swapped 60 minutes ago or less, and it's a transfer to a payee they have never paid before, and on top of both of those either the amount is 50000 Taka or more or the account has already sent 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one, then decline it as an account takeover, freeze the account, and don't check any further rules."}, {"idx": 1, "text": "If the customer has failed to log in 2 or more times in the 45 minutes before this event, and their SIM was swapped 60 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest."}]
Output:
[{"idx":0,"when":{"all":[{"fact":"f.mins_since_sim_swap","op":"lte","value":60},{"fact":"counterparty.is_new","op":"eq","value":true},{"any":[{"fact":"event.amount","op":"gte","value":50000},{"fact":"f.out_count_10m","op":"gte","value":1}]}]},"then":{"decision":"DECLINE","reason":"ACCOUNT_TAKEOVER","freeze":true},"stop":true},{"idx":1,"when":{"all":[{"fact":"f.failed_logins_45m","op":"gte","value":2},{"fact":"f.mins_since_sim_swap","op":"lte","value":60}]},"then":{"decision":"HOLD","reason":"ACCOUNT_TAKEOVER","freeze":false},"stop":false}]

Return ONLY a valid JSON array. No markdown, no explanations."""


class CompilationError(Exception):
    pass


def _validate_condition(cond: Any, depth: int = 0) -> None:
    if depth > 10 or not isinstance(cond, dict):
        raise CompilationError("Invalid condition node")
    if "all" in cond:
        if not isinstance(cond["all"], list):
            raise CompilationError("all must be list")
        for c in cond["all"]:
            _validate_condition(c, depth + 1)
        return
    if "any" in cond:
        if not isinstance(cond["any"], list):
            raise CompilationError("any must be list")
        for c in cond["any"]:
            _validate_condition(c, depth + 1)
        return
    if "not" in cond:
        _validate_condition(cond["not"], depth + 1)
        return
    if "fact" in cond and "op" in cond:
        if not isinstance(cond["fact"], str) or cond["op"] not in VALID_OPS:
            raise CompilationError(f"Invalid leaf: {cond}")
        if cond["op"] != "is_missing" and "value" not in cond:
            raise CompilationError(f"Missing value in leaf: {cond}")
        if cond["op"] in ("in", "not_in", "contains_any") and not isinstance(cond.get("value"), list):
            raise CompilationError(f"Expected list value for {cond['op']}")
        return
    raise CompilationError(f"Unrecognized condition structure: {cond}")


def _validate_compiled_rule(obj: Any) -> Dict[str, Any]:
    if not isinstance(obj, dict):
        raise CompilationError("Rule output must be JSON object")
    if "when" not in obj or "then" not in obj or "stop" not in obj:
        raise CompilationError("Missing top-level fields")
    _validate_condition(obj["when"])
    then = obj["then"]
    if not isinstance(then, dict):
        raise CompilationError("then must be object")
    dec = then.get("decision")
    reason = then.get("reason")
    freeze = then.get("freeze", False)
    if dec not in VALID_DECISIONS or reason not in VALID_REASONS:
        raise CompilationError(f"Invalid decision/reason: {then}")
    if not isinstance(freeze, bool) or not isinstance(obj["stop"], bool):
        raise CompilationError("freeze/stop must be bool")
    if dec != "DECLINE":
        freeze = False
    return {
        "when": obj["when"],
        "then": {"decision": dec, "reason": reason, "freeze": freeze},
        "stop": obj["stop"],
    }


def _strip_fences(raw: str) -> str:
    raw = raw.strip()
    if raw.startswith("```"):
        lines = raw.splitlines()
        if lines and lines[0].startswith("```"):
            lines = lines[1:]
        if lines and lines[-1].strip() == "```":
            lines = lines[:-1]
        raw = "\n".join(lines).strip()
    return raw


class RuleCompiler:
    def __init__(self) -> None:
        self._cache: Dict[str, Dict[str, Any]] = {}
        self._client = httpx.Client(
            timeout=httpx.Timeout(6.5, connect=2.5),
            limits=httpx.Limits(max_connections=50, max_keepalive_connections=20),
            trust_env=False,
        )
        self._key_cycle: Optional[itertools.cycle] = None
        self._key_sig: str = ""

    async def close(self) -> None:
        self._client.close()

    def _get_gemini_keys(self) -> List[str]:
        raw_multi = os.environ.get("GEMINI_API_KEYS", "").strip()
        raw_single = os.environ.get("GEMINI_API_KEY", "").strip()
        keys = [k.strip() for k in raw_multi.split(",") if k.strip()] if raw_multi else []
        if raw_single and raw_single not in keys:
            keys.insert(0, raw_single)
        return keys

    def _next_gemini_key(self) -> Optional[str]:
        keys = self._get_gemini_keys()
        if not keys:
            return None
        sig = "|".join(keys)
        if sig != self._key_sig:
            self._key_sig = sig
            self._key_cycle = itertools.cycle(keys)
        return next(self._key_cycle)

    def _post_sync(self, url: str, headers: Dict[str, str], payload: Dict[str, Any], timeout: float) -> httpx.Response:
        return self._client.post(url, headers=headers, json=payload, timeout=timeout)

    async def _call_gemini_batch(self, items: List[Dict[str, Any]], model: str, timeout: float = 5.5) -> List[Dict[str, Any]]:
        api_key = self._next_gemini_key()
        if not api_key:
            raise CompilationError("GEMINI_API_KEY not set")
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
        headers = {
            "Content-Type": "application/json",
            "x-goog-api-key": api_key,
        }
        gen_cfg: Dict[str, Any] = {
            "responseMimeType": "application/json",
        }
        if "gemini-3" in model:
            gen_cfg["thinkingConfig"] = {"thinkingLevel": "MINIMAL"}
        elif "gemini-2.5" in model:
            gen_cfg["thinkingConfig"] = {"thinkingBudget": 0}
        payload = {
            "systemInstruction": {"parts": [{"text": SYSTEM_PROMPT}]},
            "contents": [{"role": "user", "parts": [{"text": json.dumps(items, ensure_ascii=False)}]}],
            "generationConfig": gen_cfg,
        }
        resp = await asyncio.to_thread(self._post_sync, url, headers, payload, timeout)
        if resp.status_code in (429, 503):
            raise CompilationError(f"TRANSIENT {model} HTTP {resp.status_code}")
        if resp.status_code != 200:
            raise CompilationError(f"Gemini {model} HTTP {resp.status_code}: {resp.text[:250]}")
        data = resp.json()
        parts = data["candidates"][0]["content"]["parts"]
        text_parts = [p["text"] for p in parts if isinstance(p, dict) and "text" in p and not p.get("thought")]
        raw = _strip_fences("".join(text_parts) if text_parts else parts[-1]["text"])
        parsed = json.loads(raw)
        return self._parse_batch_response(parsed, len(items))

    async def _call_openrouter_batch(self, items: List[Dict[str, Any]], timeout: float = 3.5) -> List[Dict[str, Any]]:
        or_key = os.environ.get("OPENROUTER_API_KEY", "").strip()
        if not or_key:
            raise CompilationError("OPENROUTER_API_KEY not set")
        model = os.environ.get("OPENROUTER_MODEL", "openrouter/free")
        payload = {
            "model": model,
            "temperature": 0,
            "messages": [
                {"role": "system", "content": SYSTEM_PROMPT},
                {"role": "user", "content": json.dumps(items, ensure_ascii=False)},
            ],
        }
        # FIX: plain URL (no markdown link syntax)
        resp = await asyncio.to_thread(
            self._post_sync,
            OPENROUTER_URL,
            {"Authorization": f"Bearer {or_key}", "Content-Type": "application/json"},
            payload,
            timeout,
        )
        if resp.status_code in (429, 503):
            raise CompilationError(f"TRANSIENT {model} HTTP {resp.status_code}")
        if resp.status_code != 200:
            raise CompilationError(f"OpenRouter HTTP {resp.status_code}: {resp.text[:250]}")
        data = resp.json()
        raw = _strip_fences(data["choices"][0]["message"]["content"])
        parsed = json.loads(raw)
        return self._parse_batch_response(parsed, len(items))

    def _parse_batch_response(self, parsed: Any, expected_len: int) -> List[Dict[str, Any]]:
        if isinstance(parsed, dict):
            if expected_len == 1 and "when" in parsed:
                return [_validate_compiled_rule(parsed)]
            for v in parsed.values():
                if isinstance(v, list):
                    parsed = v
                    break
        if not isinstance(parsed, list) or len(parsed) != expected_len:
            raise CompilationError(f"Expected list of {expected_len}, got {type(parsed)}: {str(parsed)[:200]}")
        by_idx: Dict[int, Dict[str, Any]] = {}
        for pos, obj in enumerate(parsed):
            if not isinstance(obj, dict):
                raise CompilationError("Batch element not dict")
            idx = obj.get("idx", pos)
            if not isinstance(idx, int) or idx < 0 or idx >= expected_len:
                raise CompilationError(f"Invalid idx {idx}")
            by_idx[idx] = _validate_compiled_rule(obj)
        if len(by_idx) != expected_len:
            raise CompilationError("Missing indices in batch output")
        return [by_idx[i] for i in range(expected_len)]

    async def compile_batch(self, texts: List[str]) -> List[Dict[str, Any]]:
        if not texts:
            return []
        items = [{"idx": i, "text": t} for i, t in enumerate(texts)]
        primary = os.environ.get("GEMINI_MODEL", "gemini-3.5-flash-lite")
        or_key = os.environ.get("OPENROUTER_API_KEY", "").strip() 
        or_model = os.environ.get("OPENROUTER_MODEL", "openrouter/free")

        attempts = []
        if self._next_gemini_key():
            attempts.extend([
                ("gemini", primary, 3.0),
                ("gemini", "gemini-3.5-flash", 2.5),
                ("gemini", "gemini-2.5-flash", 2.0),
                ("gemini", "gemini-3.1-flash-lite", 2.0),
            ])
        attempts.append(("openrouter", or_model, 6.0))

        last_err: Optional[Exception] = None
        for provider, model, to in attempts:
            try:
                if provider == "gemini":
                    return await self._call_gemini_batch(items, model=model, timeout=to)
                or_models = [model] if os.environ.get("OPENROUTER_MODEL") else [
                    "openrouter/free",
                    "google/gemini-2.5-flash-lite",
                    "meta-llama/llama-3.3-70b-instruct:free",
                ]
                or_err = None
                for m_name in or_models:
                    try:
                        payload = {
                            "model": m_name,
                            "temperature": 0,
                            "messages": [
                                {"role": "system", "content": SYSTEM_PROMPT},
                                {"role": "user", "content": json.dumps(items, ensure_ascii=False)},
                            ],
                        }
                        resp = await asyncio.to_thread(
                            self._post_sync,
                            OPENROUTER_URL,
                            {"Authorization": f"Bearer {or_key}", "Content-Type": "application/json"},
                            payload,
                            to,
                        )
                        if resp.status_code in (429, 503):
                            raise CompilationError(f"TRANSIENT {m_name} HTTP {resp.status_code}")
                        if resp.status_code != 200:
                            raise CompilationError(f"OpenRouter {m_name} HTTP {resp.status_code}: {resp.text[:200]}")
                        data = resp.json()
                        raw = _strip_fences(data["choices"][0]["message"]["content"])
                        parsed = json.loads(raw)
                        return self._parse_batch_response(parsed, len(items))
                    except Exception as e_or:
                        or_err = e_or
                        continue
                raise CompilationError(f"OpenRouter fallback failed: {or_err}")
            except Exception as exc:
                last_err = exc
                print(f"[COMPILER_ERROR] attempt provider={provider} model={model}: {exc}")
                continue

        raise CompilationError(f"Batch compilation failed: {last_err}")

    async def compile_ruleset(self, ruleset: Dict[str, Any]) -> Dict[str, Any]:
        raw_rules = ruleset.get("rules", [])
        enabled_rules = [r for r in raw_rules if r.get("enabled", True)]
        enabled_rules.sort(key=lambda r: (r["priority"], r["id"]))

        uncached_texts: List[str] = []
        seen_uncached = set()
        for r in enabled_rules:
            if "when" in r and "then" in r:
                _validate_compiled_rule({
                    "when": r["when"],
                    "then": r["then"],
                    "stop": r.get("stop", False),
                })
                continue
            t = r.get("text")
            if not isinstance(t, str) or not t.strip():
                raise CompilationError("Missing or empty rule text")
            if t not in self._cache and t not in seen_uncached:
                seen_uncached.add(t)
                uncached_texts.append(t)

        if uncached_texts:
            compiled_batch = await self.compile_batch(uncached_texts)
            for t, ast in zip(uncached_texts, compiled_batch):
                self._cache[t] = ast

        compiled_list: List[Dict[str, Any]] = []
        for raw_r in enabled_rules:
            if "when" in raw_r and "then" in raw_r:
                validated = _validate_compiled_rule({
                    "when": raw_r["when"],
                    "then": raw_r["then"],
                    "stop": raw_r.get("stop", False),
                })
                ast = validated
            else:
                ast = self._cache[raw_r["text"]]
            compiled_list.append({
                "id": raw_r["id"],
                "priority": raw_r["priority"],
                "when": ast["when"],
                "then": ast["then"],
                "stop": ast["stop"],
            })

        return {
            "version": ruleset.get("version", ""),
            "default": ruleset.get("default", {"decision": "APPROVE", "reason": "NONE"}),
            "rules": compiled_list,
        }