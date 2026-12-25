# Curated Agent catalog images. The build context is platform/ so every native
# CLI shares one hardened execution base.
FROM ghcr.io/astral-sh/uv:0.9.30@sha256:538e0b39736e7feae937a65983e49d2ab75e1559d35041f9878b7b7e51de91e4 AS uv

# One Rust toolchain both builds the review engine and ships in the runtime, so
# projects with native code (Archestra's addons included) compile in place.
FROM rust:1.93.1-bookworm@sha256:7c4ae649a84014c467d79319bbf17ce2632ae8b8be123ac2fb2ea5be46823f31 AS rust

# Build the review engine once for each native architecture. Skills supply the
# review procedure and configuration; the runtime needs only this executable.
FROM rust AS nitpicker-build
RUN apt-get update -qq \
 && apt-get install -y --no-install-recommends pkg-config libssl-dev \
 && rm -rf /var/lib/apt/lists/* \
 && cargo install --git https://github.com/arsenyinfo/nitpicker.git \
      --rev 3530f2e0a2c2678f892f43b938a4f2516d94e8b9 \
      nitpicker --locked --features otel

# Upstream gh 2.103.2 and 2.103.3 embed x/net 0.60.0 (CVE-2026-78661).
# Rebuild the existing CLI release with the fixed module until upstream ships it.
FROM golang:1.27.5-bookworm@sha256:d4287285014a0f2664e06158c254c19ac707abbdc2120e66cf6a5b6b6d29ed8f AS gh-build
WORKDIR /src
RUN curl -fsSL --retry 3 \
      https://codeload.github.com/cli/cli/tar.gz/4f2cfe92e3499f8581bf39db77e0a1431fa7b55c \
      -o /tmp/gh-source.tar.gz \
 && echo '0eda9a553f1e191d7d63214dd1373f184a8f922b221387af510e63252c1d5419  /tmp/gh-source.tar.gz' | sha256sum -c - \
 && tar -xzf /tmp/gh-source.tar.gz --strip-components=1 \
 && rm /tmp/gh-source.tar.gz \
 && go get golang.org/x/net@v0.64.0 \
 && go mod verify \
 && CGO_ENABLED=0 go build -trimpath \
      -ldflags='-s -w -X github.com/cli/cli/v2/internal/build.Version=2.103.2 -X github.com/cli/cli/v2/internal/build.Date=2026-10-23' \
      -o /out/gh ./cmd/gh \
 && go version -m /out/gh \
 && /out/gh --version \
 && /out/gh api --help >/dev/null \
 && /out/gh auth git-credential --help >/dev/null

FROM node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS agent-base
# refresh-os-packages.yml moves this date every week. A new value changes the
# cache key of every RUN below, so the package installs resolve against the
# distribution's current index instead of a cached layer's old versions.
ARG OS_PACKAGES_REFRESHED=2026-12-21

# Require fixed apt, OpenSSL, Cyrus SASL, PAM, shadow and zlib packages and refresh cached apt layers.
# CVE-2026-109518 (apt), CVE-2026-84782 (OpenSSL), CVE-2026-107161 (Cyrus SASL).
RUN apt-get update -qq \
 && apt-get install -y --no-install-recommends \
      apt libapt-pkg6.0 build-essential ca-certificates curl ffmpeg fonts-dejavu-core git jq less \
      libpam0g libpam-modules libpam-modules-bin libpam-runtime login passwd \
      libsasl2-2 libsasl2-modules-db libssl-dev libssl3 \
      openssh-client openssl pkg-config procps python3 python3-venv ripgrep tmux zlib1g \
 && for package in apt libapt-pkg6.0; do \
      dpkg --compare-versions "$(dpkg-query -W -f='${Version}' "$package")" ge '2.6.2' || exit 1; \
    done \
 && for package in openssl libssl3; do \
      dpkg --compare-versions "$(dpkg-query -W -f='${Version}' "$package")" ge '3.0.22-1~deb12u2' || exit 1; \
    done \
 && for package in libsasl2-2 libsasl2-modules-db; do \
      dpkg --compare-versions "$(dpkg-query -W -f='${Version}' "$package")" ge '2.1.28+dfsg-10+deb12u1' || exit 1; \
    done \
 && for package in libpam0g libpam-modules libpam-modules-bin libpam-runtime; do \
      dpkg --compare-versions "$(dpkg-query -W -f='${Version}' "$package")" ge '1.5.2-6+deb12u3' || exit 1; \
    done \
 && for package in login passwd; do \
      dpkg --compare-versions "$(dpkg-query -W -f='${Version}' "$package")" ge '1:4.13.1+dfsg1-0+deb12u1' || exit 1; \
    done \
 && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' zlib1g)" ge '1:1.2.13.dfsg-1+deb12u1' \
 && rm -rf /var/lib/apt/lists/*

# A local PostgreSQL with pgvector for projects that need a database. Debian's
# own postgresql-common enables the PGDG repository: bookworm's pgvector
# predates HNSW indexes. No cluster ships; the agent runs initdb under HOME,
# and the shared socket directory lets local clients connect without flags.
RUN apt-get update -qq \
 && apt-get install -y --no-install-recommends postgresql-common \
 && /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y \
 && sed -i 's/^#*\s*create_main_cluster.*/create_main_cluster = false/' /etc/postgresql-common/createcluster.conf \
 && apt-get install -y --no-install-recommends postgresql-18 postgresql-18-pgvector \
 && chmod 1777 /var/run/postgresql \
 && rm -rf /var/lib/apt/lists/*

