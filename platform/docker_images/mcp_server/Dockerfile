# Base images sit on their FROM lines, not in ARGs, so Dependabot can bump them.

# Go toolchain is sourced from the official golang:alpine image because Alpine's
# community repo lags upstream Go patch releases. Stays binary-compatible since
# both images share the Alpine base.
FROM golang:1.27.5-alpine@sha256:e721a25341dede69b3663852da9a94e5e0fba7441ec4408b562b50aff5a41523 AS go-bin

FROM ghcr.io/astral-sh/uv:0.9.30@sha256:538e0b39736e7feae937a65983e49d2ab75e1559d35041f9878b7b7e51de91e4 AS uv-bin

# TODO: return to Alpine's `nodejs` apk once v3.23 aarch64 ships nodejs>=24.22.1-r0
# (CVE-2026-111497); it lagged at 24.18.1-r0 while x86_64 already had the fix.
# Same Node base as platform/Dockerfile; it bundles its own Brotli.
FROM node:24.22.3-alpine3.23@sha256:3946fb783fdce8a2812136ea694bc95c698c4f4096f3fd18568dc27a8ac389dc AS node-runtime

# Multi-stage build for minimal final image
# Alpine is pinned to 3.23 (not the floating `-alpine`): 3.24's git and musl
# are reported vulnerable until 3.24 publishes the fixes 3.23 already has.
FROM python:3.12.16-alpine3.23@sha256:9a7b46da82fe49a9118e0aa7e35ac3b831aa53ad4f4ebf3e16654732bc958a62 AS python-builder

# Install Python build dependencies
RUN apk add --no-cache \
   gcc \
   musl-dev \
   libffi-dev \
   openssl-dev \
   python3-dev

# Copy uv from a pinned upstream image to avoid floating build dependencies
COPY --from=uv-bin /uv /usr/local/bin/uv
RUN chmod +x /usr/local/bin/uv

# Create virtual environment and install Python MCP dependencies from a locked manifest.
# The venv stays bare (uv venv installs no pip/setuptools/wheel, and uv
# performs the sync from outside it): the pip+wheel previously installed
# here existed only to patch their own CVEs, and pip additionally VENDORS
# setuptools 70.3.0 and msgpack 1.1.2 copies (CVE-2025-47273,
# GHSA-6v7p-g79w-8964) that scanners flag and pip upstream has not bumped.
RUN uv venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"
COPY pyproject.toml requirements.lock /tmp/python-deps/
# Resolve wheels for the target stage's interpreter on both supported architectures.
RUN uv pip sync \
   --no-cache \
   --require-hashes \
   --python-version 3.12 \
   /tmp/python-deps/requirements.lock && \
   python -c "import mcp; import pydantic_core"

# Node.js stage
FROM node:20.20.2-alpine@sha256:fb4cd12c85ee03686f6af5362a0b0d56d50c58a04632e6c0fb8363f609372293 AS node-builder

