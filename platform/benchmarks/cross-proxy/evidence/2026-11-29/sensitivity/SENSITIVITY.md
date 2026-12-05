# Clean-database comparison, 2026-11-29

[CI run](https://github.com/archestra-ai/archestra/actions/runs/46262094368) · [Raw artifact](https://github.com/archestra-ai/archestra/actions/runs/46262094368/artifacts/15310861629) (expires 2026-12-13; checksums of every raw file are in `RAW-SHA256SUMS`)

Archestra `main` after 1.5.0-rc.46 (commit `79b56ebd4c5c3331d590825d8132f8effd5ae36b`) against LiteLLM 1.106.4 with its default content omission, in the harness's clean-database sensitivity mode:

- Each proxy: 4 logical CPUs, 8 GiB RAM, one worker. PostgreSQL: 2 CPUs, 8 GiB RAM, a fresh database for each profile and repeat.
- 50 concurrent requests, 200-request warmup, then two repeats of 5,000 JSON and 1,000 SSE requests each, in reversed order.
- GCE `archestra-gce-16core` runner, AMD EPYC 9B45. The [2026-11-21 run](../../2026-11-21/sensitivity/SENSITIVITY.md) used a GitHub-hosted AMD EPYC 7763, on which LiteLLM, whose version did not change, measured 86 req/s; here it measures 155. Absolute numbers between the two runs are therefore not comparable. Compare the proxies within one run.

All 24,000 measured requests succeeded, and `verify.py` passed with its strict sample, accounting, limit and cgroup checks.

## Results

| Profile | JSON added median / P95 / P99 ms | JSON req/s range | SSE first content median / P95 / P99 ms | SSE added median / P95 / P99 ms | SSE req/s range |
| --- | ---: | ---: | ---: | ---: | ---: |
| Archestra | 91.51 / 141.79 / 209.56 | 517.6–526.4 | 12.06 / 32.19 / 41.03 | 5.50 / 65.48 / 85.92 | 222.9–223.0 |
| LiteLLM, default content omission | 286.40 / 356.81 / 993.27 | 155.0–155.0 | 364.65 / 1169.66 / 1227.49 | 428.89 / 1225.52 / 1273.14 | 67.1–71.1 |

JSON n=10,000 and SSE n=2,000 per profile. Metric definitions are the same as the [October report](../../2026-10-26/RESULTS.md).

## Pressure and Throttling

All eight proxy and database before→after windows showed:

- Zero memory events, zero memory pressure stalls and zero swap.
- Zero CPU-quota throttled periods.
- A PostgreSQL lifetime memory peak of 499,818,496 bytes (~0.47 GiB) against 8 GiB.

The highest CPU `some` pressure fraction in any window was 5.2%. That is runnable-task scheduling pressure within the assigned CPUs, not quota throttling. PostgreSQL used 6.8–7.2 CPU seconds per Archestra run and 1.2–1.2 per LiteLLM run (`cgroup-deltas.json`).

## Repeat Spread

| Profile | Workload | Repeat | Added median / P95 / P99 ms | req/s |
| --- | --- | ---: | ---: | ---: |
| archestra | JSON | 1 | 91.52 / 138.33 / 194.46 | 526.39 |
| archestra | JSON | 2 | 91.51 / 146.01 / 215.65 | 517.61 |
| archestra | SSE | 1 | 5.65 / 67.95 / 90.64 | 222.92 |
| archestra | SSE | 2 | 5.29 / 63.01 / 81.81 | 222.97 |
| litellm-default | JSON | 1 | 286.08 / 355.69 / 977.15 | 155.01 |
| litellm-default | JSON | 2 | 286.79 / 357.96 / 1008.41 | 154.97 |
| litellm-default | SSE | 1 | 432.40 / 1212.88 / 1330.33 | 67.09 |
| litellm-default | SSE | 2 | 425.22 / 1225.65 / 1263.45 | 71.13 |

See `provenance.json`, `summary.json`, `verification.json` and `cgroup-deltas.json`.
