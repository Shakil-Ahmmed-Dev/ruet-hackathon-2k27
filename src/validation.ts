import {
  AGE_BANDS,
  ENTRY_MODES,
  EVENT_TYPES,
  RAILS,
  SEGMENTS,
  VERDICTS,
  type AccountConfig,
  type BeneficiaryBlock,
  type CounterpartyBlock,
  type CustomerBlock,
  type ErrorCode,
  type EventType,
  type IncomingRuleset,
  type MerchantBlock,
  type NightWatchEvent,
  type SessionConfig,
} from "./types.js";

export type ValidationResult =
  | { ok: true; event: NightWatchEvent; canonicalPayload: string }
  | { ok: false; status: 400; error: ErrorCode };

export interface ParsedDhakaTimestamp {
  epochSec: number;
  dateYmd: string;
  hour: number;
  hourBucket: string;
}

export interface ParsedDateYmd {
  y: number;
  m: number;
  d: number;
  dayNumber: number;
}

const DHAKA_TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\+06:00$/;
const DATE_YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    Number.isFinite(value) &&
    value >= 0
  );
}

function isPositiveInt(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    Number.isFinite(value) &&
    value > 0
  );
}

function isValidCalendarDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1 || d > 31) {
    return false;
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function parseDhakaTimestamp(ts: unknown): ParsedDhakaTimestamp | null {
  if (typeof ts !== "string") {
    return null;
  }
  const match = DHAKA_TS_RE.exec(ts);
  if (!match) {
    return null;
  }
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const h = Number(match[4]);
  const min = Number(match[5]);
  const sec = Number(match[6]);

  if (!isValidCalendarDate(y, m, d)) {
    return null;
  }
  if (h < 0 || h > 23 || min < 0 || min > 59 || sec < 0 || sec > 59) {
    return null;
  }

  const epochSec = Math.floor(Date.UTC(y, m - 1, d, h, min, sec) / 1000) - 6 * 3600;
  return {
    epochSec,
    dateYmd: ts.slice(0, 10),
    hour: h,
    hourBucket: ts.slice(0, 13),
  };
}

export function parseDateYmd(val: unknown): ParsedDateYmd | null {
  if (typeof val !== "string") {
    return null;
  }
  const match = DATE_YMD_RE.exec(val);
  if (!match) {
    return null;
  }
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (!isValidCalendarDate(y, m, d)) {
    return null;
  }
  return {
    y,
    m,
    d,
    dayNumber: Math.floor(Date.UTC(y, m - 1, d) / 86400000),
  };
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalJson(item)).join(",") + "]";
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries: string[] = [];
  for (const key of keys) {
    if (obj[key] !== undefined) {
      entries.push(`${JSON.stringify(key)}:${canonicalJson(obj[key])}`);
    }
  }
  return "{" + entries.join(",") + "}";
}

function fail(error: ErrorCode): ValidationResult {
  return { ok: false, status: 400, error };
}

function hasPresentField(obj: Record<string, unknown>, key: string): boolean {
  return (
    Object.prototype.hasOwnProperty.call(obj, key) &&
    obj[key] !== undefined &&
    obj[key] !== null
  );
}

function requireFields(
  obj: Record<string, unknown>,
  keys: string[]
): ValidationResult | null {
  for (const key of keys) {
    if (!hasPresentField(obj, key)) {
      return fail("MISSING_FIELD");
    }
  }
  return null;
}