# Upgrade npm to a version whose bundled dependencies already include the fixes for
# picomatch CVE-2026-33671, sigstore CVE-2026-48815, and undici CVE-2026-12151
# (bundle ships 6.27.0, which previously required a manual bundle swap on 11.17.0).
# npm 11.18.0 was published 2026-06-29 and has cleared the 7-day release-age practice.
# Five of npm's OWN bundled dependencies carry CVEs requiring bundle swaps,
# so all five are swapped in place. 11.19.0 bundles the same vulnerable
# versions of all three, and 12.x requires Node >=22 while this stage is node:20-alpine,
# so upgrading npm is not the way out. Every swap stays within the same major and
# satisfies the bundled consumers' ranges, and this is also what the final stage ships
# — it copies this npm wholesale (see below).
#
#   brace-expansion  CVE-2026-14257, then CVE-2026-69152 (uncontrolled resource
#     consumption). The bundle ships 5.0.7 via minimatch 10.2.5, which asks ^5.0.5;
#     5.0.11 fixes CVE-2026-102276 and CVE-2026-102278 and keeps
#     `balanced-match: ^4.0.2` (satisfied by the bundled 4.0.4)
#     and declares `node: 20 || >=22`.
#   undici CVE-2026-19534 and CVE-2026-109869 (uncaught exceptions) require
#     6.29.1 rather than the bundled 6.27.0. The replacement stays on the
#     Node 18-compatible 6.x line and has cleared the seven-day age window.
#   ip-address  CVE-2026-69192 (improper input validation, affects <=10.3.0). The
#     bundle ships 10.2.0 via socks 2.8.9, which asks ^10.1.1; 10.3.1 is in range and
#     declares `node: >= 12`. The package.json override next to this file only governs
#     the /opt/node-deps tree, so it cannot reach this copy.
#   http-cache-semantics  The bundle ships 4.2.0 via make-fetch-happen, which asks
#     ^4.1.1; 4.3.0 is in range and has no dependencies.
#   tar  CVE-2026-73566 (uncontrolled recursion in mapHas/filesFilter, an uncatchable
#     stack-overflow DoS, affects <=7.5.20). The bundle ships 7.5.19, reached by npm
#     itself plus libnpmdiff/node-gyp/pacote, whose ranges are all ^7.5.x; 7.5.22 is the
#     newest patch (7.5.21 carries the fix), keeps 7.5.19's dependency ranges — all
#     satisfied by the bundled chownr 3.0.0, yallist 5.0.0, minipass 7.1.3,
#     minizlib 3.1.0 and @isaacs/fs-minipass 4.0.1 — and declares `node: >=18`.
#
# Each `npm pack` must run BEFORE its old copy is removed: npm reaches these packages
# through minimatch/glob, socks and pacote respectively, so deleting first can leave npm
# unable to run the very command that fetches the replacement. tar is swapped LAST for
# the same reason — npm cannot pack anything once its own tar is gone. The `tar -xzf`
# calls are the shell's busybox tar, not this module, so they are unaffected.
RUN npm install -g npm@11.18.0 && \
    cd /usr/local/lib/node_modules/npm/node_modules && \
    npm pack brace-expansion@5.0.11 && \
    rm -rf brace-expansion && \
    tar -xzf brace-expansion-5.0.11.tgz && \
    mv package brace-expansion && \
    rm brace-expansion-5.0.11.tgz && \
    npm pack undici@6.29.1 && \
    rm -rf undici && \
    tar -xzf undici-6.29.1.tgz && \
    mv package undici && \
    rm undici-6.29.1.tgz && \
    npm pack ip-address@10.3.1 && \
    rm -rf ip-address && \
    tar -xzf ip-address-10.3.1.tgz && \
    mv package ip-address && \
    rm ip-address-10.3.1.tgz && \
    npm pack http-cache-semantics@4.3.0 && \
    rm -rf http-cache-semantics && \
    tar -xzf http-cache-semantics-4.3.0.tgz && \
    mv package http-cache-semantics && \
    rm http-cache-semantics-4.3.0.tgz && \
    npm pack tar@7.5.22 && \
    rm -rf tar && \
    tar -xzf tar-7.5.22.tgz && \
    mv package tar && \
    rm tar-7.5.22.tgz

WORKDIR /opt/node-deps

# Copy package manifests for the MCP Node.js runtime dependencies.
# Security-sensitive transitive packages are constrained in package.json overrides
# where they still affect the resolved dependency graph.
COPY package.json package-lock.json ./

RUN npm ci

# Final stage - minimal runtime image with Python 3.12
FROM python:3.12.16-alpine3.23@sha256:9a7b46da82fe49a9118e0aa7e35ac3b831aa53ad4f4ebf3e16654732bc958a62
# refresh-os-packages.yml moves this date every week. A new value changes the
# cache key of every RUN below, so the package installs resolve against the
# distribution's current index instead of a cached layer's old versions.
ARG OS_PACKAGES_REFRESHED=2026-12-21

