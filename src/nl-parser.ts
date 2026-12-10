import type {
  Condition,
  Decision,
  FraudReason,
  Operator,
} from "./types.js";

export interface ParsedNaturalRule {
  when: Condition;
  then: {
    decision: Decision;
    reason: FraudReason;
    freeze: boolean;
  };
  stop: boolean;
}

const REASON_PATTERNS: Array<[RegExp, FraudReason]> = [
  [/\bas (?:an?\s+)?account takeover\b/i, "ACCOUNT_TAKEOVER"],
  [/\bas mule activity\b/i, "MULE_ACTIVITY"],
  [/\bas (?:a\s+)?social engineering scam\b/i, "SOCIAL_ENGINEERING_SCAM"],
  [/\bas card testing\b/i, "CARD_TESTING"],
  [/\bas (?:a\s+)?dormant reactivation\b/i, "DORMANT_REACTIVATION"],
  [/\bwith no fraud reason\b/i, "NONE"],
];

function extractOutcomeAndCondition(text: string): {
  conditionText: string;
  decision: Decision;
  reason: FraudReason;
  freeze: boolean;
  stop: boolean;
} | null {
  const trimmed = text.trim();

  let decision: Decision | null = null;
  if (/\bdecline it\b/i.test(trimmed)) decision = "DECLINE";
  else if (/\bhold it(?:\s+for the analysts)?\b/i.test(trimmed)) decision = "HOLD";
  else if (/\bapprove it\b/i.test(trimmed)) decision = "APPROVE";
  if (!decision) return null;

  let reason: FraudReason | null = null;
  for (const [re, code] of REASON_PATTERNS) {
    if (re.test(trimmed)) {
      reason = code;
      break;
    }
  }
  if (!reason) return null;

  const freeze = decision === "DECLINE" && /\bfreeze the account\b/i.test(trimmed);

  let stop: boolean | null = null;
  if (/\bdon['’]t check any further rules\b|\bdo not check any further rules\b/i.test(trimmed)) {
    stop = true;
  } else if (/\bkeep checking the rest\b/i.test(trimmed)) {
    stop = false;
  }
  if (stop === null) return null;

  // Split condition from outcome
  let conditionText = "";

  // Pattern 1: "If <cond>, then <outcome>." or "When <cond>, <outcome>."
  const ifThenMatch = /^(?:if|when)\s+(.+?)(?:,\s*then\s+|\s*,\s*)(?:approve|hold|decline)\s+it\b/i.exec(
    trimmed
  );
  if (ifThenMatch) {
    conditionText = ifThenMatch[1].trim();
  } else {
    // Pattern 2: "<outcome> when/if <cond>. Once that matches, <stop>."
    const outcomeFirstMatch = /\b(?:when|if)\s+(?:(?:three|two|four|five|\d+)\s+things\s+come\s+together:\s*)?(.+?)(?:\.\s*(?:once that matches|otherwise|and don't check|and keep checking)|$)/i.exec(
      trimmed
    );
    if (outcomeFirstMatch) {
      conditionText = outcomeFirstMatch[1].trim();
    }
  }

  conditionText = conditionText
    .replace(/^(?:three|two|four|five|\d+)\s+things(?:\s+come\s+together)?:\s*/i, "")
    .replace(/[.;]+$/, "")
    .trim();

  if (!conditionText) return null;

  return { conditionText, decision, reason, freeze, stop };
}

function parseValueToken(raw: string): unknown {
  const s = raw.trim();
  if (s === "true") return true;
  if (s === "false") return false;
  if (s === "null") return null;

  const numTypeMatch = /^the number (-?\d+)$/i.exec(s);
  if (numTypeMatch) return Number(numTypeMatch[1]);

  const strTypeMatch = /^the string "([^"]*)"$/i.exec(s);
  if (strTypeMatch) return strTypeMatch[1];

  const quotedMatch = /^"([^"]*)"$/.exec(s);
  if (quotedMatch) return quotedMatch[1];

  const numMatch = /^(-?\d+)(?:\s*(?:Taka|minutes?|days?))?$/i.exec(s);
  if (numMatch) return Number(numMatch[1]);

  // Enum plain-English mappings
  if (/^sent by RTGS$|^RTGS$/i.test(s)) return "RTGS";
  if (/^sent by NPSB$|^NPSB$/i.test(s)) return "NPSB";
  if (/^sent by BEFTN$|^BEFTN$/i.test(s)) return "BEFTN";
  if (/^INTERNAL$/i.test(s)) return "INTERNAL";
  if (/^elderly(?:\s+customers?)?$|^ELDERLY$/i.test(s)) return "ELDERLY";
  if (/^student(?:\s+customers?)?$|^STUDENT$/i.test(s)) return "STUDENT";
  if (/^salaried(?:\s+customers?)?$|^SALARIED$/i.test(s)) return "SALARIED";
  if (/^business(?:\s+customers?)?$|^BUSINESS$/i.test(s)) return "BUSINESS";
  if (/^expat[\s_]+family(?:\s+customers?)?$|^EXPAT_FAMILY$/i.test(s)) return "EXPAT_FAMILY";
  if (/^general(?:\s+customers?)?$|^GENERAL$/i.test(s)) return "GENERAL";
  if (/^aged 60 or more$|^60\+$/i.test(s)) return "60+";
  const ageRangeMatch = /^(18|26|36|46)\s+to\s+(25|35|45|59)$/i.exec(s);
  if (ageRangeMatch) return `${ageRangeMatch[1]}-${ageRangeMatch[2]}`;
  if (/^(18-25|26-35|36-45|46-59|60\+)$/.test(s)) return s;
  if (/^ONLINE$|^online$/i.test(s)) return "ONLINE";
  if (/^POS$|^point of sale$/i.test(s)) return "POS";
  if (/^FRAUD$/i.test(s)) return "FRAUD";
  if (/^LEGIT$/i.test(s)) return "LEGIT";

  return s;
}

