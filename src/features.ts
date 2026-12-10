import {
  MONEY_OUT_TYPES,
  type CompiledRuleset,
  type Condition,
  type EventType,
  type FactValue,
  type NightWatchEvent,
} from "./types.js";
import { parseDateYmd } from "./validation.js";

export const EVENT_FIELD_KEYWORDS = new Set<string>([
  "event.type",
  "event.amount",
  "event.account_id",
  "event.customer.id",
  "event.customer.segment",
  "event.customer.age_band",
  "event.customer.account_age_days",
  "event.customer.last_active_days",
  "event.customer.avg_monthly_out",
  "event.customer.home_geo",
  "event.geo",
  "event.device_id",
  "event.rail",
  "event.memo",
  "event.counterparty.account_id",
  "event.counterparty.bank",
  "event.counterparty.name",
  "event.counterparty.first_seen",
  "event.agent_id",
  "event.card_id",
  "event.merchant.id",
  "event.merchant.category",
  "event.merchant.country",
  "event.entry_mode",
  "event.biller_category",
  "event.source",
  "event.source_country",
  "event.success",
  "event.old_device_id",
  "event.new_device_id",
  "event.method",
  "event.beneficiary.account_id",
  "event.beneficiary.bank",
  "event.beneficiary.name",
  "event.ref_seq",
  "event.verdict",
]);

export const BUILTIN_FACT_KEYWORDS = new Set<string>([
  "account.balance",
  "txn.hour",
  "txn.geo_is_home",
  "txn.amount_pct_of_monthly_avg",
  "counterparty.is_new",
  "counterparty.first_seen_days",
  "counterparty.confirmed_fraud",
  "counterparty.mins_since_beneficiary_add",
]);

type KeyPath =
  | "account_id"
  | "customer.id"
  | "card_id"
  | "device_id"
  | "counterparty.account_id";

interface FeatureSpec {
  kind: "count" | "sum" | "max" | "distinct" | "latest_field" | "mins_since";
  eventTypes: Set<EventType>;
  keyPath: KeyPath;
  windowMins?: number;
  includeCurrent?: boolean;
  fieldPath?: string;
  filter?: (ev: NightWatchEvent) => boolean;
  emptyValue: 0 | null;
}

const OUTGOING_TYPES = new Set<EventType>([
  "TRANSFER",
  "MFS_CASHOUT",
  "CARD_TXN",
  "BILL_PAY",
]);
const TRANSFER_ONLY = new Set<EventType>(["TRANSFER"]);
const MFS_ONLY = new Set<EventType>(["MFS_CASHOUT"]);
const CARD_ONLY = new Set<EventType>(["CARD_TXN"]);
const BILL_ONLY = new Set<EventType>(["BILL_PAY"]);
const LOGIN_ONLY = new Set<EventType>(["LOGIN"]);
const DEVICE_CHANGE_ONLY = new Set<EventType>(["DEVICE_CHANGE"]);
const PASSWORD_RESET_ONLY = new Set<EventType>(["PASSWORD_RESET"]);
const SIM_SWAP_ONLY = new Set<EventType>(["SIM_SWAP"]);
const TRANSFER_OR_MFS = new Set<EventType>(["TRANSFER", "MFS_CASHOUT"]);
const TRANSFER_OR_LOGIN = new Set<EventType>(["TRANSFER", "LOGIN"]);

function countSpec(
  eventTypes: Set<EventType>,
  keyPath: KeyPath,
  windowMins: number,
  filter?: (ev: NightWatchEvent) => boolean
): FeatureSpec {
  return {
    kind: "count",
    eventTypes,
    keyPath,
    windowMins,
    includeCurrent: false,
    filter,
    emptyValue: 0,
  };
}

function sumSpec(
  eventTypes: Set<EventType>,
  keyPath: KeyPath,
  windowMins: number,
  includeCurrent = false,
  filter?: (ev: NightWatchEvent) => boolean
): FeatureSpec {
  return {
    kind: "sum",
    eventTypes,
    keyPath,
    windowMins,
    includeCurrent,
    fieldPath: "amount",
    filter,
    emptyValue: 0,
  };
}

function maxSpec(
  eventTypes: Set<EventType>,
  keyPath: KeyPath,
  windowMins: number,
  includeCurrent = false
): FeatureSpec {
  return {
    kind: "max",
    eventTypes,
    keyPath,
    windowMins,
    includeCurrent,
    fieldPath: "amount",
    emptyValue: null,
  };
}

