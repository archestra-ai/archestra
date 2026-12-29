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
Archestra added a median of 3.19 ms to a streamed response’s first token versus LiteLLM’s 362.93 ms on the same machine.

| Proxy | Median Added Time to First Token | P99 Added Time to First Token | Median Added Latency | P95 Added Latency | P99 Added Latency |
| --- | ---: | ---: | ---: | ---: | ---: |
| Archestra | 3.19 ms | 36.70 ms | 12.07 ms | 74.23 ms | 88.48 ms |
| LiteLLM | 362.93 ms | 1263.49 ms | 442.76 ms | 1302.87 ms | 1332.55 ms |

- Each proxy: four logical CPUs of an AMD EPYC 9B45, 8 GiB RAM, one worker; 50 concurrent requests with authentication and usage accounting.
- Per proxy: 2,000 streaming requests over two repeats after warmup, zero errors.
- Added time is what the client measured minus that request’s mock-provider time: to the first content chunk, and to the end of the stream.

Measured 2026-12-21 on Archestra `main` at [`f892cc6`](https://github.com/archestra-ai/archestra/commit/f892cc652fddb5bdc56d8571d24425fc6ed3b36e) against LiteLLM 1.106.4.
<!-- llm-proxy-comparison-results:end -->

[Methodology and evidence](https://github.com/archestra-ai/archestra/tree/main/platform/benchmarks/cross-proxy)

## MCP Gateway Results

Tool calls include authentication, access checks and call logging.

<!-- mcp-gateway-benchmark-results:start -->
| Gateway | Requests per Second | Median Added Latency | P95 Added Latency | P99 Added Latency |
| --- | ---: | ---: | ---: | ---: |
| Archestra | 483.7 | 101.97 ms | 112.67 ms | 136.39 ms |

Archestra main at f892cc6 on 4 logical CPUs, 8 GiB RAM; one worker, 50 concurrent calls, 600 measured calls and zero errors.
<!-- mcp-gateway-benchmark-results:end -->

Added latency uses the gateway’s internal timer minus the mock MCP server’s duration. It differs from the LLM comparison’s client timer.

<span id="environment"></span>
<span id="method"></span>
<span id="test-setup"></span>
<span id="automatic-updates"></span>

## Reproduction

Both tests use local mock servers, with no real inference or provider spend.

- LLM comparison: Archestra versus a pinned LiteLLM release, using LiteLLM’s default content omission. Follow the [harness](https://github.com/archestra-ai/archestra/tree/main/platform/benchmarks/cross-proxy) at the measured commit in clean-database sensitivity mode; select its `archestra` and `litellm-default` results.
- Both tables update weekly. The [benchmark README](https://github.com/archestra-ai/archestra/tree/main/platform/benchmarks) covers local setup.

Run the MCP benchmark from `platform/` with Node.js, pnpm, Rust and Docker installed:

```bash
pnpm install --frozen-lockfile
bash benchmarks/ci.sh --requests=300 --stream-requests=300 --repeats=2
```