function parseValueList(raw: string): unknown[] {
  const s = raw.trim();
  if (/^an empty list of values(?:,\s*which is (?:never|always) true)?$/i.test(s)) {
    return [];
  }
  const items: unknown[] = [];
  // Split on ", " or " or " or " and " outside quotes
  const parts = s.match(/"[^"]*"|[^,]+/g) ?? [];
  for (const part of parts) {
    const cleaned = part.replace(/^(?:and|or)\s+/i, "").trim();
    if (cleaned) items.push(parseValueToken(cleaned));
  }
  return items;
}

function matchFactKeyword(phrase: string): string | null {
  const p = phrase.toLowerCase().trim();

  // Features (f.*)
  if (/sim\s+(?:card\s+)?(?:was\s+)?swapped|latest\s+sim\s+swap/.test(p) && !/failed|login/.test(p)) {
    return "f.mins_since_sim_swap";
  }
  if (/failed\s+(?:to\s+log\s+in|logins?)/.test(p)) {
    const m = /(\d+)\s+minutes?\s+before/.exec(p);
    if (m) {
      const n = Number(m[1]);
      if (n === 25) return "f.failed_25m";
      if ([20, 30, 45, 60].includes(n)) return `f.failed_logins_${n}m`;
    }
    if (/same\s+device/.test(p) && /30\s+minutes/.test(p)) return "f.dev_fail_30m";
    if (/latest\s+earlier.*failed\s+login|minutes?\s+since.*fail/.test(p)) return "f.mins_since_fail";
  }
  if (/outgoing\s+payments?\s*\(?(?:a\s+)?transfers?,\s*mfs\s+cash-outs?,\s*card\s+payments?\s+or\s+bill\s+payments?\)?/.test(p)) {
    const sumMatch = /sum|total\s+amount/.test(p);
    const m = /(\d+)\s+minutes?\s+before/.exec(p);
    if (sumMatch && m) {
      const n = Number(m[1]);
      if (/including\s+(?:this|the\s+current)/.test(p) && n === 30) return "f.out_sum_30m_inc";
      if ([15, 30, 60, 90].includes(n)) return `f.out_sum_${n}m`;
    }
    if (m) {
      const n = Number(m[1]);
      if (n === 60) return "f.out_cnt_60m";
      if ([10, 15, 20, 25, 30].includes(n)) return `f.out_count_${n}m`;
    }
    return "f.mins_since_out";
  }
  if (/different\s+values\s+of.*agent|different\s+mfs\s+agents?/.test(p)) return "f.agents_90m";
  if (/bill\s+payments?.*20\s+minutes/.test(p)) return "f.bills_20m";
  if (/card\s+payments?\s+(?:on\s+(?:this|the\s+same)\s+card|.*same\s+card)|card\s+payment\s+on\s+this\s+card/.test(p)) {
    if (/100\s+taka\s+or\s+less|at\s+most\s+100/.test(p)) return "f.small_card_10m";
    if (/largest|max/.test(p)) {
      if (/120\s+minutes/.test(p)) return "f.card_max_120m";
      if (/30\s+minutes/.test(p)) return "f.card_max_30m";
    }
    if (/5\s+minutes/.test(p)) return "f.card_cnt_5m";
    if (/10\s+minutes/.test(p)) return "f.card_count_10m";
    if (/15\s+minutes/.test(p)) return "f.card_txn_15m";
    if (/30\s+minutes/.test(p)) return "f.card_30m";
  }
  if (/mfs\s+cash-outs?/.test(p)) {
    if (/largest|max/.test(p) && /45\s+minutes/.test(p)) return "f.cash_max_45m";
    if (/60\s+minutes/.test(p) && /customer/.test(p)) return "f.cash_count_60m";
    if (/10\s+minutes/.test(p)) return "f.cashouts_10m";
  }
  if (/different\s+(?:sender\s+)?(?:senders|accounts).*same\s+payee/.test(p)) {
    if (/15\s+minutes/.test(p)) return "f.senders_15m";
    if (/30\s+minutes/.test(p)) return "f.cp_senders_30m";
    if (/60\s+minutes/.test(p)) {
      return /current\s+event\s+also\s+counts|including\s+this/.test(p)
        ? "f.senders_to_cp_60m"
        : "f.payers_60m";
    }
  }
  if (/different\s+customers?.*same\s+device/.test(p)) return "f.dev_people_60m";
  if (/different\s+devices?.*same\s+customer/.test(p)) return "f.devices_60m";
  if (/latest.*device\s+change|minutes?\s+since.*device\s+change/.test(p)) {
    return /new\s+device/.test(p) ? "f.new_device" : "f.mins_since_device_change";
  }
  if (/latest.*password\s+reset|minutes?\s+since.*password\s+reset/.test(p)) {
    return /method/.test(p) ? "f.last_reset_method" : "f.mins_since_reset";
  }
  if (/minutes?\s+since.*successful\s+login/.test(p)) return "f.mins_since_login";
  if (/last(?:est)?\s+transfer.*memo/.test(p)) return "f.last_memo";
  if (/last(?:est)?.*(?:outgoing\s+payment|transfer\s+or\s+cash-out|transfer|cash-out).*memo/.test(p)) return "f.last_out_memo";
  if (/largest.*transfer.*60\s+minutes/.test(p)) return "f.tr_max_60m";
  if (/(?:sum|total\s+amount).*transfers?\s+to\s+new\s+payees?.*90\s+minutes/.test(p)) {
    return "f.out_new_sum_90m";
  }
  if (/(?:sum|total\s+amount).*transfers?\s+or\s+logins?.*60\s+minutes/.test(p)) {
    return "f.cust_amt_60m";
  }

  // Built-in facts
  if (/payee.*never\s+paid\s+before|never\s+paid\s+this\s+payee|whether\s+the\s+payee\s+is\s+new|\bpayee\s+is\s+new\b/.test(p)) {
    return "counterparty.is_new";
  }
  if (/confirmed.*fraudster|confirmed\s+fraud/.test(p)) return "counterparty.confirmed_fraud";
  if (/days\s+ago.*first\s+paid/.test(p)) return "counterparty.first_seen_days";
  if (/minutes.*added\s+this\s+payee\s+as\s+a\s+beneficiary|minutes?\s+since\s+(?:the\s+)?(?:last|latest)?\s*beneficiary\s+add/.test(p)) {
    return "counterparty.mins_since_beneficiary_add";
  }
  if (/percent(?:age)?\s+of.*monthly\s+average|monthly\s+outgoing/.test(p)) {
    return "txn.amount_pct_of_monthly_avg";
  }
  if (/usual\s+(?:city|district)|home\s+(?:city|district|geo)/.test(p)) return "txn.geo_is_home";
  if (/hour.*dhaka|dhaka\s+hour/.test(p)) return "txn.hour";
  if (/available\s+balance|could\s+still\s+spend/.test(p)) return "account.balance";

  // Event fields
  if (/\b(?:the\s+)?amount\b/.test(p)) return "event.amount";
  if (/\b(?:the\s+)?rail\b|sent\s+by\s+rtgs|sent\s+by\s+npsb|sent\s+by\s+beftn/.test(p)) {
    return "event.rail";
  }
  if (/\b(?:the\s+)?memo\b/.test(p)) return "event.memo";
  if (/\b(?:payee|counterparty)(?:'s)?\s+bank\b/.test(p)) return "event.counterparty.bank";
  if (/customer(?:'s)?\s+segment/.test(p)) return "event.customer.segment";
  if (/customer(?:'s)?\s+age\s+band|\baged\b/.test(p)) return "event.customer.age_band";
  if (/account\s+age\s+in\s+days|days\s+since\s+the\s+account\s+was\s+opened/.test(p)) {
    return "event.customer.account_age_days";
  }
  if (/days\s+since.*last\s+active/.test(p)) return "event.customer.last_active_days";
  if (/merchant(?:'s)?\s+category/.test(p)) return "event.merchant.category";
  if (/merchant(?:'s)?\s+country/.test(p)) return "event.merchant.country";
  if (/entry\s+mode/.test(p)) return "event.entry_mode";
  if (/biller\s+category/.test(p)) return "event.biller_category";
  if (/event\s+type/.test(p)) return "event.type";

  return null;
}

function parseLeafCondition(clause: string): Condition | null {
  const s = clause.trim().replace(/^that\s+/i, "");

  if (/^all of an empty list of conditions are met(?:,\s*which is always true)?$/i.test(s)) {
    return { all: [] };
  }

  // Special phrasing: "it's a transfer to a payee this customer has never paid before"
  if (/^(?:it'?s|this is)\s+a\s+transfer\s+to\s+a\s+payee\s+(?:they|this customer)\s+(?:have|has)\s+never\s+paid\s+before$/i.test(s)) {
    return { fact: "counterparty.is_new", op: "eq", value: true };
  }

  // Special phrasing: "the customer's [latest] SIM swap was 60 minutes ago or less"
  const simSwapMatch =
    /^(?:the\s+customer'?s|their)\s+(?:latest\s+)?SIM\s+(?:card\s+)?(?:was\s+swapped|swap\s+was)\s+([^,]+)$/i.exec(s);
  if (simSwapMatch) {
    const rest = simSwapMatch[1].trim();
    const opVal = parseComparisonSuffix(rest, /(\d+)\s+minutes?\s+ago/);
    if (opVal) {
      return { fact: "f.mins_since_sim_swap", op: opVal.op, value: opVal.value };
    }
  }

  // Special phrasing: "the customer has failed to log in 2 or more times in the 45 minutes before this event"
  const failLoginMatch =
    /^the\s+customer\s+has\s+failed\s+to\s+log\s+in\s+(\d+\s+(?:or\s+more|or\s+less))\s+times?\s+in\s+the\s+(\d+)\s+minutes?\s+before/i.exec(
      s
    );
  if (failLoginMatch) {
    const opVal = parseComparisonSuffix(failLoginMatch[1]);
    const window = Number(failLoginMatch[2]);
    const fact =
      window === 25 ? "f.failed_25m" : `f.failed_logins_${window}m`;
    if (opVal) {
      return { fact, op: opVal.op, value: opVal.value };
    }
  }

  // Special phrasing: "the account has already sent / this account already made at least 1 outgoing payment ... in the 10 minutes before this one"
  const outCountMatch =
    /^(?:the|this)\s+account\s+(?:has\s+)?already\s+(?:sent|made)\s+(.+?)\s+outgoing\s+payments?.*?in\s+the\s+(\d+)\s+minutes?\s+before/i.exec(
      s
    );
  if (outCountMatch) {
    const opVal = parseComparisonSuffix(outCountMatch[1]);
    const window = Number(outCountMatch[2]);
    const fact = window === 60 ? "f.out_cnt_60m" : `f.out_count_${window}m`;
    if (opVal) {
      return { fact, op: opVal.op, value: opVal.value };
    }
  }

  // Special phrasing: "the payee is new" / "the payee is not new"
  if (/^(?:the\s+)?payee\s+is\s+new$/i.test(s)) {
    return { fact: "counterparty.is_new", op: "eq", value: true };
  }
  if (/^(?:the\s+)?payee\s+is\s+not\s+new$/i.test(s)) {
    return { fact: "counterparty.is_new", op: "eq", value: false };
  }

  // Special phrasing: "the customer is in segment <segment>"
  const segmentMatch = /^(?:the\s+)?customer\s+is\s+in\s+segment\s+(.+)$/i.exec(s);
  if (segmentMatch) {
    return {
      fact: "event.customer.segment",
      op: "eq",
      value: parseValueToken(segmentMatch[1]),
    };
  }

  // Special phrasing: "the customer has used 2 or more different devices to log in in the 60 minutes before this event"
  const usedDevicesMatch =
    /^(?:the\s+)?customer\s+has\s+used\s+(.+?)\s+different\s+devices?\s+to\s+log\s*in\s+in\s+the\s+(\d+)\s+minutes?\s+before/i.exec(
      s
    );
  if (usedDevicesMatch) {
    const opVal = parseComparisonSuffix(usedDevicesMatch[1]);
    const window = Number(usedDevicesMatch[2]);
    if (opVal && window === 60) {
      return { fact: "f.devices_60m", op: opVal.op, value: opVal.value };
    }
  }

  // Special phrasing: "3 or more different accounts have sent transfers to this payee in the 15 minutes before this event"
  const sendersMatch =
    /^(.+?)\s+different\s+(?:accounts|senders)\s+have\s+sent\s+transfers\s+to\s+(?:this|the\s+same)\s+payee\s+in\s+the\s+(\d+)\s+minutes?\s+before/i.exec(
      s
    );
  if (sendersMatch) {
    const opVal = parseComparisonSuffix(sendersMatch[1]);
    const window = Number(sendersMatch[2]);
    const fact =
      window === 15
        ? "f.senders_15m"
        : window === 30
        ? "f.cp_senders_30m"
        : window === 60
        ? "f.senders_to_cp_60m"
        : null;
    if (opVal && fact) {
      return { fact, op: opVal.op, value: opVal.value };
    }
  }

  // Special phrasing: "the payee has [not] been confirmed [by the bank analysts] as a fraudster [by the analysts]"
  const confirmedFraudMatch =
    /^(?:the\s+)?payee\s+has\s+(not\s+)?been\s+confirmed(?:\s+by\s+the\s+(?:bank\s+)?analysts)?\s+as\s+a\s+fraudster(?:\s+by\s+the\s+(?:bank\s+)?analysts)?$/i.exec(
      s
    );
  if (confirmedFraudMatch) {
    return {
      fact: "counterparty.confirmed_fraud",
      op: "eq",
      value: !confirmedFraudMatch[1],
    };
  }

  // Generic "<fact phrase> <operator phrase> <value>"
  const patterns: Array<[RegExp, Operator, boolean, boolean]> = [
    [/^(.+)\s+is\s+missing\s+or\s+null$/i, "is_missing", false, true],
    [/^(.+?)\s+contains\s+any\s+of\s+these,\s+ignoring\s+case:\s*(.+)$/i, "contains_any", true, true],
    [/^(.+?)\s+is\s+one\s+of(?:\s+these)?(?::\s*|\s+)(.+)$/i, "in", true, true],
    [/^(.+?)\s+is\s+none\s+of(?:\s+these)?(?::\s*|\s+)(.+)$/i, "not_in", true, true],
    [/^(.+)\s+(?:is\s+not\s+equal\s+to|is\s+something\s+other\s+than)\s+(.+)$/i, "neq", true, true],
    [/^(.+)\s+(?:is\s+equal\s+to|equals)\s+(.+)$/i, "eq", true, true],
    [/^(.+)\s+(?:is|was)\s+(?:at\s+least\s+(.+)|(.+?)\s+or\s+more)$/i, "gte", true, true],
    [/^(.+)\s+(?:is|was)\s+(?:no\s+more\s+than\s+(.+)|(.+?)\s+or\s+less)$/i, "lte", true, true],
    [/^(.+)\s+(?:is|was)\s+(?:more|greater)\s+than\s+(.+)$/i, "gt", true, true],
    [/^(.+)\s+(?:is|was)\s+less\s+than\s+(.+)$/i, "lt", true, true],
    [/^(.+?)\s+(?:is|was)\s+(.+)$/i, "eq", true, false],
    [/^(.+)\s+(?:is|was)\s+(.+)$/i, "eq", true, false],
  ];

  for (const [re, op, hasValue, allowUnknown] of patterns) {
    const m = re.exec(s);
    if (!m) continue;
    if (hasTopLevelComma(m[1]) || /\b(?:either|both|all of these|any one of these)\b/i.test(m[1])) {
      continue;
    }
    let fact = matchFactKeyword(m[1]);
    if (!fact) {
      if (allowUnknown && !/\b(?:and|or)\b/i.test(m[1])) {
        const slug = m[1]
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "_")
          .replace(/^_+|_+$/g, "");
        if (slug) {
          fact = `unknown.${slug}`;
        }
      }
      if (!fact) continue;
    }

    if (!hasValue) {
      return { fact, op };
    }
    const rawVal = (m[2] ?? m[3] ?? "").trim();
    if (op === "in" || op === "not_in" || op === "contains_any") {
      return { fact, op, value: parseValueList(rawVal) };
    }
    if (hasTopLevelComma(rawVal)) {
      continue;
    }
    return { fact, op, value: parseValueToken(rawVal) };
  }

  return null;
}

function hasTopLevelComma(s: string): boolean {
  let q = false;
  let pDepth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"') q = !q;
    else if (!q && ch === "(") pDepth++;
    else if (!q && ch === ")") pDepth = Math.max(0, pDepth - 1);
    else if (!q && pDepth === 0 && ch === ",") return true;
  }
  return false;
}

function parseComparisonSuffix(
  raw: string,
  agoPattern?: RegExp
): { op: Operator; value: number } | null {
  const s = raw.trim();
  const extractNum = (part: string): number | null => {
    if (agoPattern) {
      const m = agoPattern.exec(part);
      if (m) return Number(m[1]);
    }
    const m = /(-?\d+)/.exec(part);
    return m ? Number(m[1]) : null;
  };

  if (/or\s+more$/i.test(s) || /^at\s+least\s+/i.test(s)) {
    const n = extractNum(s);
    return n !== null ? { op: "gte", value: n } : null;
  }
  if (/or\s+less$/i.test(s) || /^no\s+more\s+than\s+/i.test(s)) {
    const n = extractNum(s);
    return n !== null ? { op: "lte", value: n } : null;
  }
  if (/^more\s+than\s+/i.test(s)) {
    const n = extractNum(s);
    return n !== null ? { op: "gt", value: n } : null;
  }
  if (/^less\s+than\s+/i.test(s)) {
    const n = extractNum(s);
    return n !== null ? { op: "lt", value: n } : null;
  }
  return null;
}

function splitTopLevel(
  text: string,
  separator: "and" | "or"
): string[] | null {
  const parts: string[] = [];
  let inQuotes = false;
  let parenDepth = 0;
  let lastSplit = 0;

  const re =
    separator === "and"
      ? /,?\s+(?:and\s+on\s+top\s+of\s+both\s+of\s+those|and)\s+/gi
      : /,?\s+or\s+/gi;

  // Scan quote/paren state manually to avoid splitting inside quotes or parens
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && ch === "(") parenDepth++;
    else if (!inQuotes && ch === ")") parenDepth = Math.max(0, parenDepth - 1);
  }

  // Use regex match indices while verifying quote/paren balance before each match
  re.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const prefix = text.slice(0, match.index);
    const quoteCount = (prefix.match(/"/g) ?? []).length;
    let pDepth = 0;
    let q = false;
    for (const c of prefix) {
      if (c === '"') q = !q;
      else if (!q && c === "(") pDepth++;
      else if (!q && c === ")") pDepth = Math.max(0, pDepth - 1);
    }
    if (quoteCount % 2 === 0 && pDepth === 0) {
      parts.push(text.slice(lastSplit, match.index).trim());
      lastSplit = match.index + match[0].length;
    }
  }
  parts.push(text.slice(lastSplit).trim());

  return parts.length > 1 ? parts.filter(Boolean) : null;
}

function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let q = false;
  let pDepth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') q = !q;
    else if (!q && ch === "(") pDepth++;
    else if (!q && ch === ")") pDepth = Math.max(0, pDepth - 1);
    else if (!q && pDepth === 0 && ch === "," && text[i + 1] === " ") {
      parts.push(text.slice(start, i).trim());
      start = i + 2;
    }
  }
  parts.push(text.slice(start).trim());
  return parts.filter(Boolean);
}

function splitBinaryAtTopLevel(
  inner: string,
  separator: "and" | "or"
): [Condition, Condition] | null {
  const re =
    separator === "and"
      ? /,?\s+(?:and\s+on\s+top\s+of\s+both\s+of\s+those|and)\s+/gi
      : /,?\s+or\s+/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(inner)) !== null) {
    const prefix = inner.slice(0, match.index);
    let q = false;
    let pDepth = 0;
    for (const c of prefix) {
      if (c === '"') q = !q;
      else if (!q && c === "(") pDepth++;
      else if (!q && c === ")") pDepth = Math.max(0, pDepth - 1);
    }
    if (!q && pDepth === 0) {
      const leftStr = prefix.trim();
      const rightStr = inner.slice(match.index + match[0].length).trim();
      if (!leftStr || !rightStr) continue;
      const left = parseConditionPhrase(leftStr);
      if (!left) continue;
      const right = parseConditionPhrase(rightStr);
      if (right) {
        return [left, right];
      }
    }
  }
  return null;
}

function parseListGroup(body: string): Condition[] | null {
  const rawParts = splitTopLevelCommas(body);
  if (rawParts.length === 0) return null;

  const items: Condition[] = [];
  let i = 0;
  while (i < rawParts.length) {
    let part = rawParts[i].replace(/^(?:and|or)\s+/i, "").trim();
    // If this part opens a nested "all of these:" / "any one of these:", it owns the remaining parts
    if (/^(?:it\s+is\s+not\s+the\s+case\s+that\s+)?(?:all\s+of\s+these|any\s+one\s+of\s+these):/i.test(part)) {
      const rest = rawParts.slice(i).join(", ").replace(/^(?:and|or)\s+/i, "").trim();
      const parsed = parseConditionPhrase(rest);
      if (!parsed) return null;
      items.push(parsed);
      break;
    }

    let parsed = parseConditionPhrase(part);
    while (!parsed && i + 1 < rawParts.length) {
      i++;
      part = `${part}, ${rawParts[i]}`;
      parsed = parseConditionPhrase(part);
    }
    if (!parsed) return null;
    items.push(parsed);
    i++;
  }
  return items.length > 0 ? items : null;
}

function parseConditionPhrase(raw: string): Condition | null {
  const s = raw.trim().replace(/^,\s*/, "").replace(/,\s*$/, "");
  if (!s) return null;

  // "it is not the case that ..."
  // Only wrap the entire remainder in `not` when it is not followed by a top-level
  // conjunction/disjunction outside an explicit group ("both ...", "either ...", etc.).
  const notMatch = /^it\s+is\s+not\s+the\s+case\s+that\s+(.+)$/i.exec(s);
  if (notMatch) {
    const rest = notMatch[1].trim();
    const startsWithGroup = /^(?:both|either|all\s+of\s+these|any\s+one\s+of\s+these)\b/i.test(
      rest
    );
    if (startsWithGroup || (!splitTopLevel(s, "and") && !splitTopLevel(s, "or"))) {
      const inner = parseConditionPhrase(rest);
      return inner ? { not: inner } : null;
    }
  }

  // "all of these: A, B, ..."
  const allOfTheseMatch = /^all\s+of\s+these:\s*(.+)$/i.exec(s);
  if (allOfTheseMatch) {
    const items = parseListGroup(allOfTheseMatch[1]);
    if (items) {
      return { all: items };
    }
  }

  // "any one of these: A, B, ..."
  const anyOfTheseMatch = /^any\s+one\s+of\s+these:\s*(.+)$/i.exec(s);
  if (anyOfTheseMatch) {
    const items = parseListGroup(anyOfTheseMatch[1]);
    if (items) {
      return { any: items };
    }
  }

  // "either A or B"
  if (/^either\s+/i.test(s)) {
    const inner = s.replace(/^either\s+/i, "");
    const pair = splitBinaryAtTopLevel(inner, "or");
    if (pair) {
      return { any: pair };
    }
  }

  // "both A and B"
  if (/^both\s+/i.test(s)) {
    const inner = s.replace(/^both\s+/i, "");
    const pair = splitBinaryAtTopLevel(inner, "and");
    if (pair) {
      return { all: pair };
    }
  }

  // Handle "A, and [on top of both of those] either B or C"
  const andThenEither = /^(.+?),?\s+(?:and\s+(?:on\s+top\s+of\s+both\s+of\s+those\s+)?)(either\s+.+)$/i.exec(
    s
  );
  if (andThenEither) {
    const left = parseConditionPhrase(andThenEither[1]);
    const right = parseConditionPhrase(andThenEither[2]);
    if (left && right) {
      const leftChildren = "all" in left ? left.all : [left];
      return { all: [...leftChildren, right] };
    }
  }

  // Top-level "and" when no "either" / "or" ambiguity
  const andParts = splitTopLevel(s, "and");
  if (andParts) {
    const children = andParts.map((p) => parseConditionPhrase(p));
    if (children.every((c): c is Condition => c !== null)) {
      return { all: children };
    }
  }

  // Top-level "or"
  const orParts = splitTopLevel(s, "or");
  if (orParts) {
    const children = orParts.map((p) => parseConditionPhrase(p));
    if (children.every((c): c is Condition => c !== null)) {
      return { any: children };
    }
  }

  const leaf = parseLeafCondition(s);
  if (leaf) {
    return leaf;
  }

  // Fallback for comma-separated list items in spoken lists ("three things come together: A, B, ...")
  if (!/(?:is one of|is none of|contains any of these)/i.test(s)) {
    const commaParts: string[] = [];
    let q = false;
    let pDepth = 0;
    let start = 0;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === '"') q = !q;
      else if (!q && ch === "(") pDepth++;
      else if (!q && ch === ")") pDepth = Math.max(0, pDepth - 1);
      else if (!q && pDepth === 0 && ch === "," && s[i + 1] === " ") {
        commaParts.push(s.slice(start, i).trim());
        start = i + 2;
      }
    }
    commaParts.push(s.slice(start).trim());
    if (commaParts.length > 1) {
      const children = commaParts.map((p) => parseConditionPhrase(p));
      if (children.every((c): c is Condition => c !== null)) {
        return { all: children };
      }
    }
  }

  return null;
}

/**
 * Deterministic natural-language rule parser following Night Watch Rule Language §1.7 & §2.
 * Returns null if the phrasing cannot be parsed unambiguously (allowing LLM or 422 handling).
 */
export function parseNaturalLanguageRuleDeterministic(
  text: string
): ParsedNaturalRule | null {
  const extracted = extractOutcomeAndCondition(text);
  if (!extracted) {
    return null;
  }
  const when = parseConditionPhrase(extracted.conditionText);
  if (!when) {
    return null;
  }
  return {
    when,
    then: {
      decision: extracted.decision,
      reason: extracted.reason,
      freeze: extracted.freeze,
    },
    stop: extracted.stop,
  };
}
