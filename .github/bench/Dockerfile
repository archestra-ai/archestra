# syntax=docker/dockerfile:1
# Bench runner image: the bench binary + fixtures + uv layered on top of the prod platform image, so
# the benchmark runs against the exact deployed code (its built server.mjs, node, and drizzle-kit).
# Build context is the repo root.
ARG PLATFORM_IMAGE
# Pinned static-musl uv image; a named stage is required because COPY --from cannot expand a variable
# inside the image reference.
ARG UV_VERSION=0.13.4@sha256:9f130421e930bfbdc563c00740466603f8723158e90297d07957c2294640262b

FROM ghcr.io/astral-sh/uv:${UV_VERSION} AS uv

# Compile the bench binary against musl so it runs unchanged in the alpine-based platform image.
FROM rust:1.97.1-alpine3.23@sha256:c4a364ddbf684fe038e6fa6a4f25b30c8dc85247423e0e660676ece0d17be4a2 AS bench-builder
RUN apk add --no-cache musl-dev
WORKDIR /src
COPY ai-labs ./ai-labs
RUN cargo build --release --locked \
    --manifest-path ai-labs/Cargo.toml --bin archestra-bench

FROM ${PLATFORM_IMAGE} AS runner
USER root

# uv runs the pytest verifiers in ephemeral environments, and installs the Python they and the
# reporting venv use: the platform image ships without apk, so no package manager can add one.
COPY --from=uv /uv /usr/local/bin/uv
ENV UV_PYTHON_INSTALL_DIR=/opt/uv-python
# Bake the reporting deps into a venv so the pod exports TensorBoard + uploads to GCS offline — no
# runtime package resolution at the critical post-run reporting step (a cold/failed fetch there would
# silently lose a whole run's results). PATH-prepended so plain `python3` resolves them.
RUN uv python install 3.12.13 \
    && uv venv --python 3.12.13 /opt/bench-venv \
    && uv pip install --python /opt/bench-venv/bin/python \
       tensorboard==2.20.0 google-cloud-storage==3.12.0
ENV PATH="/opt/bench-venv/bin:${PATH}"

COPY --from=bench-builder /src/ai-labs/target/release/archestra-bench /usr/local/bin/archestra-bench
# Fixtures the harness reads locally via --bench-dir (skills are web-pinned and fetched at runtime, so
# they are not copied). tasks/ carries each task's verifier.py + inputs/ + expected/.
COPY ai-labs/envs /bench/envs
COPY ai-labs/tasks /bench/tasks
COPY ai-labs/lanes.toml /bench/lanes.toml
# Post-run reporting (TensorBoard export + GCS upload + Slack) runs in-pod with the baked venv python3.
COPY ai-labs/scripts /bench/scripts
COPY .github/bench/runner-entrypoint.sh /usr/local/bin/run-benchmark
RUN chmod +x /usr/local/bin/run-benchmark

# Image-layout facts the bench needs to drive the prod image: migrate-with-lock.mjs replaces the
# dev pnpm migrate. Sandbox settings and feature flags are run-specific and arrive as Job container env vars.
ENV ARCHESTRA_BENCH_MIGRATE_CMD="cd backend && node ./scripts/migrate-with-lock.mjs"
