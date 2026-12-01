import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  benchmarkDocsPath,
  updateBenchmarkTable,
} from "./update-proxy-benchmark-docs.mjs";

const markdown = `---\ntitle: Performance & Latency\n---
<!-- Keep run dates in artifacts. -->
Introduction.
<!-- proxy-benchmark-results:start -->
old table
<!-- proxy-benchmark-results:end -->
Timing boundaries and setup.
<!-- mcp-gateway-benchmark-results:start -->
old mcp table
<!-- mcp-gateway-benchmark-results:end -->
MCP setup.
`;

function fixture() {
  const summary = {
    schemaVersion: 1,
    complete: true,
    gitCommit: "a".repeat(40),
    platformTree: "b".repeat(40),
    logicalCpus: 4,
    memoryGiB: 16,
    repeats: 2,
    requestsPerBlock: 300,
    streamingRequestsPerBlock: 60,
    rows: ["chat", "tools", "stream", "mcp"].map((scenario) => ({
      scenario,
      concurrency: 50,
      attempted: 600,
      succeeded: 600,
      requestsPerSecond: 100,
      successPercent: 100,
      p50Ms: 10,
      p95Ms: 20,
      p99Ms: 30,
      gatewayMs: scenario === "stream" ? null : { p50: 8, p95: 15, p99: 25 },
      overheadMs: scenario === "stream" ? null : { p50: 5, p95: 10, p99: 20 },
      firstContentP50Ms: scenario === "stream" ? 7 : null,
    })),
  };
  return { summary };
}

test("only the marked table changes; rendering is idempotent and has no dates or release deltas", () => {
  const f = fixture();
  f.summary.rows.find((row) => row.scenario === "tools").overheadMs = {
    p50: 6,
    p95: 7,
    p99: 8,
  };
  f.summary.rows.find((row) => row.scenario === "mcp").overheadMs = {
    p50: 1,
    p95: 2,
    p99: 3,
  };
  f.summary.rows.reverse();
  const result = updateBenchmarkTable(markdown, f.summary);
  assert.ok(result.startsWith(markdown.split("old table")[0]));
  assert.ok(result.includes("-->\nTiming boundaries and setup.\n<!--"));
  assert.ok(result.endsWith(markdown.split("old mcp table")[1]));
  assert.match(
    result,
    /Gateway \| Requests per Second[\s\S]*\| Archestra \| 100.0 \| 1.00 ms \| 2.00 ms \| 3.00 ms \|/,
  );
  assert.match(result, /Concurrent HTTP requests \| Median added latency/);
  assert.match(
    result,
    /\| 4 vCPU \/ ~16 GiB RAM \| 50 \| 5.00 ms \| 10.00 ms \| 20.00 ms \|/,
  );
  assert.doesNotMatch(result, /Chat|Streaming|Client|Requests\/sec/);
  assert.equal(updateBenchmarkTable(result, f.summary), result);
  assert.doesNotMatch(
    result,
    /\d{4}-\d{2}-\d{2}|first run|baseline missing|\(\+.*%\)/,
  );
});

test("runner resources refresh from each measured host", () => {
  const f = fixture();
  const previous = updateBenchmarkTable(markdown, f.summary);
  f.summary.logicalCpus = 8;
  f.summary.memoryGiB = 31.6;
  const updated = updateBenchmarkTable(previous, f.summary);
  assert.match(
    updated,
    /\| 8 vCPU \/ ~32 GiB RAM \| 50 \| 5.00 ms \| 10.00 ms \| 20.00 ms \|/,
  );
  assert.doesNotMatch(updated, /4 vCPU|16 GiB/);
});

test("a limited run states the backend's own resources instead of the runner's", () => {
  const f = fixture();
  f.summary.logicalCpus = 16;
  f.summary.memoryGiB = 62.8;
  f.summary.backendCpus = 4;
  f.summary.backendMemoryGiB = 8;
  const updated = updateBenchmarkTable(markdown, f.summary, {
    version: "1.5.0-rc.43",
  });
  assert.match(
    updated,
    /\nArchestra 1\.5\.0-rc\.43 on 4 logical CPUs, 8 GiB RAM; one worker/,
  );
  assert.doesNotMatch(
    updated.slice(updated.indexOf("mcp-gateway-benchmark-results:start")),
    /16 vCPU|63 GiB/,
  );
  f.summary.backendMemoryGiB = 0;
  assert.throws(() => updateBenchmarkTable(markdown, f.summary), /Only complete/);
});

test("diagnostic CPU profiles cannot replace the docs table", () => {
  const f = fixture();
  f.summary.diagnostic = "cpu-profile";
  assert.throws(
    () => updateBenchmarkTable(markdown, f.summary),
    /Only complete/,
  );
});

test("manual worker scaling cannot replace the single-process table", () => {
  const f = fixture();
  f.summary.webWorkers = 4;
  assert.throws(
    () => updateBenchmarkTable(markdown, f.summary),
    /Only complete/,
  );
});

test("partial, unsuccessful, missing, duplicate or injected results cannot replace the docs table", () => {
  for (const change of [
    (s) => {
      s.logicalCpus = 0;
    },
    (s) => {
      s.logicalCpus = 1.5;
    },
    (s) => {
      s.memoryGiB = 0;
    },
    (s) => {
      s.memoryGiB = Number.NaN;
    },
    (s) => {
      s.complete = false;
    },
    (s) => {
      s.rows[0].successPercent = 99;
    },
    (s) => {
      s.rows[0].p50Ms = "| injected |";
    },
    (s) => {
      s.rows[0].gatewayMs = null;
    },
    (s) => {
      s.rows[0].overheadMs.p95 = null;
    },
    (s) => {
      s.rows[0].succeeded = 1;
    },
    (s) => {
      s.rows[2].firstContentP50Ms = null;
    },
    (s) => {
      s.rows[2].scenario = "chat";
    },
    (s) => {
      s.rows.pop();
    },
    (s) => {
      s.rows[3].overheadMs = null;
    },
  ]) {
    const f = fixture();
    change(f.summary);
    assert.throws(() => updateBenchmarkTable(markdown, f.summary));
  }
  for (const content of [
    "no markers",
    markdown + markdown,
    markdown.replace("start", "missing"),
    markdown.replace("mcp-gateway-benchmark-results:end", "missing"),
  ])
    assert.throws(() => updateBenchmarkTable(content, fixture().summary));
});

test("an update rewrites MCP throughput without replacing the pinned two-proxy comparison", async () => {
  const page = await readFile(
    new URL("../../" + benchmarkDocsPath, import.meta.url),
    "utf8",
  );
  const f = fixture();
  f.summary.rows.find((r) => r.scenario === "mcp").requestsPerSecond = 123.456;
  const result = updateBenchmarkTable(page, f.summary);
  const start = "<!-- mcp-gateway-benchmark-results:start -->";
  assert.equal(result.split(start)[0], page.split(start)[0]);
  assert.match(result, /Archestra \| 123.5 \|/);
  assert.equal(updateBenchmarkTable(result, f.summary), result);
  assert.ok(!result.includes("<!-- proxy-benchmark-results:start -->"));
});
