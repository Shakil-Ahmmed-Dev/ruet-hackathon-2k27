import { compileNaturalRuleWithLLM } from "./llm-compiler.js";
import {
  parseNaturalLanguageRuleDeterministic,
  type ParsedNaturalRule,
} from "./nl-parser.js";
import {
  DECISIONS,
  FRAUD_REASONS,
  OPERATORS,
  type CompiledRule,
  type CompiledRuleset,
  type Condition,
  type Decision,
  type FraudReason,
  type IncomingRuleset,
  type Operator,
} from "./types.js";

const compiledRuleCache = new Map<string, ParsedNaturalRule>();

export class CompilationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CompilationError";
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidCondition(value: unknown): value is Condition {
  if (!isPlainObject(value)) {
    return false;
  }
  if ("all" in value) {
    return (
      Array.isArray(value.all) &&
      value.all.every((child) => isValidCondition(child))
    );
  }
  if ("any" in value) {
    return (
      Array.isArray(value.any) &&
      value.any.every((child) => isValidCondition(child))
    );
  }
  if ("not" in value) {
    return isValidCondition(value.not);
  }
  if (
    typeof value.fact === "string" &&
    typeof value.op === "string" &&
    OPERATORS.has(value.op as Operator)
  ) {
    return true;
  }
  return false;
}

function isValidParsedRule(parsed: ParsedNaturalRule): boolean {
  return (
    isValidCondition(parsed.when) &&
    isPlainObject(parsed.then) &&
    typeof parsed.then.decision === "string" &&
    DECISIONS.has(parsed.then.decision) &&
    typeof parsed.then.reason === "string" &&
    FRAUD_REASONS.has(parsed.then.reason) &&
    typeof parsed.stop === "boolean"
  );
}

function sortRules(rules: CompiledRule[]): CompiledRule[] {
  return [...rules].sort((a, b) => {
    if (a.priority !== b.priority) {
      return a.priority - b.priority;
    }
    if (a.id < b.id) return -1;
    if (a.id > b.id) return 1;
    return 0;
  });
}

function extractDefault(rawRuleset: unknown): {
  decision: Decision;
  reason: FraudReason;
} {
  if (
    isPlainObject(rawRuleset) &&
    isPlainObject(rawRuleset.default) &&
    typeof rawRuleset.default.decision === "string" &&
    DECISIONS.has(rawRuleset.default.decision) &&
    typeof rawRuleset.default.reason === "string" &&
    FRAUD_REASONS.has(rawRuleset.default.reason)
  ) {
    return {
      decision: rawRuleset.default.decision as Decision,
      reason: rawRuleset.default.reason as FraudReason,
    };
  }
  return {
    decision: "APPROVE",
    reason: "NONE",
  };
}

/**
 * Fallback ruleset used when SESSION_START fails compilation (HTTP 422).
 * Keeps the configured default outcome with an empty rules list (Rule Language §1.8).
 */
export function createFallbackRuleset(rawRuleset: unknown): CompiledRuleset {
  const version =
    isPlainObject(rawRuleset) && typeof rawRuleset.version === "string"
      ? rawRuleset.version
      : "fallback";
  return {
    version,
    default: extractDefault(rawRuleset),
    rules: [],
  };
}

/**
 * Compiles an incoming ruleset into sorted CompiledRuleset.
 *
 * Currently assumes rules already carry their compiled JSON structure
 * (`when`, `then`, `stop`), or will throw CompilationError if only natural-language
 * `text` is present. See the TODO block below to plug in the NL rule parser.
 */
export async function compileRuleset(
  rawRuleset: IncomingRuleset
): Promise<CompiledRuleset> {
  if (
    !isPlainObject(rawRuleset) ||
    typeof rawRuleset.version !== "string" ||
    !isPlainObject(rawRuleset.default) ||
    typeof rawRuleset.default.decision !== "string" ||
    !DECISIONS.has(rawRuleset.default.decision) ||
    typeof rawRuleset.default.reason !== "string" ||
    !FRAUD_REASONS.has(rawRuleset.default.reason) ||
    !Array.isArray(rawRuleset.rules)
  ) {
    throw new CompilationError("Invalid ruleset envelope");
  }

  const compiledRules: CompiledRule[] = [];

  for (const rawRule of rawRuleset.rules) {
    if (
      !isPlainObject(rawRule) ||
      typeof rawRule.id !== "string" ||
      typeof rawRule.priority !== "number" ||
      !Number.isInteger(rawRule.priority) ||
      typeof rawRule.enabled !== "boolean"
    ) {
      throw new CompilationError("Invalid rule metadata");
    }

    if (
      rawRule.when !== undefined &&
      rawRule.then !== undefined &&
      typeof rawRule.stop === "boolean"
    ) {
      if (!isValidCondition(rawRule.when) || !isPlainObject(rawRule.then)) {
        throw new CompilationError(`Invalid compiled AST in rule "${rawRule.id}"`);
      }
      if (
        typeof rawRule.then.decision !== "string" ||
        !DECISIONS.has(rawRule.then.decision) ||
        typeof rawRule.then.reason !== "string" ||
        !FRAUD_REASONS.has(rawRule.then.reason)
      ) {
        throw new CompilationError(`Invalid outcome in rule "${rawRule.id}"`);
      }

      compiledRules.push({
        id: rawRule.id,
        priority: rawRule.priority,
        enabled: rawRule.enabled,
        when: rawRule.when,
        then: {
          decision: rawRule.then.decision as Decision,
          reason: rawRule.then.reason as FraudReason,
          freeze: rawRule.then.decision === "DECLINE" && rawRule.then.freeze === true,
        },
        stop: rawRule.stop,
      });
      continue;
    }

    if (typeof rawRule.text === "string" && rawRule.text.trim().length > 0) {
      const ruleText = rawRule.text;
      let parsed: ParsedNaturalRule | null =
        compiledRuleCache.get(ruleText) ?? null;

      if (!parsed) {
        const detResult = parseNaturalLanguageRuleDeterministic(ruleText);
        if (detResult && isValidParsedRule(detResult)) {
          parsed = detResult;
        } else {
          const llmResult = await compileNaturalRuleWithLLM(ruleText);
          if (llmResult && isValidParsedRule(llmResult)) {
            parsed = llmResult;
          }
        }
        if (parsed) {
          compiledRuleCache.set(ruleText, parsed);
        }
      }

      if (parsed) {
        compiledRules.push({
          id: rawRule.id,
          priority: rawRule.priority,
          enabled: rawRule.enabled,
          when: parsed.when,
          then: {
            decision: parsed.then.decision,
            reason: parsed.then.reason,
            freeze:
              parsed.then.decision === "DECLINE" && parsed.then.freeze === true,
          },
          stop: parsed.stop,
        });
        continue;
      }
    }

    throw new CompilationError(
      `Failed to compile rule "${rawRule.id}"`
    );
  }

  return {
    version: rawRuleset.version,
    default: {
      decision: rawRuleset.default.decision as Decision,
      reason: rawRuleset.default.reason as FraudReason,
    },
    rules: sortRules(compiledRules),
  };
}
