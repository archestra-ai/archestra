---
title: Performance Benchmarks
description: Compare Archestra and LiteLLM latency and requests per second on the same hardware.
order: 10
---

<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json.
The weekly Docs Refresh workflow rewrites the two marked blocks from its own
measurements (.github/scripts/update-proxy-benchmark-docs.mjs). Edit their
wording there, not here.
-->

<span id="local-baseline"></span>
<span id="complete-non-streaming-responses"></span>
<span id="streaming-first-content"></span>
<span id="results"></span>

## LLM Proxy Results

<!-- llm-proxy-comparison-results:start -->
Archestra handled 518–526 requests per second versus LiteLLM’s 155 on the same machine.

| Proxy | Requests per Second | Median Added Latency | P95 Added Latency | P99 Added Latency |
| --- | ---: | ---: | ---: | ---: |
| Archestra | 517.6–526.4 | 91.51 ms | 141.79 ms | 209.56 ms |
| LiteLLM | 155.0 | 286.40 ms | 356.81 ms | 993.27 ms |

- Each proxy: four logical CPUs of an AMD EPYC 9B45, 8 GiB RAM, one worker; 50 concurrent requests with authentication and usage accounting.
- Per proxy: 10,000 non-streaming requests over two repeats after warmup, zero errors. RPS shows the repeat range, not maximum capacity.
- Added latency is client response time minus that request’s mock-provider duration. Archestra awaits log writes; LiteLLM writes asynchronously with default content storage.
<!-- llm-proxy-comparison-results:end -->

[Methodology and earlier evidence](https://github.com/archestra-ai/archestra/tree/main/platform/benchmarks/cross-proxy): pinned versions, hardware, configuration, streaming results and raw measurements of past runs.

## MCP Gateway Results

Tool calls include authentication, access checks and call logging.

<!-- mcp-gateway-benchmark-results:start -->
| Gateway | Requests per Second | Median Added Latency | P95 Added Latency | P99 Added Latency |
| --- | ---: | ---: | ---: | ---: |
| Archestra | 362.5 | 133.87 ms | 154.63 ms | 184.63 ms |

Archestra 1.5.0-rc.46 on 4 logical CPUs, 8 GiB RAM; one worker, 50 concurrent calls, 600 measured calls and zero errors.
<!-- mcp-gateway-benchmark-results:end -->

Added latency uses the gateway’s internal timer minus the mock MCP server’s duration. It differs from the LLM comparison’s client timer.

<span id="environment"></span>
<span id="method"></span>
<span id="test-setup"></span>
<span id="automatic-updates"></span>

## Reproduction

Both tests use local mock servers, with no real inference or provider spend.

- LLM comparison: Archestra versus a pinned LiteLLM release, using LiteLLM’s default content omission. Follow the [harness](https://github.com/archestra-ai/archestra/tree/main/platform/benchmarks/cross-proxy) at the measured commit in clean-database sensitivity mode; select its `archestra` and `litellm-default` results.
- Both tables update weekly from the [Docs Refresh workflow](https://github.com/archestra-ai/archestra/actions/workflows/docs-refresh.yml), which keeps each run’s measurements for 90 days. The [benchmark README](https://github.com/archestra-ai/archestra/tree/main/platform/benchmarks) covers local setup.

Run the MCP benchmark from `platform/` with Node.js, pnpm, Rust and Docker installed:

```bash
pnpm install --frozen-lockfile
bash benchmarks/ci.sh --requests=300 --stream-requests=300 --repeats=2
```
