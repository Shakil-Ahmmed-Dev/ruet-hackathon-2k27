import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

interface Delivery {
  event: Record<string, unknown> | string;
  wave?: string;
  block?: number;
  status: number;
  body: Record<string, unknown>;
}

interface TestCaseFile {
  night?: string;
  description?: string;
  deliveries: Delivery[];
}

interface CliOptions {
  baseUrl: string;
  local: boolean;
  filter: string | null;
  limit: number | null;
  verbose: boolean;
  showCurl: boolean;
  strict: boolean;
  outFile: string | null;
  noSave: boolean;
  help: boolean;
}

function defaultLogPath(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return path.resolve("logs", `curl-test-${stamp}.log`);
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    baseUrl: process.env.BASE_URL ?? "http://localhost:3000",
    local: false,
    filter: null,
    limit: null,
    verbose: false,
    showCurl: false,
    strict: false,
    outFile: null,
    noSave: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--local") {
      opts.local = true;
    } else if (arg === "--verbose" || arg === "-v") {
      opts.verbose = true;
    } else if (arg === "--curl") {
      opts.showCurl = true;
    } else if (arg === "--strict") {
      opts.strict = true;
    } else if (arg === "--no-save") {
      opts.noSave = true;
    } else if ((arg === "--out" || arg === "-o") && argv[i + 1]) {
      opts.outFile = path.resolve(argv[++i]);
    } else if (arg.startsWith("--out=")) {
      opts.outFile = path.resolve(arg.slice("--out=".length));
    } else if (arg === "--url" && argv[i + 1]) {
      opts.baseUrl = argv[++i];
    } else if (arg.startsWith("--url=")) {
      opts.baseUrl = arg.slice("--url=".length);
    } else if (arg === "--filter" && argv[i + 1]) {
      opts.filter = argv[++i];
    } else if (arg.startsWith("--filter=")) {
      opts.filter = arg.slice("--filter=".length);
    } else if (arg === "--limit" && argv[i + 1]) {
      opts.limit = Number(argv[++i]);
    } else if (arg.startsWith("--limit=")) {
      opts.limit = Number(arg.slice("--limit=".length));
    }
  }

  opts.baseUrl = opts.baseUrl.replace(/\/+$/, "");
  return opts;
}

function printHelp() {
  console.log(`Usage: npx tsx scripts/curl-test.ts [options]

Sends HTTP requests from problem_set/test_cases/*.json to the web app's API
endpoints (/health and /decide) and prints each response.

Options:
  --url <baseUrl>     Target API base URL (default: $BASE_URL or http://localhost:3000)
  --local             Start an in-process HTTP server from src/index.ts on a random port
  --filter <pattern>  Only run test case files matching <pattern> (case-insensitive)
  --limit <n>         Run at most <n> test case files
  --curl              Print the equivalent curl command before each request
  -v, --verbose       Print full request payload and full response JSON
  --strict            Exit with code 1 if any delivery fails expected status/body check
  -o, --out <file>    Write log output to <file> (default: logs/curl-test-<timestamp>.log)
  --no-save           Disable writing log output to a file
  -h, --help          Show this help message
`);
}