# Install runtime dependencies only (npm copied from node-builder stage to avoid Alpine CVE)
RUN apk add --no-cache \
   libstdc++ \
   libgcc \
   openssl \
   ca-certificates \
   # Required for some Python packages
   libffi \
   zlib \
   # Process management
   tini \
   # Git for installing packages from git repositories
   git \
   # Network and SSL/TLS support
   curl \
   wget \
   # DNS resolution
   bind-tools \
   # Additional SSL/TLS libraries
   openssl-dev && \
   # CVE-2025-55130, CVE-2025-55131: Node.js vulnerabilities fixed in 24.13.0-r0
   # CVE-2026-21637: Node.js vulnerability
   # CVE-2025-13878: BIND vulnerability fixed in 9.20.18-r0
   # CVE-2026-22796 and 11 others: OpenSSL vulnerabilities fixed in 3.5.5-r0
   # CVE-2026-22184: zlib vulnerability fixed in 1.3.2-r0
   # CVE-2026-32767: expat XML parser vulnerability
   # CVE-2026-40200 (musl 1.2.5-r23) is covered by the pinned base image digest.
   # CVE-2026-107891 requires a newer musl package than that digest contains.
   # CVE-2026-92392: curl/libcurl vulnerabilities are resolved in 8.23.0-r0.
   # The explicit `apk add curl` above installs them, so explicit floors below ensure
   # a cached layer cannot retain the older packages.
   # Fixed-version-available util-linux vulnerabilities are resolved in 2.41.6-r1.
   # CVE-2026-11824, CVE-2026-11822: sqlite vulnerabilities (HIGH) fixed in 3.53.4-r0.
   # The pinned python:3.12-alpine base ships sqlite-libs 3.51.2-r0 (a python3
   # runtime dependency), so it must be upgraded explicitly here.
   # Copy the same Go 1.26.9 toolchain used by the platform builders for the
   # October 2026 stdlib security fixes; Alpine packages can lag upstream patches.
   apk upgrade --no-cache bind openssl zlib expat sqlite-libs && \
   # CVE-2026-111497: libcurl links the shared Brotli decoder.
   apk add --no-cache --upgrade "brotli-libs>=1.2.1-r0" && \
   # CVE-2026-119373, CVE-2026-119374: SQLite FTS5 overflows (HIGH) fixed in
   # 3.54.1-r0. Alpine 3.23's aarch64 repository has not published that build
   # yet, so fall back to edge's sqlite-libs. Without --upgrade, apk takes only
   # sqlite-libs from edge (it needs only libc.musl) and keeps 3.23's musl.
   { apk add --no-cache --upgrade "sqlite-libs>=3.54.1-r0" || \
     apk add --no-cache \
       --repository=https://dl-cdn.alpinelinux.org/alpine/edge/main \
       "sqlite-libs>=3.54.1-r0"; } && \
   # The pinned build can keep bind 9.20.26-r0 after Alpine publishes security
   # fixes. Require 9.20.30-r0 for CVE-2026-94300, CVE-2026-97313,
   # CVE-2026-96888 and CVE-2026-19630, invalidating the cached package layer.
   apk add --no-cache --upgrade "bind>=9.20.30-r0" && \
   apk add --no-cache --upgrade "curl>=8.23.0-r0" "libcurl>=8.23.0-r0" \
       "util-linux>=2.41.6-r1" && \
   # CVE-2026-63076, CVE-2026-63075, CVE-2026-63072, CVE-2026-54874, CVE-2026-18798,
   # CVE-2026-14457, CVE-2026-14456: OpenSSL vulnerabilities (HIGH) fixed in 3.5.8-r0.
   # CVE-2026-107493, CVE-2026-84786: OpenSSL vulnerabilities (HIGH) fixed in 3.5.10-r0.
   # `openssl` is already in the bare `apk upgrade` list above, but that cannot express a
   # version floor and this RUN layer is Docker-cached on its instruction text, so it never
   # re-ran against the newer index and the image stayed on 3.5.7-r0. Explicit floors on all
   # four installed openssl-origin packages both guarantee the fixed version and bust the
   # stale cache.
   apk add --no-cache --upgrade "openssl>=3.5.10-r0" "openssl-dev>=3.5.10-r0" \
       "libcrypto3>=3.5.10-r0" "libssl3>=3.5.10-r0" && \
   # Require patched expat and invalidate cached package layers that retain the
   # older XML parser. Python brings this package in transitively.
   apk add --no-cache --upgrade "expat>=2.10.0-r0" && \
   # CVE-2026-103111: require the fixed pcre2 release and invalidate the cached
   # package layer, which otherwise retains the vulnerable 10.48-r0 build.
   apk add --no-cache --upgrade "pcre2>=10.49-r0" && \
   # CVE-2026-81736, CVE-2026-81563, CVE-2026-80274, CVE-2026-77692, CVE-2026-76163,
   # CVE-2026-19667, CVE-2026-19666: BIND vulnerabilities (HIGH) fixed in 9.20.29-r0.
   # `bind` in the bare `apk upgrade` above has the same cached-layer problem as openssl,
   # so both installed bind-origin packages get explicit floors.
   # Keep tools and libraries on the same fixed 9.20.30-r0 release.
   apk add --no-cache --upgrade "bind-tools>=9.20.30-r0" "bind-libs>=9.20.30-r0" && \
   # CVE-2026-85091: zlib vulnerability (HIGH) fixed in 1.3.2-r1. `zlib` is in the bare
   # `apk upgrade` list above, which cannot express a version floor, so the cached layer
   # kept 1.3.2-r0.
   # CVE-2026-4738: zlib vulnerability (CRITICAL) fixed in 1.4-r0.
   apk add --no-cache --upgrade "zlib>=1.4-r0" && \
   # Require the Alpine 3.23 musl fix for both installed packages and invalidate
   # cached layers with 1.2.5-r23.
   apk add --no-cache --upgrade "musl>=1.2.5-r24" "musl-utils>=1.2.5-r24" && \
   # CVE-2026-119079, CVE-2026-112323, CVE-2026-112322, CVE-2026-112321, CVE-2026-112320,
   # CVE-2026-112314, CVE-2026-107778: krb5 vulnerabilities (HIGH) fixed in 1.22.3-r0.
   # krb5-libs comes in transitively through bind-libs, bind-tools and libtirpc, so no
   # earlier line upgrades it; it is the only installed krb5-origin package.
   apk add --no-cache --upgrade "krb5-libs>=1.22.3-r0" && \
   # CVE-2026-140044: busybox vulnerability (HIGH) fixed in 1.37.0-r31. The pinned
   # python:3.12-alpine base ships 1.37.0-r30 and no earlier line upgrades it, so all
   # three installed busybox-origin packages get explicit floors.
   apk add --no-cache --upgrade "busybox>=1.37.0-r31" "busybox-binsh>=1.37.0-r31" \
       "ssl_client>=1.37.0-r31"

