import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import app from "../src/index.js";
import { resetSessionsForTest } from "../src/session-manager.js";

interface Delivery {
  event: Record<string, unknown>;
  wave: string;
  block?: number;
  status: number;
  body: Record<string, unknown>;
}

interface TestCaseFile {
  night: string;
  deliveries: Delivery[];
}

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

function assertDeliveryMatches(
  res: { status: number; body: Record<string, unknown> },
  expected: Delivery,
  context: string
) {
  assert.equal(res.status, expected.status, `${context}: status mismatch`);

  if (expected.status !== 200) {
    assert.deepEqual(res.body, expected.body, `${context}: error body mismatch`);
    return;
  }

  assert.equal(
    res.body.decision,
    expected.body.decision,
    `${context}: decision mismatch`
  );
  assert.deepEqual(
    res.body.reason_codes,
    expected.body.reason_codes,
    `${context}: reason_codes mismatch`
  );
  assert.deepEqual(
    res.body.matched_rules,
    expected.body.matched_rules,
    `${context}: matched_rules mismatch`
  );
  assert.deepEqual(
    res.body.actions,
    expected.body.actions,
    `${context}: actions mismatch`
  );

  if ("balance_after" in expected.body) {
    assert.equal(
      res.body.balance_after,
      expected.body.balance_after,
      `${context}: balance_after mismatch`
    );
  }
  if ("facts" in expected.body) {
    assert.deepEqual(
      res.body.facts,
      expected.body.facts,
      `${context}: facts mismatch`
    );
  }
  if ("explanation" in expected.body) {
    assert.equal(
      typeof res.body.explanation,
      "string",
      `${context}: explanation must be a string`
    );
    assert.ok(
      (res.body.explanation as string).length > 0,
      `${context}: explanation must be non-empty`
    );
  }
}

const testCasesDir = path.resolve("problem_set/test_cases");
const testCaseFiles = fs
  .readdirSync(testCasesDir)
  .filter((file) => file.endsWith(".json"))
  .sort();

afterEach(() => {
  resetSessionsForTest();
});

describe("Night Watch problem_set/test_cases", () => {
  for (const file of testCaseFiles) {
    it(`passes ${file}`, async () => {
      const fullPath = path.join(testCasesDir, file);
      const testCase = JSON.parse(
        fs.readFileSync(fullPath, "utf8")
      ) as TestCaseFile;

      const deliveries = testCase.deliveries;
      let i = 0;

      while (i < deliveries.length) {
        const current = deliveries[i];

        if (current.wave === "ooo") {
          const blockId = current.block ?? 0;
          const group: Array<{ index: number; delivery: Delivery }> = [];
          while (
            i < deliveries.length &&
            deliveries[i].wave === "ooo" &&
            (deliveries[i].block ?? 0) === blockId
          ) {
            group.push({ index: i, delivery: deliveries[i] });
            i++;
          }

          const pending: Array<
            Promise<{ status: number; body: Record<string, unknown> }>
          > = [];
          for (let j = 0; j < group.length; j++) {
            if (j > 0) {
              await new Promise((r) => setTimeout(r, 30));
            }
            pending.push(postDecide(group[j].delivery.event));
          }

          const results = await Promise.all(pending);
          for (let j = 0; j < group.length; j++) {
            const { index, delivery } = group[j];
            assertDeliveryMatches(
              results[j],
              delivery,
              `${file} delivery[${index}] (seq=${delivery.event.seq})`
            );
          }
        } else {
          const res = await postDecide(current.event);
          assertDeliveryMatches(
            res,
            current,
            `${file} delivery[${i}] (seq=${current.event.seq})`
          );
          i++;
        }
      }
    });
  }
});
