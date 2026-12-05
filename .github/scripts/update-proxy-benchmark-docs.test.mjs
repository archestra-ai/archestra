import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { comparisonProfile } from "../../platform/benchmarks/cross-proxy/profile.mjs";
import {
  benchmarkDocsPath,
  comparisonProvenance,
  updateBenchmarkTable,
  updateComparisonTable,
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

const evidence = new URL(
  "../../platform/benchmarks/cross-proxy/evidence/2026-11-29/sensitivity/summary.json",
  import.meta.url,
);
const measured = {
  runUrl: "https://github.com/archestra-ai/archestra/actions/runs/46262094368",
  date: "2026-11-29",
  litellmVersion: "1.106.4",
  cpu: "AMD EPYC 9B45",
  ref: "main",
  commit: "79b56ebd4c5c3331d590825d8132f8effd5ae36b",
};
async function comparison() {
  return {
    page: await readFile(
      new URL("../../" + benchmarkDocsPath, import.meta.url),
      "utf8",
    ),
    metrics: JSON.parse(await readFile(evidence, "utf8")),
    profile: comparisonProfile("sensitivity"),
  };
}

test("the comparison block shows the 2026-11-29 streaming results and leaves the rest of the page alone", async () => {
  const { page, metrics, profile } = await comparison();
  const result = updateComparisonTable(page, metrics, profile, measured);
  const start = "<!-- llm-proxy-comparison-results:start -->";
  const end = "<!-- llm-proxy-comparison-results:end -->";
  assert.equal(result.split(start)[0], page.split(start)[0]);
  assert.equal(result.split(end)[1], page.split(end)[1]);
  const block = result.split(start)[1].split(end)[0];
  assert.match(
    block,
    /^\nArchestra added a median of 1\.94 ms to a streamed response’s first token versus LiteLLM’s 354\.23 ms on the same machine\.\n/,
  );
  assert.ok(
    block.includes(
      "| Archestra | 1.94 ms | 30.84 ms | 5.50 ms | 65.48 ms | 85.92 ms |\n| LiteLLM | 354.23 ms | 1217.67 ms | 428.89 ms | 1225.52 ms | 1273.14 ms |",
    ),
  );
  assert.ok(
    block.includes(
      "- Per proxy: 2,000 streaming requests over two repeats after warmup, zero errors.",
    ),
  );
  assert.ok(!block.includes("Requests per Second"));
  assert.ok(
    block.includes(
      "Measured 2026-11-29 on Archestra `main` at [`79b56eb`](https://github.com/archestra-ai/archestra/commit/79b56ebd4c5c3331d590825d8132f8effd5ae36b) against LiteLLM 1.106.4.",
    ),
  );
  assert.equal(updateComparisonTable(result, metrics, profile, measured), result);
});

test("an errored, partial, primary-mode or wrongly sized comparison cannot replace the block", async () => {
  const { page, metrics, profile } = await comparison();
  for (const change of [
    (m) => (m[0].errors = 1),
    (m) => (m[3].errors = 2),
    (m) => (m[3].repeats[1].errors = 1),
    (m) => (m[1].samples -= 1),
    (m) => m[1].repeats.pop(),
    (m) => m.splice(2, 1),
    (m) => (m[3].clientAddedMs.p99 = null),
    (m) => (m[1].firstContentAddedMs.p50 = undefined),
    (m, p) => (p.mode = "primary"),
    (m, p) => (p.repeats = 4),
  ]) {
    const m = structuredClone(metrics);
    const p = structuredClone(profile);
    change(m, p);
    assert.throws(
      () => updateComparisonTable(page, m, p, measured),
      /Only a complete/,
    );
  }
});

test("provenance that could inject markup or point elsewhere is refused", async () => {
  const { page, metrics, profile } = await comparison();
  for (const change of [
    { runUrl: "https://example.com/actions/runs/1" },
    { runUrl: measured.runUrl + ") [x](https://example.com" },
    { cpu: "AMD](https://example.com)" },
    { cpu: "" },
    { litellmVersion: "latest" },
    { ref: "main` <!-- llm-proxy-comparison-results:end -->" },
    { commit: "79b56eb" },
    { date: "today" },
  ])
    assert.throws(
      () =>
        updateComparisonTable(page, metrics, profile, { ...measured, ...change }),
      /Invalid comparison provenance/,
    );
  assert.throws(
    () => updateComparisonTable("no markers", metrics, profile, measured),
    /exactly one comparison block/,
  );
});

test("a results directory names its own LiteLLM release and CPU", () => {
  assert.deepEqual(
    comparisonProvenance({
      versions:
        "LiteLLM v1.106.4 source ea7ca16dbc3904d9e59a9505f379a2ca3091821f\nghcr.io/berriai/litellm-database@sha256:496c\nv24.22.1\n",
      lscpu:
        "Architecture:            x86_64\nModel name:              AMD EPYC 9B45 96-Core Processor\nThread(s) per core:      2\n",
    }),
    { litellmVersion: "1.106.4", cpu: "AMD EPYC 9B45" },
  );
  assert.deepEqual(comparisonProvenance({ versions: "", lscpu: "" }), {
    litellmVersion: undefined,
    cpu: undefined,
  });
});
