import {
  CompilationError,
  compileRuleset,
  createFallbackRuleset,
} from "./rule-compiler.js";
import { evaluateRuleset } from "./rule-engine.js";
import {
  MONEY_IN_TYPES,
  MONEY_OUT_TYPES,
  type CompiledRuleset,
  type DecideAction,
  type DecideResponse,
  type DecideSuccessBody,
  type ErrorCode,
  type FactValue,
  type NightWatchEvent,
  type SessionConfig,
} from "./types.js";
import { parseAndValidateRequest } from "./validation.js";

interface AccountState {
  accountId: string;
  customerId: string;
  availableBalance: number;
  frozen: boolean;
}

interface OpenHold {
  seq: number;
  accountId: string;
  amount: number;
  isInternal: boolean;
  receiverAccountId?: string;
  open: boolean;
}

interface PendingEntry {
  seq: number;
  event: NightWatchEvent;
  canonicalPayload: string;
  waiters: Array<(res: DecideResponse) => void>;
}

interface ProcessedRecord {
  canonicalPayload: string;
  response: DecideResponse;
}

interface SessionState {
  sessionId: string;
  config: SessionConfig;
  accounts: Map<string, AccountState>;
  ruleset: CompiledRuleset;
  history: NightWatchEvent[];
  holdsByHour: Map<string, number>;
  openHolds: Map<number, OpenHold>;
  processedEventsBySeq: Map<number, NightWatchEvent>;
  confirmedFraudPayees: Set<string>;
  processed: Map<number, ProcessedRecord>;
  nextExpectedSeq: number;
  pending: Map<number, PendingEntry>;
  inProgress: PendingEntry | null;
  missingSince: Map<number, number>;
  gapTimer: ReturnType<typeof setTimeout> | null;
  draining: boolean;
}

const sessions = new Map<string, SessionState>();
const startingSessions = new Map<
  string,
  { canonicalPayload: string; promise: Promise<DecideResponse> }
>();

function errorResponse(
  status: 400 | 409 | 422,
  error: ErrorCode
): DecideResponse {
  return { status, body: { error } };
}

function ackResponse(): DecideResponse {
  return {
    status: 200,
    body: {
      decision: "ACK",
      reason_codes: ["NONE"],
      matched_rules: [],
      actions: [],
    },
  };
}

function formatFactsSummary(facts: Record<string, FactValue>): string {
  const entries = Object.entries(facts);
  if (entries.length === 0) {
    return "";
  }
  return (
    "; facts: " +
    entries.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ")
  );
}

function buildMoneyExplanation(
  body: DecideSuccessBody,
  prefix?: string
): string {
  const base =
    prefix ??
    (body.matched_rules.length > 0
      ? `${body.decision} by ${body.matched_rules.join(", ")} (${body.reason_codes.join(", ")})`
      : `${body.decision} (${body.reason_codes.join(", ")})`);
  const factsPart = body.facts ? formatFactsSummary(body.facts) : "";
  return `${base}${factsPart}.`;
}