function distinctSpec(
  eventTypes: Set<EventType>,
  keyPath: KeyPath,
  windowMins: number,
  fieldPath: string,
  includeCurrent: boolean
): FeatureSpec {
  return {
    kind: "distinct",
    eventTypes,
    keyPath,
    windowMins,
    includeCurrent,
    fieldPath,
    emptyValue: 0,
  };
}

function latestFieldSpec(
  eventTypes: Set<EventType>,
  keyPath: KeyPath,
  fieldPath: string
): FeatureSpec {
  return {
    kind: "latest_field",
    eventTypes,
    keyPath,
    fieldPath,
    emptyValue: null,
  };
}

function minsSinceSpec(
  eventTypes: Set<EventType>,
  keyPath: KeyPath,
  filter?: (ev: NightWatchEvent) => boolean
): FeatureSpec {
  return {
    kind: "mins_since",
    eventTypes,
    keyPath,
    filter,
    emptyValue: null,
  };
}

export const FEATURE_SPECS: Record<string, FeatureSpec> = {
  "f.agents_90m": distinctSpec(MFS_ONLY, "account_id", 90, "agent_id", true),
  "f.bills_20m": countSpec(BILL_ONLY, "account_id", 20),
  "f.card_30m": countSpec(CARD_ONLY, "card_id", 30),
  "f.card_cnt_5m": countSpec(CARD_ONLY, "card_id", 5),
  "f.card_count_10m": countSpec(CARD_ONLY, "card_id", 10),
  "f.card_max_120m": maxSpec(CARD_ONLY, "card_id", 120, true),
  "f.card_max_30m": maxSpec(CARD_ONLY, "card_id", 30, false),
  "f.card_txn_15m": countSpec(CARD_ONLY, "card_id", 15),
  "f.cash_count_60m": countSpec(MFS_ONLY, "customer.id", 60),
  "f.cash_max_45m": maxSpec(MFS_ONLY, "account_id", 45, false),
  "f.cashouts_10m": countSpec(MFS_ONLY, "account_id", 10),
  "f.cp_senders_30m": distinctSpec(
    TRANSFER_ONLY,
    "counterparty.account_id",
    30,
    "account_id",
    true
  ),
  "f.cust_amt_60m": sumSpec(TRANSFER_OR_LOGIN, "customer.id", 60, false),
  "f.dev_big_60m": countSpec(
    TRANSFER_OR_MFS,
    "device_id",
    60,
    (ev) => typeof ev.amount === "number" && ev.amount >= 10000
  ),
  "f.dev_fail_30m": countSpec(
    LOGIN_ONLY,
    "device_id",
    30,
    (ev) => ev.success === false
  ),
  "f.dev_people_60m": distinctSpec(
    TRANSFER_OR_LOGIN,
    "device_id",
    60,
    "customer.id",
    false
  ),
  "f.devices_60m": distinctSpec(
    LOGIN_ONLY,
    "customer.id",
    60,
    "device_id",
    false
  ),
  "f.failed_25m": countSpec(
    LOGIN_ONLY,
    "customer.id",
    25,
    (ev) => ev.success === false
  ),
  "f.failed_logins_20m": countSpec(
    LOGIN_ONLY,
    "customer.id",
    20,
    (ev) => ev.success === false
  ),
  "f.failed_logins_30m": countSpec(
    LOGIN_ONLY,
    "customer.id",
    30,
    (ev) => ev.success === false
  ),
  "f.failed_logins_45m": countSpec(
    LOGIN_ONLY,
    "customer.id",
    45,
    (ev) => ev.success === false
  ),
  "f.failed_logins_60m": countSpec(
    LOGIN_ONLY,
    "customer.id",
    60,
    (ev) => ev.success === false
  ),
  "f.last_memo": latestFieldSpec(TRANSFER_ONLY, "account_id", "memo"),
  "f.last_out_memo": latestFieldSpec(TRANSFER_OR_MFS, "account_id", "memo"),
  "f.last_reset_method": latestFieldSpec(
    PASSWORD_RESET_ONLY,
    "customer.id",
    "method"
  ),
  "f.mins_since_device_change": minsSinceSpec(
    DEVICE_CHANGE_ONLY,
    "customer.id"
  ),
  "f.mins_since_fail": minsSinceSpec(
    LOGIN_ONLY,
    "customer.id",
    (ev) => ev.success === false
  ),
  "f.mins_since_login": minsSinceSpec(
    LOGIN_ONLY,
    "customer.id",
    (ev) => ev.success === true
  ),
  "f.mins_since_out": minsSinceSpec(OUTGOING_TYPES, "account_id"),
  "f.mins_since_reset": minsSinceSpec(PASSWORD_RESET_ONLY, "customer.id"),
  "f.mins_since_sim_swap": minsSinceSpec(SIM_SWAP_ONLY, "customer.id"),
  "f.new_device": latestFieldSpec(
    DEVICE_CHANGE_ONLY,
    "customer.id",
    "new_device_id"
  ),
  "f.out_cnt_60m": countSpec(OUTGOING_TYPES, "account_id", 60),
  "f.out_count_10m": countSpec(OUTGOING_TYPES, "account_id", 10),
  "f.out_count_15m": countSpec(OUTGOING_TYPES, "account_id", 15),
  "f.out_count_20m": countSpec(OUTGOING_TYPES, "account_id", 20),
  "f.out_count_25m": countSpec(OUTGOING_TYPES, "account_id", 25),
  "f.out_count_30m": countSpec(OUTGOING_TYPES, "account_id", 30),
  "f.out_new_sum_90m": sumSpec(
    TRANSFER_ONLY,
    "account_id",
    90,
    false,
    (ev) => ev.counterparty !== undefined && ev.counterparty.first_seen === null
  ),
  "f.out_sum_30m_inc": sumSpec(OUTGOING_TYPES, "account_id", 30, true),
  "f.out_sum_15m": sumSpec(OUTGOING_TYPES, "account_id", 15, false),
  "f.out_sum_30m": sumSpec(OUTGOING_TYPES, "account_id", 30, false),
  "f.out_sum_60m": sumSpec(OUTGOING_TYPES, "account_id", 60, false),
  "f.out_sum_90m": sumSpec(OUTGOING_TYPES, "account_id", 90, false),
  "f.payers_60m": distinctSpec(
    TRANSFER_ONLY,
    "counterparty.account_id",
    60,
    "account_id",
    false
  ),
  "f.senders_15m": distinctSpec(
    TRANSFER_ONLY,
    "counterparty.account_id",
    15,
    "account_id",
    true
  ),
  "f.senders_to_cp_60m": distinctSpec(
    TRANSFER_ONLY,
    "counterparty.account_id",
    60,
    "account_id",
    true
  ),
  "f.small_card_10m": countSpec(
    CARD_ONLY,
    "card_id",
    10,
    (ev) => typeof ev.amount === "number" && ev.amount <= 100
  ),
  "f.tr_max_60m": maxSpec(TRANSFER_ONLY, "account_id", 60, false),
};

