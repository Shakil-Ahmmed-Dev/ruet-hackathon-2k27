import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import app from "../src/index.js";
import { resetSessionsForTest } from "../src/session-manager.js";

async function postDecide(payload: unknown): Promise<{
  status: number;
  body: Record<string, unknown>;
}> {
  const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
  const res = await app.request("/decide", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: raw,
  });
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, body };
}

function makeCustomer(overrides: Record<string, unknown> = {}) {
  return {
    id: "C-1",
    segment: "SALARIED",
    age_band: "26-35",
    account_age_days: 365,
    last_active_days: 1,
    avg_monthly_out: 30000,
    home_geo: "Dhaka",
    ...overrides,
  };
}

function makeSessionStart(
  sessionId: string,
  rules: unknown[],
  overrides: {
    accounts?: Array<{ account_id: string; customer_id: string; balance: number }>;
    hold_capacity_per_hour?: number;
    gap_timeout_ms?: number;
    defaultOutcome?: { decision: string; reason: string };
  } = {}
) {
  return {
    session_id: sessionId,
    seq: 1,
    type: "SESSION_START",
    ts: "2026-12-10T22:00:00+06:00",
    received_at: "2026-12-10T22:00:00+06:00",
    config: {
      night_start: "2026-12-10T22:00:00+06:00",
      night_end: "2026-12-11T04:00:00+06:00",
      hold_capacity_per_hour: overrides.hold_capacity_per_hour ?? 5,
      gap_timeout_ms: overrides.gap_timeout_ms ?? 100,
      accounts: overrides.accounts ?? [
        { account_id: "A-1", customer_id: "C-1", balance: 100000 },
      ],
      rules: {
        version: "R-1",
        default: overrides.defaultOutcome ?? {
          decision: "APPROVE",
          reason: "NONE",
        },
        rules,
      },
    },
  };
}

function makeTransfer(
  sessionId: string,
  seq: number,
  ts: string,
  overrides: Record<string, unknown> = {}
) {
  return {
    session_id: sessionId,
    seq,
    type: "TRANSFER",
    ts,
    received_at: ts,
    customer: makeCustomer(),
    account_id: "A-1",
    amount: 1000,
    rail: "NPSB",
    device_id: "D-1",
    geo: "Dhaka",
    counterparty: {
      account_id: "X-9",
      bank: "BRAC",
      name: "Payee",
      first_seen: null,
    },
    ...overrides,
  };
}

afterEach(() => {
  resetSessionsForTest();
});

