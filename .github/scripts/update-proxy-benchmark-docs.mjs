import { renderSummary } from "../../platform/benchmarks/report.mjs";

export const benchmarkDocsPath =
  "docs/pages/admin/performance-benchmarks.md";
const blocks = {
  chat: {
    start: "<!-- proxy-benchmark-results:start -->",
    end: "<!-- proxy-benchmark-results:end -->",
    requests: "Concurrent HTTP requests",
  },
  mcp: {
    start: "<!-- mcp-gateway-benchmark-results:start -->",
    end: "<!-- mcp-gateway-benchmark-results:end -->",
    requests: "Concurrent tool calls",
  },
};
const workloads = ["chat", "tools", "stream", "mcp"];

/** The docs page with its marked result tables rewritten from `summary`. */
export function updateBenchmarkTable(markdown, summary, { version } = {}) {
  renderSummary(summary);
  if (
    !summary.complete ||
    summary.diagnostic ||
    (summary.webWorkers ?? 1) !== 1 ||
    !Number.isInteger(summary.logicalCpus) ||
    summary.logicalCpus <= 0 ||
    !Number.isFinite(summary.memoryGiB) ||
    summary.memoryGiB <= 0 ||
    (summary.backendCpus != null &&
      (!Number.isInteger(summary.backendCpus) ||
        summary.backendCpus <= 0 ||
        !Number.isFinite(summary.backendMemoryGiB) ||
        summary.backendMemoryGiB <= 0)) ||
    summary.rows.length !== workloads.length ||
    workloads.some(
      (scenario) => !summary.rows.some((row) => row.scenario === scenario),
    ) ||
    summary.rows.some(
      (row) =>
        row.successPercent !== 100 ||
        !Number.isInteger(row.concurrency) ||
        row.concurrency <= 0 ||
        !Number.isInteger(row.attempted) ||
        row.attempted <= 0 ||
        row.succeeded !== row.attempted ||
        row.requestsPerSecond == null ||
        [row.p50Ms, row.p95Ms, row.p99Ms].some((value) => value == null) ||
        (row.scenario === "stream"
          ? row.firstContentP50Ms == null
          : !row.gatewayMs ||
            ["p50", "p95", "p99"].some((key) => row.overheadMs?.[key] == null)),
    )
  )
    throw new Error(
      "Only complete, successful benchmark tables can update docs",
    );
  if (typeof markdown !== "string" || Buffer.byteLength(markdown) > 256000)
    throw new Error("Benchmark docs must contain exactly one results block");
  // Limited runs state the web process's own resources, as the LLM
  // comparison does; older runs only know the whole runner.
  const resources =
    summary.backendCpus == null
      ? `${summary.logicalCpus} vCPU / ~${Math.round(summary.memoryGiB)} GiB RAM`
      : `${summary.backendCpus} logical CPUs, ${Math.round(summary.backendMemoryGiB)} GiB RAM`;
  let updated = markdown;
  for (const [scenario, { start, end, requests }] of Object.entries(blocks)) {
    // A page may still carry the former internal LLM table. The pinned
    // public comparison has no such marker and must never be replaced.
    if (scenario === "chat" && !updated.includes(start) && !updated.includes(end))
      continue;
    if (
      updated.split(start).length !== 2 ||
      updated.split(end).length !== 2 ||
      updated.indexOf(start) > updated.indexOf(end)
    )
      throw new Error("Benchmark docs must contain exactly one results block");
    const row = summary.rows.find(
      (candidate) => candidate.scenario === scenario,
    );
    const table = scenario === "mcp" ? [
      "| Gateway | Requests per Second | Median Added Latency | P95 Added Latency | P99 Added Latency |",
      "| --- | ---: | ---: | ---: | ---: |",
      `| Archestra | ${row.requestsPerSecond.toFixed(1)} | ${["p50", "p95", "p99"].map((key) => `${row.overheadMs[key].toFixed(2)} ms`).join(" | ")} |`,
      "",
      `${version ? `Archestra ${version} on ` : ""}${resources}; one worker, ${row.concurrency} concurrent calls, ${row.attempted} measured calls and zero errors.`,
    ].join("\n") : [
      `| Runner resources | ${requests} | Median added latency | P95 added latency | P99 added latency |`,
      "| --- | ---: | ---: | ---: | ---: |",
      `| ${summary.logicalCpus} vCPU / ~${Math.round(summary.memoryGiB)} GiB RAM | ${row.concurrency} | ${["p50", "p95", "p99"].map((key) => `${row.overheadMs[key].toFixed(2)} ms`).join(" | ")} |`,
    ].join("\n");
    updated =
      updated.slice(0, updated.indexOf(start) + start.length) +
      `\n${table}\n` +
      updated.slice(updated.indexOf(end));
  }
  return updated;
}