function validateCustomer(raw: unknown): CustomerBlock | ValidationResult {
  if (!isPlainObject(raw)) {
    return fail("INVALID_FIELD");
  }
  const missing = requireFields(raw, [
    "id",
    "segment",
    "age_band",
    "account_age_days",
    "last_active_days",
    "avg_monthly_out",
    "home_geo",
  ]);
  if (missing) {
    return missing;
  }
  if (
    typeof raw.id !== "string" ||
    raw.id.length === 0 ||
    typeof raw.segment !== "string" ||
    !SEGMENTS.has(raw.segment) ||
    typeof raw.age_band !== "string" ||
    !AGE_BANDS.has(raw.age_band) ||
    !isNonNegativeInt(raw.account_age_days) ||
    !isNonNegativeInt(raw.last_active_days) ||
    !isNonNegativeInt(raw.avg_monthly_out) ||
    typeof raw.home_geo !== "string"
  ) {
    return fail("INVALID_FIELD");
  }
  return {
    id: raw.id,
    segment: raw.segment as CustomerBlock["segment"],
    age_band: raw.age_band as CustomerBlock["age_band"],
    account_age_days: raw.account_age_days,
    last_active_days: raw.last_active_days,
    avg_monthly_out: raw.avg_monthly_out,
    home_geo: raw.home_geo,
  };
}

function validateSessionConfig(raw: unknown): SessionConfig | ValidationResult {
  if (!isPlainObject(raw)) {
    return fail("INVALID_FIELD");
  }
  const missing = requireFields(raw, [
    "night_start",
    "night_end",
    "hold_capacity_per_hour",
    "gap_timeout_ms",
    "accounts",
    "rules",
  ]);
  if (missing) {
    return missing;
  }
  if (
    !parseDhakaTimestamp(raw.night_start) ||
    !parseDhakaTimestamp(raw.night_end) ||
    !isNonNegativeInt(raw.hold_capacity_per_hour) ||
    !isNonNegativeInt(raw.gap_timeout_ms) ||
    !Array.isArray(raw.accounts) ||
    !isPlainObject(raw.rules)
  ) {
    return fail("INVALID_FIELD");
  }

  const accounts: AccountConfig[] = [];
  for (const item of raw.accounts) {
    if (!isPlainObject(item)) {
      return fail("INVALID_FIELD");
    }
    const acctMissing = requireFields(item, [
      "account_id",
      "customer_id",
      "balance",
    ]);
    if (acctMissing) {
      return acctMissing;
    }
    if (
      typeof item.account_id !== "string" ||
      item.account_id.length === 0 ||
      typeof item.customer_id !== "string" ||
      item.customer_id.length === 0 ||
      !isNonNegativeInt(item.balance)
    ) {
      return fail("INVALID_FIELD");
    }
    accounts.push({
      account_id: item.account_id,
      customer_id: item.customer_id,
      balance: item.balance,
    });
  }

  return {
    night_start: raw.night_start as string,
    night_end: raw.night_end as string,
    hold_capacity_per_hour: raw.hold_capacity_per_hour,
    gap_timeout_ms: raw.gap_timeout_ms,
    accounts,
    rules: raw.rules as unknown as IncomingRuleset,
  };
}

function validateCounterparty(raw: unknown): CounterpartyBlock | ValidationResult {
  if (!isPlainObject(raw)) {
    return fail("INVALID_FIELD");
  }
  const missing = requireFields(raw, ["account_id", "bank", "name"]);
  if (missing) {
    return missing;
  }
  if (!Object.prototype.hasOwnProperty.call(raw, "first_seen")) {
    return fail("MISSING_FIELD");
  }
  if (
    typeof raw.account_id !== "string" ||
    raw.account_id.length === 0 ||
    typeof raw.bank !== "string" ||
    typeof raw.name !== "string"
  ) {
    return fail("INVALID_FIELD");
  }
  if (raw.first_seen !== null && !parseDateYmd(raw.first_seen)) {
    return fail("INVALID_FIELD");
  }
  return {
    account_id: raw.account_id,
    bank: raw.bank,
    name: raw.name,
    first_seen: raw.first_seen as string | null,
  };
}

function validateBeneficiary(raw: unknown): BeneficiaryBlock | ValidationResult {
  if (!isPlainObject(raw)) {
    return fail("INVALID_FIELD");
  }
  const missing = requireFields(raw, ["account_id", "bank", "name"]);
  if (missing) {
    return missing;
  }
  if (
    typeof raw.account_id !== "string" ||
    raw.account_id.length === 0 ||
    typeof raw.bank !== "string" ||
    typeof raw.name !== "string"
  ) {
    return fail("INVALID_FIELD");
  }
  return {
    account_id: raw.account_id,
    bank: raw.bank,
    name: raw.name,
  };
}