# Go toolchain sourced from upstream Alpine-based image (Alpine apk currently ships go-1.25.9-r0)
COPY --from=go-bin /usr/local/go /usr/local/go

COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node

# Copy npm from node-builder stage to avoid Alpine's vulnerable npm package
# node:20-alpine has npm in /usr/local/lib/node_modules/npm
COPY --from=node-builder /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm && \
    ln -s /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

# Remove pip and setuptools from the system interpreter instead of chasing
# their CVEs: the base image ships setuptools 70.3.0 (CVE-2025-47273) and a
# pip whose _vendor tree carries setuptools 70.3.0 and msgpack 1.1.2
# (GHSA-6v7p-g79w-8964) — versions pip upstream still vendors, so no
# upgrade fixes them. Nothing in this image installs with pip: uv is the
# installer, and the skill sandbox already shims pip off (see
# sandbox-core's dagger backend). The shim left behind gives a clear error
# instead of "command not found".
RUN python -m pip uninstall -y setuptools pip && \
    printf '%s\n' '#!/bin/sh' 'echo "error: pip is not available in this image. Use uv instead." >&2' 'exit 1' > /usr/local/bin/pip && \
    chmod +x /usr/local/bin/pip && \
    ln -sf pip /usr/local/bin/pip3 && \
    ln -sf pip /usr/local/bin/pip3.12

# Copy Python environment from builder
COPY --from=python-builder /opt/venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"
ENV PYTHONUNBUFFERED=1

# Set up Go environment
ENV GOPATH=/home/mcp/go
ENV PATH=$GOPATH/bin:/usr/local/go/bin:$PATH

# Update CA certificates and configure git to use system certificates
RUN update-ca-certificates && \
    git config --global http.sslCAInfo /etc/ssl/certs/ca-certificates.crt

# Install uv from the same pinned upstream image in the runtime stage
COPY --from=uv-bin /uv /usr/local/bin/uv
COPY --from=uv-bin /uvx /usr/local/bin/uvx

# Make sure uv and uvx are executable
RUN chmod +x /usr/local/bin/uv /usr/local/bin/uvx

# Copy Node.js modules from builder and set up NODE_PATH for module resolution
COPY --from=node-builder /opt/node-deps/node_modules /opt/node-deps/node_modules
ENV NODE_PATH=/opt/node-deps/node_modules

# Set up TypeScript compiler binary
RUN ln -s /opt/node-deps/node_modules/.bin/tsc /usr/local/bin/tsc && \
    ln -s /opt/node-deps/node_modules/.bin/tsserver /usr/local/bin/tsserver

# Create non-root user for running MCP servers
RUN addgroup -g 1000 mcp && \
   adduser -u 1000 -G mcp -D -h /home/mcp mcp

# Set up working directory
WORKDIR /home/mcp

# Configure git for the mcp user before switching
RUN git config --system http.sslVerify true && \
    git config --system http.postBuffer 524288000 && \
    git config --system http.timeout 180 && \
    git config --system core.compression 0

USER mcp

# Common environment variables for MCP servers
ENV MCP_ENV=production
ENV NODE_ENV=production

# Health check for container monitoring
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
   CMD node -e "process.exit(0)" && python3 -c "exit(0)" && go version

# Use tini for proper signal handling
ENTRYPOINT ["/sbin/tini", "--"]

# Default command (override when running specific MCP server)
CMD ["sh", "-c", "echo 'MCP base container ready. Override CMD to run your MCP server.'"]
