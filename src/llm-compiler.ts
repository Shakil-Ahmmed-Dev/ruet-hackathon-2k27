import type { ParsedNaturalRule } from "./nl-parser.js";

const SYSTEM_PROMPT = `You are a strict compiler for the Night Watch fraud rule language.
Convert a single English fraud rule into EXACTLY one JSON object with no markdown fences:
{
  "when": <condition>,
  "then": {
    "decision": "APPROVE" | "HOLD" | "DECLINE",
    "reason": "ACCOUNT_TAKEOVER" | "MULE_ACTIVITY" | "SOCIAL_ENGINEERING_SCAM" | "CARD_TESTING" | "DORMANT_REACTIVATION" | "NONE",
    "freeze": boolean
  },
  "stop": boolean
}

If the input is NOT a valid, unambiguous English fraud rule (for example, gibberish, placeholder text like "uncompiled", missing a clear condition or decision, or referencing facts/concepts not in the keyword table), do NOT guess or invent a rule. Instead, output EXACTLY:
{"error": "UNCOMPILABLE"}

Condition grammar:
- { "fact": "<keyword>", "op": "<op>", "value": <value> } (omit "value" for "is_missing")
- { "all": [<condition>, ...] }
- { "any": [<condition>, ...] }
- { "not": <condition> }

Operators: "eq", "neq", "gt", "gte", "lt", "lte", "in", "not_in", "contains_any", "is_missing".
Boundary mapping: "X or more"/"at least X" -> "gte", "X or less"/"no more than X" -> "lte", "more than X" -> "gt", "less than X" -> "lt".
Stop mapping: "don't check any further rules" -> true, "keep checking the rest" -> false.
Freeze: true ONLY on DECLINE rules that say "freeze the account", otherwise false.

Keyword table:
Event fields: event.type, event.amount, event.account_id, event.customer.id, event.customer.segment, event.customer.age_band, event.customer.account_age_days, event.customer.last_active_days, event.customer.avg_monthly_out, event.customer.home_geo, event.geo, event.device_id, event.rail, event.memo, event.counterparty.account_id, event.counterparty.bank, event.counterparty.name, event.counterparty.first_seen, event.agent_id, event.card_id, event.merchant.id, event.merchant.category, event.merchant.country, event.entry_mode, event.biller_category, event.source, event.source_country, event.success, event.old_device_id, event.new_device_id, event.method, event.beneficiary.account_id, event.beneficiary.bank, event.beneficiary.name, event.ref_seq, event.verdict.
Built-in facts: account.balance, txn.hour, txn.geo_is_home, txn.amount_pct_of_monthly_avg, counterparty.is_new, counterparty.first_seen_days, counterparty.confirmed_fraud, counterparty.mins_since_beneficiary_add.
Features: f.agents_90m, f.bills_20m, f.card_30m, f.card_cnt_5m, f.card_count_10m, f.card_max_120m, f.card_max_30m, f.card_txn_15m, f.cash_count_60m, f.cash_max_45m, f.cashouts_10m, f.cp_senders_30m, f.cust_amt_60m, f.dev_big_60m, f.dev_fail_30m, f.dev_people_60m, f.devices_60m, f.failed_25m, f.failed_logins_20m, f.failed_logins_30m, f.failed_logins_45m, f.failed_logins_60m, f.last_memo, f.last_out_memo, f.last_reset_method, f.mins_since_device_change, f.mins_since_fail, f.mins_since_login, f.mins_since_out, f.mins_since_reset, f.mins_since_sim_swap, f.new_device, f.out_cnt_60m, f.out_count_10m, f.out_count_15m, f.out_count_20m, f.out_count_25m, f.out_count_30m, f.out_new_sum_90m, f.out_sum_30m_inc, f.out_sum_15m, f.out_sum_30m, f.out_sum_60m, f.out_sum_90m, f.payers_60m, f.senders_15m, f.senders_to_cp_60m, f.small_card_10m, f.tr_max_60m.

Enums:
- segment: STUDENT, SALARIED, BUSINESS, ELDERLY, EXPAT_FAMILY, GENERAL
- age_band: 18-25, 26-35, 36-45, 46-59, 60+
- rail: NPSB, BEFTN, RTGS, INTERNAL
- entry_mode: ONLINE, POS
- event.type: LOGIN, DEVICE_CHANGE, SIM_SWAP, PASSWORD_RESET, BENEFICIARY_ADD, TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY, SALARY_CREDIT, REMITTANCE_IN, ANALYST_VERDICT
`;