function validateMerchant(raw: unknown): MerchantBlock | ValidationResult {
  if (!isPlainObject(raw)) {
    return fail("INVALID_FIELD");
  }
  const missing = requireFields(raw, ["id", "category", "country"]);
  if (missing) {
    return missing;
  }
  if (
    typeof raw.id !== "string" ||
    raw.id.length === 0 ||
    typeof raw.category !== "string" ||
    typeof raw.country !== "string"
  ) {
    return fail("INVALID_FIELD");
  }
  return {
    id: raw.id,
    category: raw.category,
    country: raw.country,
  };
}

function isValidationError(val: unknown): val is ValidationResult {
  return isPlainObject(val) && val.ok === false;
}

export function parseAndValidateRequest(rawText: string): ValidationResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return fail("MALFORMED_JSON");
  }

  if (!isPlainObject(parsed)) {
    return fail("MALFORMED_JSON");
  }

  const envelopeMissing = requireFields(parsed, [
    "session_id",
    "seq",
    "type",
    "ts",
    "received_at",
  ]);
  if (envelopeMissing) {
    return envelopeMissing;
  }

  if (typeof parsed.session_id !== "string" || parsed.session_id.length === 0) {
    return fail("INVALID_FIELD");
  }
  if (!isPositiveInt(parsed.seq)) {
    return fail("INVALID_FIELD");
  }
  if (typeof parsed.type !== "string") {
    return fail("INVALID_FIELD");
  }
  if (!EVENT_TYPES.has(parsed.type as EventType)) {
    return fail("UNKNOWN_TYPE");
  }

  const parsedTs = parseDhakaTimestamp(parsed.ts);
  const parsedReceivedAt = parseDhakaTimestamp(parsed.received_at);
  if (!parsedTs || !parsedReceivedAt) {
    return fail("INVALID_FIELD");
  }

  const eventType = parsed.type as EventType;
  if (eventType === "SESSION_START" && parsed.seq !== 1) {
    return fail("INVALID_FIELD");
  }

  const event: NightWatchEvent = {
    session_id: parsed.session_id,
    seq: parsed.seq,
    type: eventType,
    ts: parsed.ts as string,
    received_at: parsed.received_at as string,
    tsEpochSec: parsedTs.epochSec,
    dhakaDate: parsedTs.dateYmd,
    dhakaHour: parsedTs.hour,
    dhakaHourBucket: parsedTs.hourBucket,
    raw: parsed,
  };

  switch (eventType) {
    case "SESSION_END": {
      break;
    }

    case "SESSION_START": {
      const missing = requireFields(parsed, ["config"]);
      if (missing) return missing;
      const cfg = validateSessionConfig(parsed.config);
      if (isValidationError(cfg)) return cfg;
      event.config = cfg;
      break;
    }

    case "RULES_UPDATE": {
      const missing = requireFields(parsed, ["rules"]);
      if (missing) return missing;
      if (!isPlainObject(parsed.rules)) return fail("INVALID_FIELD");
      event.rules = parsed.rules as unknown as IncomingRuleset;
      break;
    }

    case "ANALYST_VERDICT": {
      const missing = requireFields(parsed, ["ref_seq", "verdict"]);
      if (missing) return missing;
      if (
        !isPositiveInt(parsed.ref_seq) ||
        typeof parsed.verdict !== "string" ||
        !VERDICTS.has(parsed.verdict)
      ) {
        return fail("INVALID_FIELD");
      }
      event.ref_seq = parsed.ref_seq;
      event.verdict = parsed.verdict as NightWatchEvent["verdict"];
      break;
    }

    case "SIM_SWAP": {
      const missing = requireFields(parsed, ["customer"]);
      if (missing) return missing;
      const customer = validateCustomer(parsed.customer);
      if (isValidationError(customer)) return customer;
      event.customer = customer;
      break;
    }

    case "LOGIN": {
      const missing = requireFields(parsed, [
        "customer",
        "device_id",
        "geo",
        "success",
      ]);
      if (missing) return missing;
      const customer = validateCustomer(parsed.customer);
      if (isValidationError(customer)) return customer;
      if (
        typeof parsed.device_id !== "string" ||
        parsed.device_id.length === 0 ||
        typeof parsed.geo !== "string" ||
        typeof parsed.success !== "boolean"
      ) {
        return fail("INVALID_FIELD");
      }
      event.customer = customer;
      event.device_id = parsed.device_id;
      event.geo = parsed.geo;
      event.success = parsed.success;
      break;
    }

    case "DEVICE_CHANGE": {
      const missing = requireFields(parsed, [
        "customer",
        "old_device_id",
        "new_device_id",
      ]);
      if (missing) return missing;
      const customer = validateCustomer(parsed.customer);
      if (isValidationError(customer)) return customer;
      if (
        typeof parsed.old_device_id !== "string" ||
        parsed.old_device_id.length === 0 ||
        typeof parsed.new_device_id !== "string" ||
        parsed.new_device_id.length === 0
      ) {
        return fail("INVALID_FIELD");
      }
      event.customer = customer;
      event.old_device_id = parsed.old_device_id;
      event.new_device_id = parsed.new_device_id;
      break;
    }

    case "PASSWORD_RESET": {
      const missing = requireFields(parsed, ["customer", "device_id", "method"]);
      if (missing) return missing;
      const customer = validateCustomer(parsed.customer);
      if (isValidationError(customer)) return customer;
      if (
        typeof parsed.device_id !== "string" ||
        parsed.device_id.length === 0 ||
        typeof parsed.method !== "string" ||
        parsed.method.length === 0
      ) {
        return fail("INVALID_FIELD");
      }
      event.customer = customer;
      event.device_id = parsed.device_id;
      event.method = parsed.method;
      break;
    }

    case "BENEFICIARY_ADD": {
      const missing = requireFields(parsed, ["customer", "beneficiary"]);
      if (missing) return missing;
      const customer = validateCustomer(parsed.customer);
      if (isValidationError(customer)) return customer;
      const beneficiary = validateBeneficiary(parsed.beneficiary);
      if (isValidationError(beneficiary)) return beneficiary;
      event.customer = customer;
      event.beneficiary = beneficiary;
      break;
    }

    case "SALARY_CREDIT": {
      const missing = requireFields(parsed, [
        "customer",
        "account_id",
        "amount",
        "source",
      ]);
      if (missing) return missing;
      const customer = validateCustomer(parsed.customer);
      if (isValidationError(customer)) return customer;
      if (
        typeof parsed.account_id !== "string" ||
        parsed.account_id.length === 0 ||
        !isPositiveInt(parsed.amount) ||
        typeof parsed.source !== "string"
      ) {
        return fail("INVALID_FIELD");
      }
      event.customer = customer;
      event.account_id = parsed.account_id;
      event.amount = parsed.amount;
      event.source = parsed.source;
      break;
    }

    case "REMITTANCE_IN": {
      const missing = requireFields(parsed, [
        "customer",
        "account_id",
        "amount",
        "source_country",
      ]);
      if (missing) return missing;
      const customer = validateCustomer(parsed.customer);
      if (isValidationError(customer)) return customer;
      if (
        typeof parsed.account_id !== "string" ||
        parsed.account_id.length === 0 ||
        !isPositiveInt(parsed.amount) ||
        typeof parsed.source_country !== "string"
      ) {
        return fail("INVALID_FIELD");
      }
      event.customer = customer;
      event.account_id = parsed.account_id;
      event.amount = parsed.amount;
      event.source_country = parsed.source_country;
      break;
    }

    case "BILL_PAY": {
      const missing = requireFields(parsed, [
        "customer",
        "account_id",
        "amount",
        "biller_category",
      ]);
      if (missing) return missing;
      const customer = validateCustomer(parsed.customer);
      if (isValidationError(customer)) return customer;
      if (
        typeof parsed.account_id !== "string" ||
        parsed.account_id.length === 0 ||
        !isPositiveInt(parsed.amount) ||
        typeof parsed.biller_category !== "string"
      ) {
        return fail("INVALID_FIELD");
      }
      event.customer = customer;
      event.account_id = parsed.account_id;
      event.amount = parsed.amount;
      event.biller_category = parsed.biller_category;
      break;
    }

    case "CARD_TXN": {
      const missing = requireFields(parsed, [
        "customer",
        "account_id",
        "amount",
        "card_id",
        "merchant",
        "entry_mode",
      ]);
      if (missing) return missing;
      const customer = validateCustomer(parsed.customer);
      if (isValidationError(customer)) return customer;
      const merchant = validateMerchant(parsed.merchant);
      if (isValidationError(merchant)) return merchant;
      if (
        typeof parsed.account_id !== "string" ||
        parsed.account_id.length === 0 ||
        !isPositiveInt(parsed.amount) ||
        typeof parsed.card_id !== "string" ||
        parsed.card_id.length === 0 ||
        typeof parsed.entry_mode !== "string" ||
        !ENTRY_MODES.has(parsed.entry_mode)
      ) {
        return fail("INVALID_FIELD");
      }
      event.customer = customer;
      event.account_id = parsed.account_id;
      event.amount = parsed.amount;
      event.card_id = parsed.card_id;
      event.merchant = merchant;
      event.entry_mode = parsed.entry_mode as NightWatchEvent["entry_mode"];
      break;
    }

    case "MFS_CASHOUT": {
      const missing = requireFields(parsed, [
        "customer",
        "account_id",
        "amount",
        "agent_id",
        "geo",
      ]);
      if (missing) return missing;
      const customer = validateCustomer(parsed.customer);
      if (isValidationError(customer)) return customer;
      if (
        typeof parsed.account_id !== "string" ||
        parsed.account_id.length === 0 ||
        !isPositiveInt(parsed.amount) ||
        typeof parsed.agent_id !== "string" ||
        parsed.agent_id.length === 0 ||
        typeof parsed.geo !== "string"
      ) {
        return fail("INVALID_FIELD");
      }
      if (
        parsed.memo !== undefined &&
        parsed.memo !== null &&
        typeof parsed.memo !== "string"
      ) {
        return fail("INVALID_FIELD");
      }
      event.customer = customer;
      event.account_id = parsed.account_id;
      event.amount = parsed.amount;
      event.agent_id = parsed.agent_id;
      event.geo = parsed.geo;
      event.memo = parsed.memo as string | null | undefined;
      break;
    }

    case "TRANSFER": {
      const missing = requireFields(parsed, [
        "customer",
        "account_id",
        "amount",
        "rail",
        "device_id",
        "geo",
        "counterparty",
      ]);
      if (missing) return missing;
      const customer = validateCustomer(parsed.customer);
      if (isValidationError(customer)) return customer;
      const counterparty = validateCounterparty(parsed.counterparty);
      if (isValidationError(counterparty)) return counterparty;
      if (
        typeof parsed.account_id !== "string" ||
        parsed.account_id.length === 0 ||
        !isPositiveInt(parsed.amount) ||
        typeof parsed.rail !== "string" ||
        !RAILS.has(parsed.rail) ||
        typeof parsed.device_id !== "string" ||
        parsed.device_id.length === 0 ||
        typeof parsed.geo !== "string"
      ) {
        return fail("INVALID_FIELD");
      }
      if (
        parsed.memo !== undefined &&
        parsed.memo !== null &&
        typeof parsed.memo !== "string"
      ) {
        return fail("INVALID_FIELD");
      }
      event.customer = customer;
      event.account_id = parsed.account_id;
      event.amount = parsed.amount;
      event.rail = parsed.rail as NightWatchEvent["rail"];
      event.device_id = parsed.device_id;
      event.geo = parsed.geo;
      event.counterparty = counterparty;
      event.memo = parsed.memo as string | null | undefined;
      break;
    }
  }

  return {
    ok: true,
    event,
    canonicalPayload: canonicalJson(parsed),
  };
}