export interface FactResolutionContext {
  history: NightWatchEvent[];
  accountBalanceBefore: number;
  confirmedFraudPayees: Set<string>;
}

function readRawDottedPath(
  obj: Record<string, unknown>,
  path: string
): unknown {
  const parts = path.split(".");
  let curr: unknown = obj;
  for (const part of parts) {
    if (
      typeof curr !== "object" ||
      curr === null ||
      Array.isArray(curr) ||
      !Object.prototype.hasOwnProperty.call(curr, part)
    ) {
      return undefined;
    }
    curr = (curr as Record<string, unknown>)[part];
  }
  if (curr === null || curr === undefined) {
    return undefined;
  }
  if (typeof curr === "object") {
    return undefined;
  }
  return curr;
}

function getEventKeyValue(ev: NightWatchEvent, keyPath: KeyPath): string | null {
  switch (keyPath) {
    case "account_id":
      return ev.account_id ?? null;
    case "customer.id":
      return ev.customer?.id ?? null;
    case "card_id":
      return ev.card_id ?? null;
    case "device_id":
      return ev.device_id ?? null;
    case "counterparty.account_id":
      return ev.counterparty?.account_id ?? null;
  }
}

export function resolveEventField(
  event: NightWatchEvent,
  keyword: string
): FactValue | undefined {
  if (!EVENT_FIELD_KEYWORDS.has(keyword)) {
    return undefined;
  }
  const path = keyword.slice("event.".length);
  const val = readRawDottedPath(event.raw, path);
  if (
    typeof val === "string" ||
    typeof val === "number" ||
    typeof val === "boolean"
  ) {
    return val;
  }
  return undefined;
}

