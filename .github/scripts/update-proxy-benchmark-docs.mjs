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

const comparison = {
  start: "<!-- llm-proxy-comparison-results:start -->",
  end: "<!-- llm-proxy-comparison-results:end -->",
};
const counted = { 1: "one", 2: "two", 3: "three", 4: "four" };
const runUrl = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+$/;

/** One repeat's rate, or the range the repeats span. */
function range(values, digits) {
  const [low, high] = [Math.min(...values), Math.max(...values)].map((value) =>
    value.toFixed(digits),
  );
  return low === high ? low : `${low}–${high}`;
}

/**
 * The docs page with the marked LLM proxy comparison rewritten from one
 * clean-database run of benchmarks/cross-proxy: `metrics` is its summary.json,
 * `profile` its profile.json. Text between the markers is replaced whole.
 */
export function updateComparisonTable(markdown, metrics, profile, meta) {
  const row = (target) =>
    Array.isArray(metrics)
      ? metrics.find((entry) => entry?.target === target && !entry.streaming)
      : undefined;
  const rows = { Archestra: row("archestra"), LiteLLM: row("litellm-default") };
  const repeats = profile?.repeats;
  if (
    profile?.mode !== "sensitivity" ||
    !Number.isInteger(repeats) ||
    repeats <= 0 ||
    !Number.isInteger(profile.requests) ||
    profile.requests <= 0 ||
    metrics.length !== 4 ||
    Object.values(rows).some(
      (entry) =>
        !entry ||
        entry.errors !== 0 ||
        entry.samples !== profile.requests * repeats ||
        entry.repeats?.length !== repeats ||
        entry.repeats.some(
          (repeat) =>
            repeat.errors !== 0 ||
            !Number.isFinite(repeat.requestsPerSecond) ||
            repeat.requestsPerSecond <= 0,
        ) ||
        ["p50", "p95", "p99"].some(
          (key) => !Number.isFinite(entry.clientAddedMs?.[key]),
        ),
    ) ||
    metrics.some((entry) => entry?.errors !== 0)
  )
    throw new Error("Only a complete, error-free comparison can update docs");
  if (
    !runUrl.test(meta?.runUrl ?? "") ||
    !/^\d{4}-\d{2}-\d{2}$/.test(meta.date ?? "") ||
    !/^\d+\.\d+\.\d+$/.test(meta.litellmVersion ?? "") ||
    !/^[\w .()@/-]{1,80}$/.test(meta.cpu ?? "") ||
    !/^[\w./-]{1,60}$/.test(meta.ref ?? "") ||
    !/^[a-f0-9]{40}$/.test(meta.commit ?? "")
  )
    throw new Error("Invalid comparison provenance");
  if (
    typeof markdown !== "string" ||
    Buffer.byteLength(markdown) > 256000 ||
    markdown.split(comparison.start).length !== 2 ||
    markdown.split(comparison.end).length !== 2 ||
    markdown.indexOf(comparison.start) > markdown.indexOf(comparison.end)
  )
    throw new Error("Benchmark docs must contain exactly one comparison block");
  const rates = Object.fromEntries(
    Object.entries(rows).map(([name, entry]) => [
      name,
      entry.repeats.map((repeat) => repeat.requestsPerSecond),
    ]),
  );
  const repository = meta.runUrl.split("/actions/")[0];
  const block = [
    `Archestra handled ${range(rates.Archestra, 0)} requests per second versus LiteLLM’s ${range(rates.LiteLLM, 0)} on the same machine.`,
    "",
    "| Proxy | Requests per Second | Median Added Latency | P95 Added Latency | P99 Added Latency |",
    "| --- | ---: | ---: | ---: | ---: |",
    ...Object.entries(rows).map(
      ([name, entry]) =>
        `| ${name} | ${range(rates[name], 1)} | ${["p50", "p95", "p99"].map((key) => `${entry.clientAddedMs[key].toFixed(2)} ms`).join(" | ")} |`,
    ),
    "",
    `- Each proxy: four logical CPUs of an ${meta.cpu}, 8 GiB RAM, one worker; 50 concurrent requests with authentication and usage accounting.`,
    `- Per proxy: ${(profile.requests * repeats).toLocaleString("en-US")} non-streaming requests over ${counted[repeats] ?? repeats} repeat${repeats === 1 ? "" : "s"} after warmup, zero errors. RPS shows the repeat range, not maximum capacity.`,
    "- Added latency is client response time minus that request’s mock-provider duration. Archestra awaits log writes; LiteLLM writes asynchronously with default content storage.",
    "",
    `Measured ${meta.date} on Archestra \`${meta.ref}\` at [\`${meta.commit.slice(0, 7)}\`](${repository}/commit/${meta.commit}) against LiteLLM ${meta.litellmVersion}. The [workflow run](${meta.runUrl}) keeps the raw measurements for 90 days.`,
  ].join("\n");
  return (
    markdown.slice(
      0,
      markdown.indexOf(comparison.start) + comparison.start.length,
    ) +
    `\n${block}\n` +
    markdown.slice(markdown.indexOf(comparison.end))
  );
}

/** What a results directory of benchmarks/cross-proxy says about its own run. */
export function comparisonProvenance({ versions, lscpu }) {
  return {
    litellmVersion: /^LiteLLM v(\d+\.\d+\.\d+) /m.exec(versions ?? "")?.[1],
    cpu: /^Model name:\s*(.+?)\s*$/m
      .exec(lscpu ?? "")?.[1]
      ?.replace(/\s+\d+-Core Processor$/, ""),
  };
}

// node update-proxy-benchmark-docs.mjs DOCS_PAGE --ci REPORT_JSON --comparison RESULTS_DIR
// with the run described by REF, COMMIT, RUN_URL and DATE in the environment.
// Rewrites DOCS_PAGE in place; either source may be left out.
if (
  process.argv[1] &&
  import.meta.url === (await import("node:url")).pathToFileURL(process.argv[1]).href
) {
  const { readFileSync, writeFileSync } = await import("node:fs");
  const [page, ...rest] = process.argv.slice(2);
  const option = (name) =>
    rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined;
  const { REF, COMMIT, RUN_URL, DATE } = process.env;
  let markdown = readFileSync(page, "utf8");
  const ci = option("--ci");
  if (ci)
    markdown = updateBenchmarkTable(
      markdown,
      JSON.parse(readFileSync(ci, "utf8")),
      { version: `${REF} at ${COMMIT.slice(0, 7)}` },
    );
  const results = option("--comparison");
  if (results) {
    const read = (file) => readFileSync(`${results}/${file}`, "utf8");
    markdown = updateComparisonTable(
      markdown,
      JSON.parse(read("summary.json")),
      JSON.parse(read("profile.json")),
      {
        ...comparisonProvenance({
          versions: read("versions.txt"),
          lscpu: read("lscpu.txt"),
        }),
        ref: REF,
        commit: COMMIT,
        runUrl: RUN_URL,
        date: DATE,
      },
    );
  }
  writeFileSync(page, markdown);
}