async function processSingleEvent(
  session: SessionState,
  event: NightWatchEvent
): Promise<DecideResponse> {
  session.processedEventsBySeq.set(event.seq, event);

  if (event.type === "RULES_UPDATE") {
    try {
      const compiled = await compileRuleset(event.rules!);
      session.ruleset = compiled;
      session.history.push(event);
      return ackResponse();
    } catch (err) {
      if (err instanceof CompilationError) {
        session.history.push(event);
        return errorResponse(422, "COMPILATION_FAILED");
      }
      throw err;
    }
  }

  if (event.type === "ANALYST_VERDICT") {
    const refSeq = event.ref_seq!;
    const verdict = event.verdict!;

    const hold = session.openHolds.get(refSeq);
    if (hold && hold.open) {
      hold.open = false;
      if (verdict === "FRAUD") {
        const sender = session.accounts.get(hold.accountId);
        if (sender) {
          sender.availableBalance += hold.amount;
        }
      } else if (verdict === "LEGIT" && hold.isInternal && hold.receiverAccountId) {
        const receiver = session.accounts.get(hold.receiverAccountId);
        if (receiver) {
          receiver.availableBalance += hold.amount;
        }
      }
    }

    if (verdict === "FRAUD") {
      const targetEvent = session.processedEventsBySeq.get(refSeq);
      if (
        targetEvent &&
        targetEvent.type === "TRANSFER" &&
        targetEvent.counterparty
      ) {
        session.confirmedFraudPayees.add(targetEvent.counterparty.account_id);
      }
    }

    session.history.push(event);
    return ackResponse();
  }

  const isMoneyIn = MONEY_IN_TYPES.has(event.type);
  const isMoneyOut = MONEY_OUT_TYPES.has(event.type);

  if (!isMoneyIn && !isMoneyOut) {
    session.history.push(event);
    return ackResponse();
  }

  const acct = session.accounts.get(event.account_id!)!;
  const amount = event.amount!;

  // Step 1: Money coming in
  if (isMoneyIn) {
    acct.availableBalance += amount;
    session.history.push(event);
    const body: DecideSuccessBody = {
      decision: "APPROVE",
      reason_codes: ["NONE"],
      matched_rules: [],
      actions: [],
      balance_after: acct.availableBalance,
    };
    body.explanation = buildMoneyExplanation(
      body,
      `APPROVE incoming ${event.type} of ${amount}`
    );
    return { status: 200, body };
  }

  // Step 2: Frozen account
  if (acct.frozen) {
    session.history.push(event);
    const body: DecideSuccessBody = {
      decision: "DECLINE",
      reason_codes: ["ACCOUNT_FROZEN"],
      matched_rules: [],
      actions: [],
      balance_after: acct.availableBalance,
    };
    body.explanation = buildMoneyExplanation(
      body,
      `DECLINE (ACCOUNT_FROZEN) on frozen account ${acct.accountId}`
    );
    return { status: 200, body };
  }

  // Step 3: Funds check
  if (acct.availableBalance < amount) {
    session.history.push(event);
    const body: DecideSuccessBody = {
      decision: "DECLINE",
      reason_codes: ["INSUFFICIENT_FUNDS"],
      matched_rules: [],
      actions: [],
      balance_after: acct.availableBalance,
    };
    body.explanation = buildMoneyExplanation(
      body,
      `DECLINE (INSUFFICIENT_FUNDS): available ${acct.availableBalance} < amount ${amount}`
    );
    return { status: 200, body };
  }

  // Step 4: Rule engine
  const evalResult = evaluateRuleset(session.ruleset, event, {
    history: session.history,
    accountBalanceBefore: acct.availableBalance,
    confirmedFraudPayees: session.confirmedFraudPayees,
  });

  let decision = evalResult.decision;
  let reasonCodes = evalResult.reason_codes;
  const matchedRules = evalResult.matched_rules;

  // Step 5: Hold capacity
  if (decision === "HOLD") {
    const used = session.holdsByHour.get(event.dhakaHourBucket) ?? 0;
    if (used >= session.config.hold_capacity_per_hour) {
      decision = "APPROVE";
      reasonCodes = ["HOLD_CAPACITY_EXCEEDED"];
    } else {
      session.holdsByHour.set(event.dhakaHourBucket, used + 1);
    }
  }

  // Step 6: Freeze
  const actions: DecideAction[] = [];
  if (decision === "DECLINE" && evalResult.shouldFreeze) {
    actions.push({ type: "FREEZE", account_id: acct.accountId });
    acct.frozen = true;
  }

  // Step 7: Apply and store
  const isInternalTransfer =
    event.type === "TRANSFER" && event.rail === "INTERNAL";
  const receiverAccountId = isInternalTransfer
    ? event.counterparty?.account_id
    : undefined;

  if (decision === "APPROVE") {
    acct.availableBalance -= amount;
    if (receiverAccountId) {
      const receiver = session.accounts.get(receiverAccountId);
      if (receiver) {
        receiver.availableBalance += amount;
      }
    }
  } else if (decision === "HOLD") {
    acct.availableBalance -= amount;
    session.openHolds.set(event.seq, {
      seq: event.seq,
      accountId: acct.accountId,
      amount,
      isInternal: isInternalTransfer,
      receiverAccountId,
      open: true,
    });
  }

  session.history.push(event);

  const body: DecideSuccessBody = {
    decision,
    reason_codes: reasonCodes,
    matched_rules: matchedRules,
    actions,
    balance_after: acct.availableBalance,
    facts: evalResult.facts,
  };
  body.explanation = buildMoneyExplanation(body);
  return { status: 200, body };
}