export function resolveBuiltinFact(
  event: NightWatchEvent,
  keyword: string,
  ctx: FactResolutionContext
): FactValue | null {
  const isMoneyOut = MONEY_OUT_TYPES.has(event.type);

  switch (keyword) {
    case "account.balance":
      return isMoneyOut ? ctx.accountBalanceBefore : null;

    case "txn.hour":
      return isMoneyOut ? event.dhakaHour : null;

    case "txn.geo_is_home":
      if (!isMoneyOut || event.geo === undefined || !event.customer) {
        return null;
      }
      return event.geo === event.customer.home_geo;

    case "txn.amount_pct_of_monthly_avg": {
      if (!isMoneyOut || event.amount === undefined || !event.customer) {
        return null;
      }
      const denom = Math.max(1, event.customer.avg_monthly_out);
      const result = (BigInt(event.amount) * 100n) / BigInt(denom);
      return Number(result);
    }

    case "counterparty.is_new":
      if (event.type !== "TRANSFER" || !event.counterparty) {
        return null;
      }
      return event.counterparty.first_seen === null;

    case "counterparty.first_seen_days": {
      if (
        event.type !== "TRANSFER" ||
        !event.counterparty ||
        event.counterparty.first_seen === null
      ) {
        return null;
      }
      const firstSeen = parseDateYmd(event.counterparty.first_seen);
      const currentDate = parseDateYmd(event.dhakaDate);
      if (!firstSeen || !currentDate) {
        return null;
      }
      return currentDate.dayNumber - firstSeen.dayNumber;
    }

    case "counterparty.confirmed_fraud":
      if (event.type !== "TRANSFER" || !event.counterparty) {
        return null;
      }
      return ctx.confirmedFraudPayees.has(event.counterparty.account_id);

    case "counterparty.mins_since_beneficiary_add": {
      if (
        event.type !== "TRANSFER" ||
        !event.counterparty ||
        !event.customer
      ) {
        return null;
      }
      const customerId = event.customer.id;
      const payeeId = event.counterparty.account_id;
      for (let i = ctx.history.length - 1; i >= 0; i--) {
        const past = ctx.history[i];
        if (
          past.type === "BENEFICIARY_ADD" &&
          past.customer?.id === customerId &&
          past.beneficiary?.account_id === payeeId
        ) {
          return Math.floor((event.tsEpochSec - past.tsEpochSec) / 60);
        }
      }
      return null;
    }

    default:
      return null;
  }
}

