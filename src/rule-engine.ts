import {
  collectLiveRuleFacts,
  resolveAnyFact,
  type FactResolutionContext,
} from "./features.js";
import type {
  CompiledRule,
  CompiledRuleset,
  Condition,
  Decision,
  FactValue,
  NightWatchEvent,
} from "./types.js";

export interface RuleEngineResult {
  decision: Decision;
  reason_codes: string[];
  matched_rules: string[];
  shouldFreeze: boolean;
  facts: Record<string, FactValue>;
}

const DECISION_RANK: Record<Decision, number> = {
  APPROVE: 0,
  HOLD: 1,
  DECLINE: 2,
};

function isPrimitiveFact(val: unknown): val is string | number | boolean {
  return (
    typeof val === "string" ||
    typeof val === "number" ||
    typeof val === "boolean"
  );
}

export function evaluateCondition(
  cond: Condition,
  getFact: (name: string) => FactValue | undefined
): boolean {
  if ("all" in cond) {
    return cond.all.every((child) => evaluateCondition(child, getFact));
  }
  if ("any" in cond) {
    return cond.any.some((child) => evaluateCondition(child, getFact));
  }
  if ("not" in cond) {
    return !evaluateCondition(cond.not, getFact);
  }

  const factVal = getFact(cond.fact);

  if (cond.op === "is_missing") {
    return factVal === undefined || factVal === null;
  }

  if (factVal === undefined || factVal === null) {
    return false;
  }

  const expected = cond.value;

  switch (cond.op) {
    case "eq":
      return (
        isPrimitiveFact(expected) &&
        typeof factVal === typeof expected &&
        factVal === expected
      );

    case "neq":
      return (
        isPrimitiveFact(expected) &&
        typeof factVal === typeof expected &&
        factVal !== expected
      );

    case "gt":
      return (
        typeof factVal === "number" &&
        typeof expected === "number" &&
        factVal > expected
      );

    case "gte":
      return (
        typeof factVal === "number" &&
        typeof expected === "number" &&
        factVal >= expected
      );

    case "lt":
      return (
        typeof factVal === "number" &&
        typeof expected === "number" &&
        factVal < expected
      );

    case "lte":
      return (
        typeof factVal === "number" &&
        typeof expected === "number" &&
        factVal <= expected
      );

    case "in":
      if (!Array.isArray(expected) || !isPrimitiveFact(factVal)) {
        return false;
      }
      return expected.some(
        (el) => typeof el === typeof factVal && el === factVal
      );

    case "not_in":
      if (!Array.isArray(expected) || !isPrimitiveFact(factVal)) {
        return false;
      }
      return !expected.some(
        (el) => typeof el === typeof factVal && el === factVal
      );

    case "contains_any": {
      if (typeof factVal !== "string" || !Array.isArray(expected)) {
        return false;
      }
      const haystack = factVal.normalize("NFC").toLowerCase();
      return expected.some(
        (el) =>
          typeof el === "string" &&
          haystack.includes(el.normalize("NFC").toLowerCase())
      );
    }

    default:
      return false;
  }
}

export function evaluateRuleset(
  ruleset: CompiledRuleset,
  event: NightWatchEvent,
  ctx: FactResolutionContext
): RuleEngineResult {
  const factNames = collectLiveRuleFacts(ruleset);
  const computedCache = new Map<string, FactValue>();
  const facts: Record<string, FactValue> = {};

  for (const name of factNames) {
    const resolved = resolveAnyFact(event, name, ctx, computedCache);
    facts[name] = resolved === undefined ? null : resolved;
  }

  const getFact = (name: string): FactValue | undefined =>
    resolveAnyFact(event, name, ctx, computedCache);

  const matchedRules: CompiledRule[] = [];
  for (const rule of ruleset.rules) {
    if (!rule.enabled) {
      continue;
    }
    if (evaluateCondition(rule.when, getFact)) {
      matchedRules.push(rule);
      if (rule.stop) {
        break;
      }
    }
  }

  if (matchedRules.length === 0) {
    return {
      decision: ruleset.default.decision,
      reason_codes: [ruleset.default.reason],
      matched_rules: [],
      shouldFreeze: false,
      facts,
    };
  }

  let decision: Decision = "APPROVE";
  const reasonSet = new Set<string>();
  const reasonCodes: string[] = [];

  for (const rule of matchedRules) {
    if (DECISION_RANK[rule.then.decision] > DECISION_RANK[decision]) {
      decision = rule.then.decision;
    }
    if (rule.then.reason !== "NONE" && !reasonSet.has(rule.then.reason)) {
      reasonSet.add(rule.then.reason);
      reasonCodes.push(rule.then.reason);
    }
  }

  if (reasonCodes.length === 0) {
    reasonCodes.push("NONE");
  }

  const shouldFreeze =
    decision === "DECLINE" &&
    matchedRules.some(
      (rule) => rule.then.decision === "DECLINE" && rule.then.freeze === true
    );

  return {
    decision,
    reason_codes: reasonCodes,
    matched_rules: matchedRules.map((rule) => rule.id),
    shouldFreeze,
    facts,
  };
}