async function drainSession(session: SessionState): Promise<void> {
  if (session.draining) {
    return;
  }
  session.draining = true;

  try {
    if (session.gapTimer) {
      clearTimeout(session.gapTimer);
      session.gapTimer = null;
    }

    while (true) {
      while (session.pending.has(session.nextExpectedSeq)) {
        const entry = session.pending.get(session.nextExpectedSeq)!;
        session.pending.delete(session.nextExpectedSeq);
        session.missingSince.delete(session.nextExpectedSeq);
        session.inProgress = entry;

        let response: DecideResponse;
        try {
          response = await processSingleEvent(session, entry.event);
        } finally {
          session.inProgress = null;
        }

        session.processed.set(entry.seq, {
          canonicalPayload: entry.canonicalPayload,
          response,
        });
        session.nextExpectedSeq++;

        for (const resolve of entry.waiters) {
          resolve(response);
        }
      }

      if (session.pending.size === 0) {
        break;
      }

      const now = Date.now();
      const missingSeq = session.nextExpectedSeq;
      let since = session.missingSince.get(missingSeq);
      if (since === undefined) {
        since = now;
        session.missingSince.set(missingSeq, since);
      }

      const deadline = since + session.config.gap_timeout_ms;
      if (now >= deadline) {
        session.missingSince.delete(missingSeq);
        session.nextExpectedSeq++;
        continue;
      }

      const waitMs = Math.max(1, deadline - now);
      session.gapTimer = setTimeout(() => {
        session.gapTimer = null;
        void drainSession(session);
      }, waitMs);
      break;
    }
  } finally {
    session.draining = false;
  }
}

async function createSession(
  event: NightWatchEvent,
  canonicalPayload: string
): Promise<DecideResponse> {
  const cfg = event.config!;
  const accounts = new Map<string, AccountState>();
  for (const acct of cfg.accounts) {
    accounts.set(acct.account_id, {
      accountId: acct.account_id,
      customerId: acct.customer_id,
      availableBalance: acct.balance,
      frozen: false,
    });
  }

  let ruleset: CompiledRuleset;
  let response: DecideResponse;
  try {
    ruleset = await compileRuleset(cfg.rules);
    response = ackResponse();
  } catch (err) {
    if (err instanceof CompilationError) {
      ruleset = createFallbackRuleset(cfg.rules);
      response = errorResponse(422, "COMPILATION_FAILED");
    } else {
      throw err;
    }
  }

  const session: SessionState = {
    sessionId: event.session_id,
    config: cfg,
    accounts,
    ruleset,
    history: [event],
    holdsByHour: new Map(),
    openHolds: new Map(),
    processedEventsBySeq: new Map([[event.seq, event]]),
    confirmedFraudPayees: new Set(),
    processed: new Map([
      [event.seq, { canonicalPayload, response }],
    ]),
    nextExpectedSeq: 2,
    pending: new Map(),
    inProgress: null,
    missingSince: new Map(),
    gapTimer: null,
    draining: false,
  };

  sessions.set(event.session_id, session);
  return response;
}