# The toolchain stays read-only; downloaded crates and `cargo install` go to
# the persistent HOME, as do `uv tool` and `pip --user` commands.
COPY --from=rust /usr/local/rustup /usr/local/rustup
COPY --from=rust /usr/local/cargo /usr/local/cargo
ENV RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/home/node/.cargo
ENV PATH=/home/node/.local/bin:/home/node/.cargo/bin:/usr/local/cargo/bin:/usr/lib/postgresql/18/bin:$PATH

# Keep the real CLI at /usr/bin/gh: /usr/local/bin/gh is the managed credential
# reader, including when Git invokes its credential helper. Debian's old CLI
# queries retired Projects fields during PR edits.
COPY --from=gh-build /out/gh /usr/bin/gh

COPY --from=uv /uv /uvx /usr/local/bin/
COPY --from=nitpicker-build /usr/local/cargo/bin/nitpicker /usr/local/bin/nitpicker

# Bookworm seeds new venvs from an old setuptools wheel. Keep the bootstrap
# wheel and system pip on fixed, checksum-verified versions.
RUN curl -fsSL \
      "https://files.pythonhosted.org/packages/95/9c/c510029fc6ef33a6275cd2c5d3cecd6613dfd6aa401d57c54f1c18852ccf/setuptools-84.0.0-py3-none-any.whl" \
      -o /usr/share/python-wheels/setuptools-84.0.0-py3-none-any.whl \
 && echo "51a52592b3b99e102b609654876bd65f19f999935166d1352678931132b0c670  /usr/share/python-wheels/setuptools-84.0.0-py3-none-any.whl" | sha256sum -c - \
 && rm /usr/share/python-wheels/setuptools-66.1.1-py3-none-any.whl \
 && curl -fsSL \
      "https://files.pythonhosted.org/packages/44/3c/d717024885424591d5376220b5e836c2d5293ce2011523c9de23ff7bf068/pip-25.3-py3-none-any.whl" \
      -o /tmp/pip-25.3-py3-none-any.whl \
 && echo "9655943313a94722b7774661c21049070f6bbb0a1516bf02f7c8d5d9201514cd  /tmp/pip-25.3-py3-none-any.whl" | sha256sum -c - \
 && mkdir -p /usr/local/lib/python3.11/dist-packages \
 && python3 -m zipfile -e /tmp/pip-25.3-py3-none-any.whl /usr/local/lib/python3.11/dist-packages \
 && rm /tmp/pip-25.3-py3-none-any.whl \
 && printf '%s\n' '#!/bin/sh' 'exec python3 -m pip "$@"' > /usr/local/bin/pip \
 && chmod 0755 /usr/local/bin/pip \
 && ln -s pip /usr/local/bin/pip3 \
 && python3 -m venv /tmp/agent-python-check \
 && /tmp/agent-python-check/bin/python -c "import setuptools; assert setuptools.__version__ == '84.0.0'" \
 && rm -rf /tmp/agent-python-check