async function startLocalServer(): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const { default: app } = await import("../src/index.js");

  const server = http.createServer(async (req, res) => {
    try {
      const origin = `http://${req.headers.host ?? "127.0.0.1"}`;
      const url = new URL(req.url ?? "/", origin);
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const bodyBuffer = Buffer.concat(chunks);
      const headers = new Headers();
      for (const [key, val] of Object.entries(req.headers)) {
        if (val === undefined) continue;
        if (Array.isArray(val)) {
          for (const v of val) headers.append(key, v);
        } else {
          headers.set(key, val);
        }
      }

      const method = req.method ?? "GET";
      const hasBody = method !== "GET" && method !== "HEAD" && bodyBuffer.length > 0;
      const webReq = new Request(url.toString(), {
        method,
        headers,
        body: hasBody ? bodyBuffer : undefined,
      });

      const webRes = await app.fetch(webReq);
      res.statusCode = webRes.status;
      webRes.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });
      const resBuf = Buffer.from(await webRes.arrayBuffer());
      res.end(resBuf);
    } catch (err) {
      res.statusCode = 500;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: String(err) }));
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind local HTTP server");
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function formatCurlCommand(url: string, rawBody: string): string {
  const escaped = rawBody.replace(/'/g, `'\\''`);
  return `curl -sS -X POST "${url}" -H "Content-Type: application/json" -d '${escaped}'`;
}

function summarizeEvent(payload: Record<string, unknown> | string): string {
  if (typeof payload === "string") {
    return `raw_string(${payload.slice(0, 60)}${payload.length > 60 ? "..." : ""})`;
  }
  const parts: string[] = [];
  if (payload.session_id !== undefined) parts.push(`session=${String(payload.session_id)}`);
  if (payload.seq !== undefined) parts.push(`seq=${String(payload.seq)}`);
  if (payload.type !== undefined) parts.push(`type=${String(payload.type)}`);
  if (payload.amount !== undefined) parts.push(`amount=${String(payload.amount)}`);
  if (payload.account_id !== undefined) parts.push(`account=${String(payload.account_id)}`);
  return parts.join(" ");
}

function checkDelivery(
  actual: { status: number; body: Record<string, unknown> },
  expected: Delivery
): string | null {
  try {
    assert.equal(actual.status, expected.status, `status ${actual.status} !== ${expected.status}`);
    if (expected.status !== 200) {
      assert.deepEqual(actual.body, expected.body, "error body mismatch");
      return null;
    }
    assert.equal(actual.body.decision, expected.body.decision, "decision mismatch");
    assert.deepEqual(actual.body.reason_codes, expected.body.reason_codes, "reason_codes mismatch");
    assert.deepEqual(actual.body.matched_rules, expected.body.matched_rules, "matched_rules mismatch");
    assert.deepEqual(actual.body.actions, expected.body.actions, "actions mismatch");
    if ("balance_after" in expected.body) {
      assert.equal(actual.body.balance_after, expected.body.balance_after, "balance_after mismatch");
    }
    if ("facts" in expected.body) {
      assert.deepEqual(actual.body.facts, expected.body.facts, "facts mismatch");
    }
    if ("explanation" in expected.body) {
      assert.equal(typeof actual.body.explanation, "string", "explanation must be string");
      assert.ok((actual.body.explanation as string).length > 0, "explanation must be non-empty");
    }
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

async function sendDecide(
  baseUrl: string,
  payload: Record<string, unknown> | string
): Promise<{
  status: number;
  body: Record<string, unknown>;
  rawText: string;
  durationMs: number;
}> {
  const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
  const start = performance.now();
  const res = await fetch(`${baseUrl}/decide`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: raw,
  });
  const rawText = await res.text();
  const durationMs = Math.round(performance.now() - start);
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(rawText) as Record<string, unknown>;
  } catch {
    body = { rawText };
  }
  return { status: res.status, body, rawText, durationMs };
}

function printDeliveryResult(
  index: number,
  delivery: Delivery,
  res: { status: number; body: Record<string, unknown>; rawText: string; durationMs: number },
  endpoint: string,
  opts: CliOptions,
  log: (line: string) => void
): boolean {
  const rawReq =
    typeof delivery.event === "string" ? delivery.event : JSON.stringify(delivery.event);
  const wave = delivery.wave ?? "seq";
  const summary = summarizeEvent(delivery.event);
  const mismatch = checkDelivery(res, delivery);
  const badge = mismatch ? "FAIL" : "PASS";

  log(`\n  [${index}] (${wave}) POST ${endpoint} | ${summary}`);
  if (opts.showCurl) {
    log(`  $ ${formatCurlCommand(endpoint, rawReq)}`);
  }
  if (opts.verbose) {
    log(`  > Request : ${rawReq}`);
  }
  log(`  < Status  : ${res.status} (expected ${delivery.status}) [${badge}] (${res.durationMs}ms)`);

  if (opts.verbose) {
    log(`  < Response:\n${JSON.stringify(res.body, null, 2).replace(/^/gm, "    ")}`);
  } else {
    log(`  < Response: ${JSON.stringify(res.body)}`);
  }

  if (mismatch) {
    log(`  ! Diff    : ${mismatch}`);
  }
  return mismatch === null;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const logPath = opts.noSave ? null : (opts.outFile ?? defaultLogPath());
  let logStream: fs.WriteStream | null = null;
  if (logPath) {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    logStream = fs.createWriteStream(logPath, { encoding: "utf8" });
  }
  const log = (line: string) => {
    console.log(line);
    if (logStream) {
      logStream.write(line + "\n");
    }
  };

  let localServer: { baseUrl: string; close: () => Promise<void> } | null = null;
  if (opts.local) {
    localServer = await startLocalServer();
    opts.baseUrl = localServer.baseUrl;
    log(`Started local HTTP server at ${opts.baseUrl}`);
  }

  try {
    // 1. Health check
    const healthUrl = `${opts.baseUrl}/health`;
    log(`GET ${healthUrl}`);
    const healthRes = await fetch(healthUrl);
    const healthText = await healthRes.text();
    log(`  < Status: ${healthRes.status} | Response: ${healthText}`);

    // 2. Load test cases
    const testCasesDir = path.resolve("problem_set/test_cases");
    let files = fs
      .readdirSync(testCasesDir)
      .filter((f) => f.endsWith(".json"))
      .sort();

    if (opts.filter) {
      const needle = opts.filter.toLowerCase();
      files = files.filter((f) => f.toLowerCase().includes(needle));
    }
    if (opts.limit !== null && !Number.isNaN(opts.limit) && opts.limit > 0) {
      files = files.slice(0, opts.limit);
    }

    if (files.length === 0) {
      log("No matching test case files found in problem_set/test_cases.");
      return;
    }

    const endpoint = `${opts.baseUrl}/decide`;
    let totalRequests = 0;
    let passedRequests = 0;
    let failedRequests = 0;

    for (const file of files) {
      const fullPath = path.join(testCasesDir, file);
      const testCase = JSON.parse(fs.readFileSync(fullPath, "utf8")) as TestCaseFile;
      log(`\n=== ${file} (${testCase.deliveries.length} requests) ===`);
      if (testCase.description) {
        log(`  ${testCase.description}`);
      }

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

          const pending: Array<ReturnType<typeof sendDecide>> = [];
          for (let j = 0; j < group.length; j++) {
            if (j > 0) {
              await new Promise((r) => setTimeout(r, 30));
            }
            pending.push(sendDecide(opts.baseUrl, group[j].delivery.event));
          }

          const results = await Promise.all(pending);
          for (let j = 0; j < group.length; j++) {
            totalRequests++;
            const ok = printDeliveryResult(
              group[j].index,
              group[j].delivery,
              results[j],
              endpoint,
              opts,
              log
            );
            if (ok) passedRequests++;
            else failedRequests++;
          }
        } else {
          const res = await sendDecide(opts.baseUrl, current.event);
          totalRequests++;
          const ok = printDeliveryResult(i, current, res, endpoint, opts, log);
          if (ok) passedRequests++;
          else failedRequests++;
          i++;
        }
      }
    }

    log(
      `\n=== Summary: ${passedRequests}/${totalRequests} passed, ${failedRequests} failed (${files.length} files) ===`
    );
    if (logPath) {
      log(`Saved log to ${logPath}`);
    }

    if (opts.strict && failedRequests > 0) {
      process.exitCode = 1;
    }
  } finally {
    if (localServer) {
      await localServer.close();
    }
    if (logStream) {
      await new Promise<void>((resolve) => logStream.end(() => resolve()));
    }
  }
}

main().catch((err) => {
  console.error("Error:", err);
  process.exit(1);
});