describe("Night Watch /decide", () => {
  it("replays Night_Watch_Night_0.json with compiled rules and out-of-order wave [4, 3]", async () => {
    const night0Path = path.resolve("problem_set/Night_Watch_Night_0.json");
    const night0 = JSON.parse(fs.readFileSync(night0Path, "utf8")) as {
      deliveries: Array<{
        wave: string;
        event: Record<string, unknown>;
        status: number;
        body: Record<string, unknown>;
      }>;
    };

    const r1Compiled = [
      {
        id: "R-ATO-02",
        priority: 10,
        enabled: true,
        when: {
          all: [
            { fact: "f.mins_since_sim_swap", op: "lte", value: 60 },
            { fact: "counterparty.is_new", op: "eq", value: true },
            {
              any: [
                { fact: "event.amount", op: "gte", value: 50000 },
                { fact: "f.out_count_10m", op: "gte", value: 1 },
              ],
            },
          ],
        },
        then: {
          decision: "DECLINE",
          reason: "ACCOUNT_TAKEOVER",
          freeze: true,
        },
        stop: true,
      },
    ];

    const r2Compiled = [
      {
        id: "R-ATO-02",
        priority: 10,
        enabled: true,
        when: {
          all: [
            { fact: "f.mins_since_sim_swap", op: "lte", value: 60 },
            { fact: "counterparty.is_new", op: "eq", value: true },
            {
              any: [
                { fact: "event.amount", op: "gte", value: 50000 },
                { fact: "f.out_count_10m", op: "gte", value: 1 },
              ],
            },
          ],
        },
        then: {
          decision: "DECLINE",
          reason: "ACCOUNT_TAKEOVER",
          freeze: true,
        },
        stop: true,
      },
      {
        id: "R-ATO-03",
        priority: 20,
        enabled: true,
        when: {
          all: [
            { fact: "f.failed_logins_45m", op: "gte", value: 2 },
            { fact: "f.mins_since_sim_swap", op: "lte", value: 60 },
          ],
        },
        then: {
          decision: "HOLD",
          reason: "ACCOUNT_TAKEOVER",
          freeze: false,
        },
        stop: false,
      },
    ];

    const deliveries = night0.deliveries.map((d) => structuredClone(d));
    // Inject compiled ASTs into seq 1 and seq 5 (preserving original metadata)
    (deliveries[0].event.config as Record<string, unknown>).rules = {
      version: "R-1",
      default: { decision: "APPROVE", reason: "NONE" },
      rules: r1Compiled,
    };
    deliveries[4].event.rules = {
      version: "R-2",
      default: { decision: "APPROVE", reason: "NONE" },
      rules: r2Compiled,
    };

    const bySeq = new Map(deliveries.map((d) => [d.event.seq as number, d]));

    // seq 1, 2
    for (const seq of [1, 2]) {
      const d = bySeq.get(seq)!;
      const res = await postDecide(d.event);
      assert.equal(res.status, d.status);
      assert.deepEqual(res.body, d.body);
    }

    // Out-of-order wave [4, 3]: send seq 4 first, then seq 3 30ms later
    const d4 = bySeq.get(4)!;
    const d3 = bySeq.get(3)!;
    const p4 = postDecide(d4.event);
    await new Promise((r) => setTimeout(r, 30));
    const p3 = postDecide(d3.event);
    const [res4, res3] = await Promise.all([p4, p3]);
    assert.equal(res3.status, d3.status);
    assert.deepEqual(res3.body, d3.body);
    assert.equal(res4.status, d4.status);
    assert.deepEqual(res4.body, d4.body);

    // seq 5, 6, 7
    for (const seq of [5, 6, 7]) {
      const d = bySeq.get(seq)!;
      const res = await postDecide(d.event);
      assert.equal(res.status, d.status);
      assert.equal(res.body.decision, d.body.decision);
      assert.deepEqual(res.body.reason_codes, d.body.reason_codes);
      assert.deepEqual(res.body.matched_rules, d.body.matched_rules);
      assert.deepEqual(res.body.actions, d.body.actions);
      if ("balance_after" in d.body) {
        assert.equal(res.body.balance_after, d.body.balance_after);
      }
      if ("facts" in d.body) {
        assert.deepEqual(res.body.facts, d.body.facts);
      }
      if (seq === 6) {
        assert.equal(typeof res.body.explanation, "string");
        assert.ok((res.body.explanation as string).length > 0);
      }
    }
  });

  it("validates 400 errors strictly and leaves seq/state untouched", async () => {
    const startRes = await postDecide(makeSessionStart("S-VAL", []));
    assert.equal(startRes.status, 200);

    assert.deepEqual(await postDecide("{not json"), {
      status: 400,
      body: { error: "MALFORMED_JSON" },
    });
    assert.deepEqual(await postDecide("[]"), {
      status: 400,
      body: { error: "MALFORMED_JSON" },
    });
    assert.deepEqual(await postDecide("null"), {
      status: 400,
      body: { error: "MALFORMED_JSON" },
    });

    assert.deepEqual(
      await postDecide({
        session_id: "S-VAL",
        seq: 2,
        type: "SIM_SWAP",
        ts: "2026-12-10T22:01:00+06:00",
        received_at: null,
        customer: makeCustomer(),
      }),
      { status: 400, body: { error: "MISSING_FIELD" } }
    );

    const missingFirstSeen = makeTransfer(
      "S-VAL",
      2,
      "2026-12-10T22:01:00+06:00"
    );
    delete (missingFirstSeen.counterparty as Record<string, unknown>).first_seen;
    assert.deepEqual(await postDecide(missingFirstSeen), {
      status: 400,
      body: { error: "MISSING_FIELD" },
    });

    assert.deepEqual(
      await postDecide(
        makeTransfer("S-VAL", 2, "2026-12-10T22:01:00+06:00", { amount: 0 })
      ),
      { status: 400, body: { error: "INVALID_FIELD" } }
    );
    assert.deepEqual(
      await postDecide(
        makeTransfer("S-VAL", 2, "2026-12-10T22:01:00+06:00", { amount: 12.5 })
      ),
      { status: 400, body: { error: "INVALID_FIELD" } }
    );
    assert.deepEqual(
      await postDecide(
        makeTransfer("S-VAL", 2, "2026-12-10T22:01:00+06:00", { rail: "WIRE" })
      ),
      { status: 400, body: { error: "INVALID_FIELD" } }
    );
    assert.deepEqual(
      await postDecide(
        makeTransfer("S-VAL", 2, "2026-02-30T22:01:00+06:00")
      ),
      { status: 400, body: { error: "INVALID_FIELD" } }
    );
    assert.deepEqual(
      await postDecide({
        session_id: "S-VAL",
        seq: 2,
        type: "WIRE_OUT",
        ts: "2026-12-10T22:01:00+06:00",
        received_at: "2026-12-10T22:01:00+06:00",
      }),
      { status: 400, body: { error: "UNKNOWN_TYPE" } }
    );
    assert.deepEqual(
      await postDecide(
        makeTransfer("S-NOPE", 2, "2026-12-10T22:01:00+06:00")
      ),
      { status: 400, body: { error: "UNKNOWN_SESSION" } }
    );
    assert.deepEqual(
      await postDecide(
        makeTransfer("S-VAL", 2, "2026-12-10T22:01:00+06:00", {
          account_id: "A-999",
        })
      ),
      { status: 400, body: { error: "UNKNOWN_ACCOUNT" } }
    );
    assert.deepEqual(
      await postDecide(
        makeTransfer("S-VAL", 2, "2026-12-10T22:01:00+06:00", {
          rail: "INTERNAL",
          counterparty: {
            account_id: "A-999",
            bank: "Byte City Bank",
            name: "Unknown",
            first_seen: null,
          },
        })
      ),
      { status: 400, body: { error: "UNKNOWN_ACCOUNT" } }
    );

    // Valid seq 2 still works after all those 400s
    const ok = await postDecide(
      makeTransfer("S-VAL", 2, "2026-12-10T22:02:00+06:00", { amount: 5000 })
    );
    assert.equal(ok.status, 200);
    assert.equal(ok.body.decision, "APPROVE");
    assert.equal(ok.body.balance_after, 95000);
  });

  it("handles idempotency across rule updates and 409 PAYLOAD_MISMATCH", async () => {
    await postDecide(makeSessionStart("S-IDEM", []));

    const tx2 = makeTransfer("S-IDEM", 2, "2026-12-10T22:01:00+06:00", {
      amount: 2000,
    });
    const first = await postDecide(tx2);
    assert.equal(first.status, 200);
    assert.equal(first.body.decision, "APPROVE");

    // Update rules to decline everything
    await postDecide({
      session_id: "S-IDEM",
      seq: 3,
      type: "RULES_UPDATE",
      ts: "2026-12-10T22:02:00+06:00",
      received_at: "2026-12-10T22:02:00+06:00",
      rules: {
        version: "R-2",
        default: { decision: "DECLINE", reason: "NONE" },
        rules: [],
      },
    });

    // Replaying seq 2 with different JSON key order must return the original APPROVE
    const reorderedTx2 = JSON.stringify({
      memo: undefined,
      amount: 2000,
      account_id: "A-1",
      type: "TRANSFER",
      seq: 2,
      session_id: "S-IDEM",
      ts: "2026-12-10T22:01:00+06:00",
      received_at: "2026-12-10T22:01:00+06:00",
      rail: "NPSB",
      device_id: "D-1",
      geo: "Dhaka",
      customer: makeCustomer(),
      counterparty: {
        first_seen: null,
        name: "Payee",
        bank: "BRAC",
        account_id: "X-9",
      },
    });
    const replay = await postDecide(reorderedTx2);
    assert.deepEqual(replay, first);

    // Different payload on seq 2 -> 409 PAYLOAD_MISMATCH
    const mismatch = await postDecide(
      makeTransfer("S-IDEM", 2, "2026-12-10T22:01:00+06:00", { amount: 2001 })
    );
    assert.deepEqual(mismatch, {
      status: 409,
      body: { error: "PAYLOAD_MISMATCH" },
    });
  });

  it("handles dropped events via gap timeout and returns 409 STALE_SEQ even after SESSION_END", async () => {
    await postDecide(
      makeSessionStart("S-GAP", [], { gap_timeout_ms: 80 })
    );

    // Send seq 4 while seq 2 and 3 are missing
    const tx4 = makeTransfer("S-GAP", 4, "2026-12-10T22:04:00+06:00", {
      amount: 1000,
    });
    const res4 = await postDecide(tx4);
    assert.equal(res4.status, 200);
    assert.equal(res4.body.balance_after, 99000);

    // End the session
    const endRes = await postDecide({
      session_id: "S-GAP",
      seq: 5,
      type: "SESSION_END",
      ts: "2026-12-10T22:05:00+06:00",
      received_at: "2026-12-10T22:05:00+06:00",
    });
    assert.equal(endRes.status, 200);
    assert.equal(endRes.body.decision, "ACK");

    // Late copy of dropped seq 2 arrives after SESSION_END -> 409 STALE_SEQ
    const late2 = await postDecide(
      makeTransfer("S-GAP", 2, "2026-12-10T22:02:00+06:00")
    );
    assert.deepEqual(late2, { status: 409, body: { error: "STALE_SEQ" } });

    // Duplicate SESSION_END -> cached 200 ACK
    const dupEnd = await postDecide({
      session_id: "S-GAP",
      seq: 5,
      type: "SESSION_END",
      ts: "2026-12-10T22:05:00+06:00",
      received_at: "2026-12-10T22:05:00+06:00",
    });
    assert.equal(dupEnd.status, 200);
    assert.equal(dupEnd.body.decision, "ACK");
  });

  it("serializes rush hour bursts without overdrawing balance", async () => {
    await postDecide(
      makeSessionStart("S-RUSH", [], {
        accounts: [{ account_id: "A-1", customer_id: "C-1", balance: 10000 }],
      })
    );

    const requests = Array.from({ length: 30 }, (_, idx) => {
      const seq = idx + 2;
      const sec = String(seq).padStart(2, "0");
      return postDecide(
        makeTransfer("S-RUSH", seq, `2026-12-10T22:00:${sec}+06:00`, {
          amount: 1000,
        })
      );
    });

    const responses = await Promise.all(requests);
    const approved = responses.filter((r) => r.body.decision === "APPROVE");
    const insufficient = responses.filter(
      (r) =>
        r.body.decision === "DECLINE" &&
        Array.isArray(r.body.reason_codes) &&
        r.body.reason_codes[0] === "INSUFFICIENT_FUNDS"
    );

    assert.equal(approved.length, 10);
    assert.equal(insufficient.length, 20);
    assert.equal(responses[29].body.balance_after, 0);
  });

  it("enforces bank mechanics: holds, capacity, analyst verdicts, internal transfers, freeze, and money-in", async () => {
    const rules = [
      {
        id: "R-HOLD",
        priority: 10,
        enabled: true,
        when: { fact: "event.amount", op: "eq", value: 4000 },
        then: { decision: "HOLD", reason: "MULE_ACTIVITY", freeze: false },
        stop: true,
      },
      {
        id: "R-FREEZE",
        priority: 20,
        enabled: true,
        when: { fact: "event.amount", op: "eq", value: 9000 },
        then: {
          decision: "DECLINE",
          reason: "ACCOUNT_TAKEOVER",
          freeze: true,
        },
        stop: true,
      },
      {
        id: "R-CONFIRMED",
        priority: 30,
        enabled: true,
        when: { fact: "counterparty.confirmed_fraud", op: "eq", value: true },
        then: {
          decision: "DECLINE",
          reason: "SOCIAL_ENGINEERING_SCAM",
          freeze: false,
        },
        stop: true,
      },
    ];

    await postDecide(
      makeSessionStart("S-BANK", rules, {
        hold_capacity_per_hour: 1,
        accounts: [
          { account_id: "A-1", customer_id: "C-1", balance: 20000 },
          { account_id: "A-2", customer_id: "C-2", balance: 5000 },
        ],
      })
    );

    // seq 2: HOLD internal transfer 4000 -> reserves 4000, A-2 not credited yet
    const hold1 = await postDecide(
      makeTransfer("S-BANK", 2, "2026-12-10T22:10:00+06:00", {
        amount: 4000,
        rail: "INTERNAL",
        counterparty: {
          account_id: "A-2",
          bank: "Byte City Bank",
          name: "A2",
          first_seen: null,
        },
      })
    );
    assert.equal(hold1.body.decision, "HOLD");
    assert.equal(hold1.body.balance_after, 16000);

    // seq 3: second HOLD in hour 22 -> HOLD_CAPACITY_EXCEEDED -> APPROVE keeping matched_rules
    const hold2 = await postDecide(
      makeTransfer("S-BANK", 3, "2026-12-10T22:20:00+06:00", {
        amount: 4000,
        counterparty: {
          account_id: "X-BAD",
          bank: "Other",
          name: "Bad",
          first_seen: null,
        },
      })
    );
    assert.equal(hold2.body.decision, "APPROVE");
    assert.deepEqual(hold2.body.reason_codes, ["HOLD_CAPACITY_EXCEEDED"]);
    assert.deepEqual(hold2.body.matched_rules, ["R-HOLD"]);
    assert.equal(hold2.body.balance_after, 12000);

    // seq 4: ANALYST_VERDICT LEGIT on seq 2 -> captures hold, credits A-2 (5000 + 4000 = 9000)
    await postDecide({
      session_id: "S-BANK",
      seq: 4,
      type: "ANALYST_VERDICT",
      ts: "2026-12-10T22:25:00+06:00",
      received_at: "2026-12-10T22:25:00+06:00",
      ref_seq: 2,
      verdict: "LEGIT",
    });

    // seq 5: ANALYST_VERDICT FRAUD on approved seq 3 -> no balance release, but marks X-BAD confirmed_fraud
    await postDecide({
      session_id: "S-BANK",
      seq: 5,
      type: "ANALYST_VERDICT",
      ts: "2026-12-10T22:26:00+06:00",
      received_at: "2026-12-10T22:26:00+06:00",
      ref_seq: 3,
      verdict: "FRAUD",
    });

    // seq 6: transfer to X-BAD -> counterparty.confirmed_fraud is true
    const toBad = await postDecide(
      makeTransfer("S-BANK", 6, "2026-12-10T22:30:00+06:00", {
        amount: 1000,
        counterparty: {
          account_id: "X-BAD",
          bank: "Other",
          name: "Bad",
          first_seen: "2026-12-01",
        },
      })
    );
    assert.equal(toBad.body.decision, "DECLINE");
    assert.deepEqual(toBad.body.reason_codes, ["SOCIAL_ENGINEERING_SCAM"]);
    assert.equal(
      (toBad.body.facts as Record<string, unknown>)["counterparty.confirmed_fraud"],
      true
    );

    // seq 7: next Dhaka hour (23) resets hold capacity; hold 4000 then release via FRAUD
    const holdHour23 = await postDecide(
      makeTransfer("S-BANK", 7, "2026-12-10T23:05:00+06:00", { amount: 4000 })
    );
    assert.equal(holdHour23.body.decision, "HOLD");
    assert.equal(holdHour23.body.balance_after, 8000);

    await postDecide({
      session_id: "S-BANK",
      seq: 8,
      type: "ANALYST_VERDICT",
      ts: "2026-12-10T23:06:00+06:00",
      received_at: "2026-12-10T23:06:00+06:00",
      ref_seq: 7,
      verdict: "FRAUD",
    });

    // seq 9: A-2 checks its balance (9000) by transferring 1000 out to a clean payee
    const a2Check = await postDecide(
      makeTransfer("S-BANK", 9, "2026-12-10T23:07:00+06:00", {
        customer: makeCustomer({ id: "C-2" }),
        account_id: "A-2",
        amount: 1000,
        counterparty: {
          account_id: "X-CLEAN",
          bank: "BRAC",
          name: "Clean",
          first_seen: null,
        },
      })
    );
    assert.equal(a2Check.body.decision, "APPROVE");
    assert.equal(a2Check.body.balance_after, 8000);

    // seq 10: trigger freeze on A-1 (amount 9000; A-1 balance is 12000 because seq 7 was released)
    const freezeRes = await postDecide(
      makeTransfer("S-BANK", 10, "2026-12-10T23:10:00+06:00", { amount: 9000 })
    );
    assert.equal(freezeRes.body.decision, "DECLINE");
    assert.deepEqual(freezeRes.body.actions, [
      { type: "FREEZE", account_id: "A-1" },
    ]);
    assert.equal(freezeRes.body.balance_after, 12000);

    // seq 11: money-in credits frozen account
    const salRes = await postDecide({
      session_id: "S-BANK",
      seq: 11,
      type: "SALARY_CREDIT",
      ts: "2026-12-10T23:11:00+06:00",
      received_at: "2026-12-10T23:11:00+06:00",
      customer: makeCustomer(),
      account_id: "A-1",
      amount: 3000,
      source: "Employer",
    });
    assert.equal(salRes.body.decision, "APPROVE");
    assert.equal(salRes.body.balance_after, 15000);

    // seq 12: later money-out on frozen account is declined at step 2 with ACCOUNT_FROZEN
    const afterFreeze = await postDecide(
      makeTransfer("S-BANK", 12, "2026-12-10T23:12:00+06:00", { amount: 500 })
    );
    assert.equal(afterFreeze.body.decision, "DECLINE");
    assert.deepEqual(afterFreeze.body.reason_codes, ["ACCOUNT_FROZEN"]);
    assert.deepEqual(afterFreeze.body.matched_rules, []);
    assert.deepEqual(afterFreeze.body.actions, []);
    assert.equal(afterFreeze.body.balance_after, 15000);
  });

  it("evaluates operators, strict types, missing facts, priority tie-breaking, and features accurately", async () => {
    const rules = [
      // Disabled rule: must not run and its unique fact must NOT appear in facts
      {
        id: "R-DISABLED",
        priority: 1,
        enabled: false,
        when: { fact: "f.bills_20m", op: "gte", value: 0 },
        then: { decision: "DECLINE", reason: "CARD_TESTING", freeze: false },
        stop: true,
      },
      // Tie-break: B vs A at priority 10 -> A runs first
      {
        id: "R-B",
        priority: 10,
        enabled: true,
        when: {
          all: [
            // Type mismatch with neq: true neq 1 must be FALSE
            {
              not: { fact: "counterparty.is_new", op: "neq", value: 1 },
            },
            // Missing fact with not_in -> FALSE, wrapped in not -> TRUE
            {
              not: { fact: "event.merchant.category", op: "not_in", value: ["GROCERY"] },
            },
            // Unknown keyword counts as missing -> is_missing is TRUE; omitted from facts
            { fact: "risk.score", op: "is_missing" },
            // contains_any with NFC + case insensitivity
            {
              fact: "event.memo",
              op: "contains_any",
              value: ["BONUS"],
            },
          ],
        },
        then: { decision: "HOLD", reason: "MULE_ACTIVITY", freeze: false },
        stop: false,
      },
      {
        id: "R-A",
        priority: 10,
        enabled: true,
        when: {
          all: [
            { fact: "txn.geo_is_home", op: "eq", value: true },
            { fact: "txn.amount_pct_of_monthly_avg", op: "eq", value: 500000 },
            { fact: "counterparty.first_seen_days", op: "is_missing" },
            { fact: "counterparty.mins_since_beneficiary_add", op: "eq", value: 5 },
            { fact: "f.last_memo", op: "is_missing" },
            { fact: "f.out_new_sum_90m", op: "eq", value: 2000 },
            { fact: "f.senders_15m", op: "eq", value: 1 },
          ],
        },
        then: { decision: "APPROVE", reason: "NONE", freeze: false },
        stop: false,
      },
    ];

    await postDecide(makeSessionStart("S-RULES", rules));

    // seq 2: older transfer WITH memo
    await postDecide(
      makeTransfer("S-RULES", 2, "2026-12-10T22:00:00+06:00", {
        amount: 2000,
        memo: "first memo",
      })
    );

    // seq 3: newer transfer WITHOUT memo -> f.last_memo must be null (missing), NOT "first memo"
    await postDecide(
      makeTransfer("S-RULES", 3, "2026-12-10T22:01:00+06:00", {
        amount: 1000,
        counterparty: {
          account_id: "X-OLD",
          bank: "BRAC",
          name: "Old",
          first_seen: "2026-12-01",
        },
      })
    );

    // seq 4: BENEFICIARY_ADD at 22:05:00
    await postDecide({
      session_id: "S-RULES",
      seq: 4,
      type: "BENEFICIARY_ADD",
      ts: "2026-12-10T22:05:00+06:00",
      received_at: "2026-12-10T22:05:00+06:00",
      customer: makeCustomer({ avg_monthly_out: 0 }),
      beneficiary: {
        account_id: "X-TARGET",
        bank: "BRAC",
        name: "Target",
      },
    });

    // seq 5: transfer at 22:10:45 (5 full mins since 22:05:00) with avg_monthly_out=0, amount=5000 -> pct = 5000*100/max(1,0) = 500000
    const res = await postDecide(
      makeTransfer("S-RULES", 5, "2026-12-10T22:10:45+06:00", {
        customer: makeCustomer({ avg_monthly_out: 0 }),
        amount: 5000,
        counterparty: {
          account_id: "X-TARGET",
          bank: "BRAC",
          name: "Target",
          first_seen: null,
        },
        memo: "Invest Bonus",
      })
    );

    assert.equal(res.status, 200);
    assert.equal(res.body.decision, "HOLD");
    assert.deepEqual(res.body.reason_codes, ["MULE_ACTIVITY"]);
    assert.deepEqual(res.body.matched_rules, ["R-A", "R-B"]);
    assert.deepEqual(res.body.facts, {
      "txn.geo_is_home": true,
      "txn.amount_pct_of_monthly_avg": 500000,
      "counterparty.first_seen_days": null,
      "counterparty.mins_since_beneficiary_add": 5,
      "f.last_memo": null,
      "f.out_new_sum_90m": 2000,
      "f.senders_15m": 1,
      "counterparty.is_new": true,
    });
  });

  it("handles 422 COMPILATION_FAILED on SESSION_START and RULES_UPDATE and isolates sessions", async () => {
    // Uncompiled text-only rule on SESSION_START -> 422, session still created with empty rules
    const uncompiledStart = makeSessionStart("S-422", [
      {
        id: "R-TEXT",
        priority: 10,
        enabled: true,
        text: "If something happens, decline it.",
      },
    ], {
      defaultOutcome: { decision: "HOLD", reason: "ACCOUNT_TAKEOVER" },
    });

    const start422 = await postDecide(uncompiledStart);
    assert.deepEqual(start422, {
      status: 422,
      body: { error: "COMPILATION_FAILED" },
    });

    // Duplicate SESSION_START gets cached 422
    const dup422 = await postDecide(uncompiledStart);
    assert.deepEqual(dup422, {
      status: 422,
      body: { error: "COMPILATION_FAILED" },
    });

    // Money event reaches rule engine with empty rules -> gets default (HOLD)
    const afterFailedStart = await postDecide(
      makeTransfer("S-422", 2, "2026-12-10T22:01:00+06:00")
    );
    assert.equal(afterFailedStart.status, 200);
    assert.equal(afterFailedStart.body.decision, "HOLD");
    assert.deepEqual(afterFailedStart.body.reason_codes, ["ACCOUNT_TAKEOVER"]);

    // Valid RULES_UPDATE succeeds, then failed RULES_UPDATE keeps valid ruleset
    await postDecide({
      session_id: "S-422",
      seq: 3,
      type: "RULES_UPDATE",
      ts: "2026-12-10T22:02:00+06:00",
      received_at: "2026-12-10T22:02:00+06:00",
      rules: {
        version: "R-2",
        default: { decision: "APPROVE", reason: "NONE" },
        rules: [],
      },
    });

    const update422 = await postDecide({
      session_id: "S-422",
      seq: 4,
      type: "RULES_UPDATE",
      ts: "2026-12-10T22:03:00+06:00",
      received_at: "2026-12-10T22:03:00+06:00",
      rules: {
        version: "R-3",
        default: { decision: "DECLINE", reason: "NONE" },
        rules: [{ id: "R-X", priority: 1, enabled: true, text: "uncompiled" }],
      },
    });
    assert.deepEqual(update422, {
      status: 422,
      body: { error: "COMPILATION_FAILED" },
    });

    // seq 5 uses R-2 (APPROVE)
    const afterFailedUpdate = await postDecide(
      makeTransfer("S-422", 5, "2026-12-10T22:04:00+06:00")
    );
    assert.equal(afterFailedUpdate.body.decision, "APPROVE");

    // Separate session S-ISO with same account A-1 is isolated
    await postDecide(makeSessionStart("S-ISO", []));
    const isoRes = await postDecide(
      makeTransfer("S-ISO", 2, "2026-12-10T22:01:00+06:00", { amount: 500 })
    );
    assert.equal(isoRes.body.balance_after, 99500);
  });
});