# Tool environments and browsers stay outside HOME so a workspace mount cannot
# hide them. Skills are loaded at run time; no workflow or credentials ship here.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright
COPY docker_images/agent/requirements.lock /opt/agent-tools-requirements.lock
# The Playwright wheel bundles its own Node build for its driver, and that
# build falls behind Node's security releases (1.64.0 ships 24.21.0). The
# driver runs on the image's Node instead, which follows the base image.
RUN uv venv --python /usr/bin/python3 /opt/agent-tools \
 && uv pip sync --python /opt/agent-tools/bin/python --require-hashes /opt/agent-tools-requirements.lock \
 && playwright_node="$(/opt/agent-tools/bin/python -c 'import pathlib, playwright; print(pathlib.Path(playwright.__file__).parent / "driver" / "node")')" \
 && test -f "$playwright_node" \
 && rm "$playwright_node" \
 && ln -s /usr/local/bin/node "$playwright_node" \
 && ln -s /opt/agent-tools/bin/shot-scraper /usr/local/bin/shot-scraper \
 && ln -s /opt/agent-tools/bin/playwright /usr/local/bin/playwright \
 && playwright install --with-deps chromium \
 && chmod -R a+rX /opt/agent-tools /opt/playwright \
 && rm -rf /var/lib/apt/lists/* /root/.cache

ENV PNPM_HOME=/usr/local/share/pnpm
ENV PATH=$PNPM_HOME/bin:$PNPM_HOME:$PATH
RUN corepack disable \
 && rm -rf /usr/local/lib/node_modules/corepack /usr/local/lib/node_modules/npm \
 && curl -fsSL https://registry.npmjs.org/npm/-/npm-11.21.1.tgz -o /tmp/npm.tgz \
 && echo 'dd77c48eb845f4856c2cdba347cfb52bd877a2655a1ea48ff0c4796e3df9dd7b  /tmp/npm.tgz' | sha256sum -c - \
 && mkdir -p /usr/local/lib/node_modules/npm \
 && tar -xzf /tmp/npm.tgz --strip-components=1 -C /usr/local/lib/node_modules/npm \
 && curl -fsSL https://registry.npmjs.org/undici/-/undici-6.29.1.tgz -o /tmp/undici.tgz \
 && echo '29c4b8e0b2d86cb8795571c1959012ce057a14ecfd34858335f47c31e770a04f  /tmp/undici.tgz' | sha256sum -c - \
 && rm -rf /usr/local/lib/node_modules/npm/node_modules/undici \
 && mkdir -p /usr/local/lib/node_modules/npm/node_modules/undici \
 && tar -xzf /tmp/undici.tgz --strip-components=1 -C /usr/local/lib/node_modules/npm/node_modules/undici \
 && rm /tmp/npm.tgz /tmp/undici.tgz \
 && npm install --global --ignore-scripts pnpm@11.28.7 \
 && node --version && npm --version && pnpm --version

# npm's separately bundled Undici is not covered by application lockfiles.
# 6.29.1 fixes CVE-2026-109869 and has cleared the seven-day release-age window.
# Fetch the replacement before removing the copy npm itself uses to fetch it.
RUN cd /usr/local/lib/node_modules/npm/node_modules \
 && npm pack undici@6.29.1 \
 && rm -rf undici \
 && tar -xzf undici-6.29.1.tgz \
 && mv package undici \
 && rm undici-6.29.1.tgz

COPY docker_images/agent/bin /usr/local/bin
# The maintained launchers append this description of the machine to the
# Agent's instructions, so a run knows where to work and what is installed.
COPY docker_images/agent/environment.md /etc/archestra/agent-environment.md
# The backend sends this program to the workspace inline, so the image needs no
# copy to serve file transfers. One is installed anyway: it keeps the image's
# own test honest and gives anyone debugging inside a pod the same tool.
COPY backend/src/static/workspace-files.py /usr/local/bin/archestra-workspace-files
RUN chmod 0755 /usr/local/bin/archestra-*
# The agent client's shell commands take the highest OOM score through the
# BASH_ENV its launcher sets (archestra-command-oom-score.sh). Bash skips
# BASH_ENV in two cases and reads this file instead: an interactive shell, and
# a command line whose input is a socket while SHLVL is below 1, which is how
# Claude Code starts its shell commands. Only a shell whose BASH_ENV is that
# file runs it, so other shells in the pod are unaffected.
RUN { printf '%s\n' \
        '# Agent Runtime: a shell the agent client started takes the highest OOM score.' \
        'case "${BASH_ENV:-}" in */archestra-command-oom-score.sh) . "${BASH_ENV}" ;; esac' \
        ''; \
      cat /etc/bash.bashrc; \
    } > /tmp/bash.bashrc \
 && mv /tmp/bash.bashrc /etc/bash.bashrc