export function resolveFeature(
  event: NightWatchEvent,
  keyword: string,
  ctx: FactResolutionContext
): FactValue | null {
  const spec = FEATURE_SPECS[keyword];
  if (!spec) {
    return null;
  }

  const currentKey = getEventKeyValue(event, spec.keyPath);
  if (currentKey === null) {
    return null;
  }

  const { history } = ctx;

  if (spec.kind === "mins_since") {
    for (let i = history.length - 1; i >= 0; i--) {
      const past = history[i];
      if (!spec.eventTypes.has(past.type)) continue;
      if (getEventKeyValue(past, spec.keyPath) !== currentKey) continue;
      if (spec.filter && !spec.filter(past)) continue;
      return Math.floor((event.tsEpochSec - past.tsEpochSec) / 60);
    }
    return null;
  }

  if (spec.kind === "latest_field") {
    for (let i = history.length - 1; i >= 0; i--) {
      const past = history[i];
      if (!spec.eventTypes.has(past.type)) continue;
      if (getEventKeyValue(past, spec.keyPath) !== currentKey) continue;
      if (spec.filter && !spec.filter(past)) continue;
      const val = readRawDottedPath(past.raw, spec.fieldPath!);
      if (
        typeof val === "string" ||
        typeof val === "number" ||
        typeof val === "boolean"
      ) {
        return val;
      }
      return null;
    }
    return null;
  }

  const windowStartSec = event.tsEpochSec - (spec.windowMins ?? 0) * 60;
  const windowEndSec = event.tsEpochSec;

  const matchesBase = (ev: NightWatchEvent): boolean => {
    if (!spec.eventTypes.has(ev.type)) return false;
    if (getEventKeyValue(ev, spec.keyPath) !== currentKey) return false;
    if (ev.tsEpochSec < windowStartSec || ev.tsEpochSec > windowEndSec) {
      return false;
    }
    if (spec.filter && !spec.filter(ev)) return false;
    return true;
  };

  if (spec.kind === "count") {
    let count = 0;
    for (let i = history.length - 1; i >= 0; i--) {
      const past = history[i];
      if (past.tsEpochSec < windowStartSec) break;
      if (matchesBase(past)) {
        count++;
      }
    }
    if (spec.includeCurrent && matchesBase(event)) {
      count++;
    }
    return count;
  }

  if (spec.kind === "sum") {
    let sum = 0;
    const accumulate = (ev: NightWatchEvent): void => {
      if (!matchesBase(ev)) return;
      const val = readRawDottedPath(ev.raw, spec.fieldPath!);
      if (typeof val === "number") {
        sum += val;
      }
    };
    for (let i = history.length - 1; i >= 0; i--) {
      const past = history[i];
      if (past.tsEpochSec < windowStartSec) break;
      accumulate(past);
    }
    if (spec.includeCurrent) {
      accumulate(event);
    }
    return sum;
  }

  if (spec.kind === "max") {
    let maxVal: number | null = null;
    const consider = (ev: NightWatchEvent): void => {
      if (!matchesBase(ev)) return;
      const val = readRawDottedPath(ev.raw, spec.fieldPath!);
      if (typeof val === "number") {
        if (maxVal === null || val > maxVal) {
          maxVal = val;
        }
      }
    };
    for (let i = history.length - 1; i >= 0; i--) {
      const past = history[i];
      if (past.tsEpochSec < windowStartSec) break;
      consider(past);
    }
    if (spec.includeCurrent) {
      consider(event);
    }
    return maxVal;
  }

  if (spec.kind === "distinct") {
    const distinct = new Set<string>();
    const addVal = (ev: NightWatchEvent): void => {
      if (!matchesBase(ev)) return;
      const val = readRawDottedPath(ev.raw, spec.fieldPath!);
      if (val !== undefined) {
        distinct.add(`${typeof val}:${String(val)}`);
      }
    };
    for (let i = history.length - 1; i >= 0; i--) {
      const past = history[i];
      if (past.tsEpochSec < windowStartSec) break;
      addVal(past);
    }
    if (spec.includeCurrent) {
      addVal(event);
    }
    return distinct.size;
  }

  return null;
}

function collectConditionFacts(cond: Condition, out: Set<string>): void {
  if ("all" in cond) {
    for (const child of cond.all) {
      collectConditionFacts(child, out);
    }
    return;
  }
  if ("any" in cond) {
    for (const child of cond.any) {
      collectConditionFacts(child, out);
    }
    return;
  }
  if ("not" in cond) {
    collectConditionFacts(cond.not, out);
    return;
  }
  if (
    BUILTIN_FACT_KEYWORDS.has(cond.fact) ||
    Object.prototype.hasOwnProperty.call(FEATURE_SPECS, cond.fact)
  ) {
    out.add(cond.fact);
  }
}

export function collectLiveRuleFacts(ruleset: CompiledRuleset): string[] {
  const factNames = new Set<string>();
  for (const rule of ruleset.rules) {
    if (!rule.enabled) continue;
    collectConditionFacts(rule.when, factNames);
  }
  return Array.from(factNames);
}

export function resolveAnyFact(
  event: NightWatchEvent,
  keyword: string,
  ctx: FactResolutionContext,
  computedCache?: Map<string, FactValue>
): FactValue | undefined {
  if (EVENT_FIELD_KEYWORDS.has(keyword)) {
    return resolveEventField(event, keyword);
  }
  if (computedCache && computedCache.has(keyword)) {
    const cached = computedCache.get(keyword);
    return cached === null ? undefined : cached;
  }
  if (BUILTIN_FACT_KEYWORDS.has(keyword)) {
    const val = resolveBuiltinFact(event, keyword, ctx);
    computedCache?.set(keyword, val);
    return val === null ? undefined : val;
  }
  if (Object.prototype.hasOwnProperty.call(FEATURE_SPECS, keyword)) {
    const val = resolveFeature(event, keyword, ctx);
    computedCache?.set(keyword, val);
    return val === null ? undefined : val;
  }
  return undefined;
}