export async function handleDecide(rawText: string): Promise<DecideResponse> {
  const validated = parseAndValidateRequest(rawText);
  if (!validated.ok) {
    return errorResponse(validated.status, validated.error);
  }

  const { event, canonicalPayload } = validated;
  const sessionId = event.session_id;

  if (event.type === "SESSION_START") {
    const existing = sessions.get(sessionId);
    if (existing) {
      const prev = existing.processed.get(1);
      if (prev) {
        return prev.canonicalPayload === canonicalPayload
          ? prev.response
          : errorResponse(409, "PAYLOAD_MISMATCH");
      }
    }

    const inflight = startingSessions.get(sessionId);
    if (inflight) {
      if (inflight.canonicalPayload !== canonicalPayload) {
        return errorResponse(409, "PAYLOAD_MISMATCH");
      }
      return inflight.promise;
    }

    const promise = createSession(event, canonicalPayload).finally(() => {
      startingSessions.delete(sessionId);
    });
    startingSessions.set(sessionId, { canonicalPayload, promise });
    return promise;
  }

  const inflightStart = startingSessions.get(sessionId);
  if (inflightStart) {
    await inflightStart.promise;
  }

  const session = sessions.get(sessionId);
  if (!session) {
    return errorResponse(400, "UNKNOWN_SESSION");
  }

  if (
    MONEY_IN_TYPES.has(event.type) ||
    MONEY_OUT_TYPES.has(event.type)
  ) {
    if (!event.account_id || !session.accounts.has(event.account_id)) {
      return errorResponse(400, "UNKNOWN_ACCOUNT");
    }
    if (
      event.type === "TRANSFER" &&
      event.rail === "INTERNAL" &&
      (!event.counterparty ||
        !session.accounts.has(event.counterparty.account_id))
    ) {
      return errorResponse(400, "UNKNOWN_ACCOUNT");
    }
  }

  const processed = session.processed.get(event.seq);
  if (processed) {
    return processed.canonicalPayload === canonicalPayload
      ? processed.response
      : errorResponse(409, "PAYLOAD_MISMATCH");
  }

  if (session.inProgress && session.inProgress.seq === event.seq) {
    if (session.inProgress.canonicalPayload !== canonicalPayload) {
      return errorResponse(409, "PAYLOAD_MISMATCH");
    }
    return new Promise<DecideResponse>((resolve) => {
      session.inProgress!.waiters.push(resolve);
    });
  }

  const buffered = session.pending.get(event.seq);
  if (buffered) {
    if (buffered.canonicalPayload !== canonicalPayload) {
      return errorResponse(409, "PAYLOAD_MISMATCH");
    }
    return new Promise<DecideResponse>((resolve) => {
      buffered.waiters.push(resolve);
    });
  }

  if (event.seq < session.nextExpectedSeq) {
    return errorResponse(409, "STALE_SEQ");
  }

  return new Promise<DecideResponse>((resolve) => {
    const entry: PendingEntry = {
      seq: event.seq,
      event,
      canonicalPayload,
      waiters: [resolve],
    };
    session.pending.set(event.seq, entry);
    session.missingSince.delete(event.seq);

    const now = Date.now();
    for (let k = session.nextExpectedSeq; k < event.seq; k++) {
      if (
        !(session.inProgress && session.inProgress.seq === k) &&
        !session.pending.has(k) &&
        !session.missingSince.has(k)
      ) {
        session.missingSince.set(k, now);
      }
    }

    void drainSession(session);
  });
}

export function resetSessionsForTest(): void {
  for (const session of sessions.values()) {
    if (session.gapTimer) {
      clearTimeout(session.gapTimer);
      session.gapTimer = null;
    }
    for (const entry of session.pending.values()) {
      for (const resolve of entry.waiters) {
        resolve(errorResponse(409, "STALE_SEQ"));
      }
    }
    session.pending.clear();
  }
  sessions.clear();
  startingSessions.clear();
}