ENV HOME=/home/node
RUN mkdir -p /home/node/workspace /var/run/archestra \
 && chown -R 1000:1000 /home/node /var/run/archestra
USER 1000:1000
WORKDIR /home/node/workspace

RUN --network=none \
    --mount=type=bind,source=docker_images/agent/tests,target=/tmp/agent-image-tests \
    python3 /tmp/agent-image-tests/workspace-files.py \
 && python3 /tmp/agent-image-tests/interactive-resume.py \
 && python3 /tmp/agent-image-tests/tui-exec.py \
 && python3 /tmp/agent-image-tests/development-tools.py \
 && python3 /tmp/agent-image-tests/memory-warden.py \
 && node /tmp/agent-image-tests/npm-http.cjs

FROM agent-base AS agent-claude-code
USER root
RUN pnpm --config.ignore-scripts=false add --global @anthropic-ai/claude-code@2.1.285 \
 && CLAUDE_PACKAGE_DIR=$(pnpm list --global --json @anthropic-ai/claude-code | jq -r '.[0].dependencies["@anthropic-ai/claude-code"].path') \
 && node "$CLAUDE_PACKAGE_DIR/install.cjs" \
 && claude --version \
 && mkdir -p /home/node/.claude \
 && printf '%s\n' '{"hasCompletedOnboarding":true,"lastOnboardingVersion":"2.1.285","theme":"dark","shiftEnterKeyBindingInstalled":true,"projects":{"/home/node/workspace":{"allowedTools":[],"hasTrustDialogAccepted":true}}}' > /home/node/.claude.json \
 && printf '%s\n' '{"skipDangerousModePermissionPrompt":true}' > /home/node/.claude/settings.json \
 && chmod 0600 /home/node/.claude.json /home/node/.claude/settings.json \
 && chown -R 1000:1000 /home/node
ENV DISABLE_AUTOUPDATER=1
USER 1000:1000
RUN --network=none \
    --mount=type=bind,source=docker_images/agent/tests,target=/tmp/agent-image-tests \
    python3 /tmp/agent-image-tests/claude-tui-start.py \
 && python3 /tmp/agent-image-tests/claude-auth.py

RUN --network=none \
    --mount=type=bind,source=docker_images/agent/tests,target=/tmp/agent-image-tests \
    python3 /tmp/agent-image-tests/mcp-startup.py claude-code \
 && python3 /tmp/agent-image-tests/command-oom-score.py claude-code

RUN --network=none \
    --mount=type=bind,source=docker_images/agent/tests,target=/tmp/agent-image-tests \
    python3 /tmp/agent-image-tests/claude-background-agents.py \
 && python3 /tmp/agent-image-tests/claude-background-work.py

FROM agent-base AS agent-codex
USER root
RUN pnpm add --global @openai/codex@0.153.0 \
 && codex --version \
 && chown -R 1000:1000 /home/node
USER 1000:1000
RUN --network=none \
    --mount=type=bind,source=docker_images/agent/tests,target=/tmp/agent-image-tests \
    python3 /tmp/agent-image-tests/codex-failure.py

RUN --network=none \
    --mount=type=bind,source=docker_images/agent/tests,target=/tmp/agent-image-tests \
    python3 /tmp/agent-image-tests/mcp-startup.py codex \
 && python3 /tmp/agent-image-tests/command-oom-score.py codex

FROM agent-base AS agent-opencode
USER root
RUN pnpm add --global opencode-ai@1.18.23 \
 && OPENCODE_PACKAGE_DIR="$(pnpm list --global --json opencode-ai | jq -r '.[0].dependencies["opencode-ai"].path')" \
 && node "${OPENCODE_PACKAGE_DIR}/postinstall.mjs" \
 && opencode --version \
 && chown -R 1000:1000 /home/node
ENV OPENCODE_DISABLE_AUTOUPDATE=1
ENV OPENCODE_DISABLE_PROJECT_CONFIG=1
USER 1000:1000

RUN --network=none \
    --mount=type=bind,source=docker_images/agent/tests,target=/tmp/agent-image-tests \
    python3 /tmp/agent-image-tests/mcp-startup.py opencode \
 && python3 /tmp/agent-image-tests/command-oom-score.py opencode

