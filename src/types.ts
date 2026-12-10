export const EVENT_TYPES = new Set([
  "ANALYST_VERDICT",
  "BENEFICIARY_ADD",
  "BILL_PAY",
  "CARD_TXN",
  "DEVICE_CHANGE",
  "LOGIN",
  "MFS_CASHOUT",
  "PASSWORD_RESET",
  "REMITTANCE_IN",
  "RULES_UPDATE",
  "SALARY_CREDIT",
  "SESSION_END",
  "SESSION_START",
  "SIM_SWAP",
  "TRANSFER",
] as const);

export type EventType =
  | "ANALYST_VERDICT"
  | "BENEFICIARY_ADD"
  | "BILL_PAY"
  | "CARD_TXN"
  | "DEVICE_CHANGE"
  | "LOGIN"
  | "MFS_CASHOUT"
  | "PASSWORD_RESET"
  | "REMITTANCE_IN"
  | "RULES_UPDATE"
  | "SALARY_CREDIT"
  | "SESSION_END"
  | "SESSION_START"
  | "SIM_SWAP"
  | "TRANSFER";

export const MONEY_IN_TYPES = new Set<EventType>([
  "SALARY_CREDIT",
  "REMITTANCE_IN",
]);

export const MONEY_OUT_TYPES = new Set<EventType>([
  "TRANSFER",
  "MFS_CASHOUT",
  "CARD_TXN",
  "BILL_PAY",
]);

export type Decision = "APPROVE" | "HOLD" | "DECLINE";
export type ResponseDecision = Decision | "ACK";

export const DECISIONS = new Set<string>(["APPROVE", "HOLD", "DECLINE"]);

export type FraudReason =
  | "ACCOUNT_TAKEOVER"
  | "MULE_ACTIVITY"
  | "SOCIAL_ENGINEERING_SCAM"
  | "CARD_TESTING"
  | "DORMANT_REACTIVATION"
  | "NONE";

export const FRAUD_REASONS = new Set<string>([
  "ACCOUNT_TAKEOVER",
  "MULE_ACTIVITY",
  "SOCIAL_ENGINEERING_SCAM",
  "CARD_TESTING",
  "DORMANT_REACTIVATION",
  "NONE",
]);

export type SystemReason =
  | "ACCOUNT_FROZEN"
  | "INSUFFICIENT_FUNDS"
  | "HOLD_CAPACITY_EXCEEDED";

export type Segment =
  | "STUDENT"
  | "SALARIED"
  | "BUSINESS"
  | "ELDERLY"
  | "EXPAT_FAMILY"
  | "GENERAL";

export const SEGMENTS = new Set<string>([
  "STUDENT",
  "SALARIED",
  "BUSINESS",
  "ELDERLY",
  "EXPAT_FAMILY",
  "GENERAL",
]);

export type AgeBand = "18-25" | "26-35" | "36-45" | "46-59" | "60+";

export const AGE_BANDS = new Set<string>([
  "18-25",
  "26-35",
  "36-45",
  "46-59",
  "60+",
]);

export type Rail = "NPSB" | "BEFTN" | "RTGS" | "INTERNAL";

export const RAILS = new Set<string>(["NPSB", "BEFTN", "RTGS", "INTERNAL"]);

export type EntryMode = "ONLINE" | "POS";

export const ENTRY_MODES = new Set<string>(["ONLINE", "POS"]);

export type Verdict = "FRAUD" | "LEGIT";

export const VERDICTS = new Set<string>(["FRAUD", "LEGIT"]);

export type ErrorCode =
  | "MALFORMED_JSON"
  | "MISSING_FIELD"
  | "INVALID_FIELD"
  | "UNKNOWN_TYPE"
  | "UNKNOWN_SESSION"
  | "UNKNOWN_ACCOUNT"
  | "PAYLOAD_MISMATCH"
  | "STALE_SEQ"
  | "COMPILATION_FAILED";

export interface CustomerBlock {
  id: string;
  segment: Segment;
  age_band: AgeBand;
  account_age_days: number;
  last_active_days: number;
  avg_monthly_out: number;
  home_geo: string;
}

export interface CounterpartyBlock {
  account_id: string;
  bank: string;
  name: string;
  first_seen: string | null;
}

export interface BeneficiaryBlock {
  account_id: string;
  bank: string;
  name: string;
}

export interface MerchantBlock {
  id: string;
  category: string;
  country: string;
}

export interface AccountConfig {
  account_id: string;
  customer_id: string;
  balance: number;
}

export interface SessionConfig {
  night_start: string;
  night_end: string;
  hold_capacity_per_hour: number;
  gap_timeout_ms: number;
  accounts: AccountConfig[];
  rules: IncomingRuleset;
}

export interface NightWatchEvent {
  session_id: string;
  seq: number;
  type: EventType;
  ts: string;
  received_at: string;
  tsEpochSec: number;
  dhakaDate: string;
  dhakaHour: number;
  dhakaHourBucket: string;
  customer?: CustomerBlock;
  account_id?: string;
  amount?: number;
  rail?: Rail;
  device_id?: string;
  geo?: string;
  memo?: string | null;
  counterparty?: CounterpartyBlock;
  agent_id?: string;
  card_id?: string;
  merchant?: MerchantBlock;
  entry_mode?: EntryMode;
  biller_category?: string;
  source?: string;
  source_country?: string;
  success?: boolean;
  old_device_id?: string;
  new_device_id?: string;
  method?: string;
  beneficiary?: BeneficiaryBlock;
  ref_seq?: number;
  verdict?: Verdict;
  config?: SessionConfig;
  rules?: IncomingRuleset;
  raw: Record<string, unknown>;
}

export type Operator =
  | "eq"
  | "neq"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "in"
  | "not_in"
  | "contains_any"
  | "is_missing";

export const OPERATORS = new Set<string>([
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
  "not_in",
  "contains_any",
  "is_missing",
]);

export type Condition =
  | { fact: string; op: Operator; value?: unknown }
  | { all: Condition[] }
  | { any: Condition[] }
  | { not: Condition };

export interface CompiledRule {
  id: string;
  priority: number;
  enabled: boolean;
  when: Condition;
  then: {
    decision: Decision;
    reason: FraudReason;
    freeze: boolean;
  };
  stop: boolean;
}

export interface CompiledRuleset {
  version: string;
  default: {
    decision: Decision;
    reason: FraudReason;
  };
  rules: CompiledRule[];
}

export interface IncomingRule {
  id: string;
  priority: number;
  enabled: boolean;
  text?: string;
  when?: Condition;
  then?: {
    decision: Decision;
    reason: FraudReason;
    freeze?: boolean;
  };
  stop?: boolean;
}

export interface IncomingRuleset {
  version: string;
  default: {
    decision: Decision;
    reason: FraudReason;
  };
  rules: IncomingRule[];
}

export interface DecideAction {
  type: "FREEZE";
  account_id: string;
}

export type FactValue = string | number | boolean | null;

export interface DecideSuccessBody {
  decision: ResponseDecision;
  reason_codes: string[];
  matched_rules: string[];
  actions: DecideAction[];
  balance_after?: number;
  facts?: Record<string, FactValue>;
  explanation?: string;
}

export type DecideResponse =
  | { status: 200; body: DecideSuccessBody }
  | { status: 400 | 409 | 422; body: { error: ErrorCode } };