const DEFAULT_TIMEOUT_MS = 4500;

function stripJsonFences(raw: string): string {
  const trimmed = raw.trim();
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fenceMatch ? fenceMatch[1].trim() : trimmed;
}

function parseJsonResponse(content: string): ParsedNaturalRule | null {
  try {
    const parsed = JSON.parse(stripJsonFences(content)) as
      | (ParsedNaturalRule & { error?: unknown })
      | { error?: unknown };
    if (!parsed || typeof parsed !== "object" || "error" in parsed && parsed.error) {
      return null;
    }
    if (
      "when" in parsed &&
      parsed.when &&
      typeof parsed.when === "object" &&
      "then" in parsed &&
      parsed.then &&
      typeof parsed.then === "object" &&
      typeof parsed.stop === "boolean"
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

async function callOpenAICompatible(
  url: string,
  apiKey: string,
  model: string,
  ruleText: string,
  timeoutMs: number
): Promise<ParsedNaturalRule | null> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: ruleText },
      ],
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) return null;
  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const content = data.choices?.[0]?.message?.content;
  return typeof content === "string" ? parseJsonResponse(content) : null;
}

async function callGemini(
  apiKey: string,
  ruleText: string,
  timeoutMs: number
): Promise<ParsedNaturalRule | null> {
  const model = process.env.GEMINI_MODEL || "gemini-2.5-flash";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(
    apiKey
  )}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [{ role: "user", parts: [{ text: ruleText }] }],
      generationConfig: {
        temperature: 0,
        responseMimeType: "application/json",
      },
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) return null;
  const data = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const content = data.candidates?.[0]?.content?.parts?.[0]?.text;
  return typeof content === "string" ? parseJsonResponse(content) : null;
}

async function callAnthropic(
  apiKey: string,
  ruleText: string,
  timeoutMs: number
): Promise<ParsedNaturalRule | null> {
  const model = process.env.ANTHROPIC_MODEL || "claude-3-5-haiku-latest";
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: 1024,
      temperature: 0,
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: ruleText }],
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) return null;
  const data = (await res.json()) as {
    content?: Array<{ type?: string; text?: string }>;
  };
  const content = data.content?.find((c) => c.type === "text")?.text;
  return typeof content === "string" ? parseJsonResponse(content) : null;
}

/**
 * Auto-detects LLM credentials from environment variables and compiles
 * a natural-English rule text. Returns null if no credentials are set or
 * if the LLM call fails/times out, allowing deterministic fallback.
 */
export async function compileNaturalRuleWithLLM(
  ruleText: string,
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<ParsedNaturalRule | null> {
  // A valid English fraud rule needs at least a condition and a decision;
  // reject trivial placeholders (e.g. "uncompiled") before calling an LLM.
  if (ruleText.trim().split(/\s+/).length < 3) {
    return null;
  }

  try {
    const geminiKey =
      process.env.GEMINI_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY;
    if (geminiKey) {
      return await callGemini(geminiKey, ruleText, timeoutMs);
    }

    const openaiKey = process.env.OPENAI_API_KEY;
    if (openaiKey) {
      return await callOpenAICompatible(
        "https://api.openai.com/v1/chat/completions",
        openaiKey,
        process.env.OPENAI_MODEL || "gpt-4o-mini",
        ruleText,
        timeoutMs
      );
    }

    const groqKey = process.env.GROQ_API_KEY;
    if (groqKey) {
      return await callOpenAICompatible(
        "https://api.groq.com/openai/v1/chat/completions",
        groqKey,
        process.env.GROQ_MODEL || "llama-3.3-70b-versatile",
        ruleText,
        timeoutMs
      );
    }

    const anthropicKey = process.env.ANTHROPIC_API_KEY;
    if (anthropicKey) {
      return await callAnthropic(anthropicKey, ruleText, timeoutMs);
    }

    const gatewayToken =
      process.env.AI_GATEWAY_API_KEY || process.env.VERCEL_OIDC_TOKEN;
    if (gatewayToken) {
      return await callOpenAICompatible(
        "https://ai-gateway.vercel.sh/v1/chat/completions",
        gatewayToken,
        process.env.AI_GATEWAY_MODEL || "google/gemini-2.5-flash",
        ruleText,
        timeoutMs
      );
    }

    return null;
  } catch {
    return null;
  }
}