FROM agent-base AS agent-hermes
USER root
# Hermes 0.19.0 pins vulnerable versions; override its transitive packages
# until upstream publishes a fixed release. The startup tests below exercise
# the resulting runtime, including gateway discovery.
RUN python3 -m venv /opt/hermes \
 && /opt/hermes/bin/pip install --no-cache-dir 'hermes-agent[mcp]==0.19.0' \
 && /opt/hermes/bin/pip install --no-cache-dir \
      Pillow==13.0.0 PyJWT==2.14.0 certifi==2026.10.19 \
      cryptography==50.0.0 mcp==1.30.0 starlette==1.3.1 \
      jaraco-context==6.1.0 wheel==0.46.2 \
 && HERMES_SITE_PACKAGES=$(/opt/hermes/bin/python -c 'import site; print(site.getsitepackages()[0])') \
 && printf '%s\n' docker > "${HERMES_SITE_PACKAGES}/.install_method" \
 && ln -s /opt/hermes/bin/hermes /usr/local/bin/hermes \
 && hermes --version \
 && chown -R 1000:1000 /home/node
RUN --network=none \
    --mount=type=bind,source=docker_images/agent/patches,target=/tmp/agent-image-patches \
    /opt/hermes/bin/python /tmp/agent-image-patches/hermes-tui-mcp-discovery.py
USER 1000:1000
RUN --network=none \
    --mount=type=bind,source=docker_images/agent/tests,target=/tmp/agent-image-tests \
    python3 /tmp/agent-image-tests/hermes-startup.py

RUN --network=none \
    --mount=type=bind,source=docker_images/agent/tests,target=/tmp/agent-image-tests \
    python3 /tmp/agent-image-tests/mcp-startup.py hermes \
 && python3 /tmp/agent-image-tests/command-oom-score.py hermes

FROM agent-base AS agent-openclaw
USER root
COPY docker_images/agent/openclaw /opt/agent-openclaw
# The image pins OpenClaw; skip its startup update checks and notices.
ENV OPENCLAW_NO_AUTO_UPDATE=1
# Beam (receiving shared sessions on a Gateway) is off by default and never
# enabled here. Its native helper, beam-clean, is built with a Go whose stdlib
# has known vulnerabilities, so the image does not ship it; Beam looks for it
# only when it is enabled. pnpm's store keeps its own copy of every installed
# file (node_modules holds hard links to it), so the store goes too.
RUN pnpm --dir /opt/agent-openclaw install --frozen-lockfile \
 && rm -r /opt/agent-openclaw/node_modules/openclaw/dist/extensions/beam/native \
 && rm -rf /usr/local/share/pnpm/store \
 && ln -s /opt/agent-openclaw/node_modules/.bin/openclaw /usr/local/bin/openclaw \
 && openclaw --version \
 && chown -R 1000:1000 /home/node
RUN --network=none \
    --mount=type=bind,source=docker_images/agent/patches,target=/tmp/agent-image-patches \
    --mount=type=bind,source=docker_images/agent/tests,target=/tmp/agent-image-tests \
    # npm 12.2.1 fixes its bundled brace-expansion, but still bundles undici 6.29.0.
    # Reuse the checksummed 6.29.1 copy already installed for the global npm CLI.
    npm_dir=/opt/agent-openclaw/node_modules/.pnpm/npm@12.2.1/node_modules/npm && \
    test "$(node -p "require('${npm_dir}/package.json').version")" = 12.2.1 && \
    test "$(node -p "require('/usr/local/lib/node_modules/npm/node_modules/undici/package.json').version")" = 6.29.1 && \
    rm -rf "${npm_dir}/node_modules/undici" && \
    cp -a /usr/local/lib/node_modules/npm/node_modules/undici "${npm_dir}/node_modules/undici" && \
    node /tmp/agent-image-tests/npm-http.cjs "${npm_dir}/node_modules/undici" && \
    python3 /tmp/agent-image-patches/openclaw-mcp-required.py
USER 1000:1000
RUN --network=none \
    --mount=type=bind,source=docker_images/agent/tests,target=/tmp/agent-image-tests \
    python3 /tmp/agent-image-tests/mcp-startup.py openclaw \
 && python3 /tmp/agent-image-tests/command-oom-score.py openclaw
