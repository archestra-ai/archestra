# sandbox-base: the baked execution base for the Dagger code sandbox.
#
# Mirrors what `sandbox-core/src/backends/dagger.rs` `build_warm_base()` builds at
# run time, so a restricted engine never has to apt/uv over the network. The apt
# set, python deps, venv path, and provenance marker are kept in sync with the
# DEFAULT_* constants there by `check:sandbox-base` in CI. The base image is
# digest-pinned and the python deps come from a committed, hashed
# `requirements.lock` (regenerate with `make update-lockfile` after editing
# pyproject.toml); the apt toolbelt is not version-pinned, so it floats with the
# Debian mirror.
# TODO: move to python 3.15 (lazy imports) once ML wheels such as torch and
# onnxruntime ship cp315 on PyPI.
FROM dhi.io/node:24.24.0-1-debian13@sha256:1358b5eba9e6a28d22b27370b7c32ca2a8f5fe83879445978801405a5616d9dd AS node-runtime

FROM ghcr.io/astral-sh/uv:0.13.8-python3.14-trixie-slim@sha256:81a1340fea1e72ad4a8e9a016128b0c61041cf182ea49fd788023e52842bc147 AS uv-bin

# Held at this digest: the tag's later build (sha256:7bf1aa8d…) ships apt
# 3.0.4+deb13u0+dhi0, which the release scan fails on (CVE-2026-109518).
FROM dhi.io/python:3.14.11-0-debian13-dev@sha256:2d7d46645faf564051fb39c5cdff3b190157895c284e49b6f3ebe9af031d36eb
# refresh-os-packages.yml moves this date every week. A new value changes the
# cache key of every RUN below, so the package installs resolve against the
# distribution's current index instead of a cached layer's old versions.
ARG OS_PACKAGES_REFRESHED=2026-12-25
COPY --from=uv-bin /usr/local/bin/uv /usr/local/bin/uv
COPY --from=uv-bin /usr/local/bin/uvx /usr/local/bin/uvx
RUN ln -s /usr/bin/python3 /usr/local/bin/python3

# root setup: toolbelt + sandbox dirs + ownership + the pip->uv shim (so the
# model is never tempted to `pip install` into a location the venv won't see).
# libbrotli1 is listed so apt upgrades the copy the base image ships: Debian's
# nodejs and curl decode Brotli through it. The floor fails the build if the
# CVE-2026-111497 fix is missing. zlib1g is listed for the same reason: the base
# ships it, and the floor fails the build without the CVE-2026-85091 and
# CVE-2026-76844 fix. libc6 and libc-bin are listed for the same reason: the
# base's glibc build predates Debian's CVE-2026-5435 and CVE-2026-19499 fix
# (2.41-12+deb13u6). libssl3t64, openssl and openssl-provider-legacy are listed
# for the same reason: the base ships 3.5.9-1~deb13u1+dhi2, and the floor fails
# the build without Debian's CVE-2026-84786, CVE-2026-107493 and CVE-2026-107496
# fix in DHI's build of 3.5.10-1~deb13u1 (3.5.10-1~deb13u1+dhi0).
# Upgrade inherited apt packages too; CVE-2026-109518 is fixed in 3.0.4.
# The base ships perl +dhi5 (CVE-2026-151128, CVE-2026-151129), krb5 +dhi1
# (CVE-2026-144713, CVE-2026-144714) and git's liberror-perl +dhi1
# (CVE-2026-119252), and sqlite3 +dhi8: upgrade every installed binary of those
# source packages, and the floors fail the build without DHI's fixed builds.
RUN apt-get update -qq \
 && apt-get install -y --no-install-recommends \
      apt libapt-pkg7.0 bash coreutils curl git jq ca-certificates build-essential nodejs npm libbrotli1 zlib1g libc6 libc-bin gzip unzip zip \
      libssl3t64 openssl openssl-provider-legacy \
 && apt-get install -y --no-install-recommends --only-upgrade \
      $(dpkg-query -W -f='${binary:Package} ${source:Package}\n' | awk '$2 == "perl" || $2 == "krb5" || $2 == "liberror-perl" || $2 == "sqlite3" { print $1 }') \
 && for package in apt libapt-pkg7.0; do \
      dpkg --compare-versions "$(dpkg-query -W -f='${Version}' "$package")" ge 3.0.4 || exit 1; \
    done \
 && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libbrotli1)" ge 1.1.0-2+deb13u1 \
 && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' zlib1g)" ge 1:1.3.dfsg+really1.3.1-1+deb13u1 \
 && for package in libc6 libc-bin; do \
      dpkg --compare-versions "$(dpkg-query -W -f='${Version}' "$package")" ge 2.41-12+deb13u6 || exit 1; \
    done \
 && for package in libssl3t64 openssl openssl-provider-legacy; do \
      dpkg --compare-versions "$(dpkg-query -W -f='${Version}' "$package")" ge 3.5.10-1~deb13u1+dhi0 || exit 1; \
    done \
 && dpkg-query -W -f='${source:Package} ${Version}\n' | awk '$1 == "perl" || $1 == "krb5" || $1 == "liberror-perl" || $1 == "sqlite3"' | sort -u > /tmp/base-versions \
 && grep -q '^perl ' /tmp/base-versions && grep -q '^krb5 ' /tmp/base-versions && grep -q '^sqlite3 ' /tmp/base-versions \
 && while read -r source version; do \
      case "$source" in \
        perl) floor='5.40.1-6+deb13u1+dhi6' ;; \
        krb5) floor='1.21.3-5+deb13u2+dhi2' ;; \
        sqlite3) floor='3.46.1-7+deb13u2+dhi9' ;; \
        *) floor='0.17030-1+deb13u0+dhi2' ;; \
      esac; \
      dpkg --compare-versions "$version" ge "$floor" || exit 1; \
    done < /tmp/base-versions \
 && rm /tmp/base-versions \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /home/sandbox /skills \
 && chown -R 1000:1000 /home/sandbox /skills \
 && rm -f /usr/local/bin/pip /usr/local/bin/pip3 /usr/local/bin/pip3.14 \
 && printf '%s\n' '#!/bin/sh' 'echo "error: pip is disabled in this sandbox. Use \"uv add --project /home/sandbox <pkg>\" instead." >&2' 'exit 1' > /usr/local/bin/pip \
 && chmod +x /usr/local/bin/pip \
 && ln -s pip /usr/local/bin/pip3 \
 && ln -s pip /usr/local/bin/pip3.14 \
 && python3 -c "import compileall, sysconfig; compileall.compile_dir(sysconfig.get_path('stdlib'), quiet=2, workers=4)"

# Debian's Node/npm packages retain a separate, vulnerable JavaScript dependency
# tree even after npm itself is upgraded. Replace that distribution completely,
# preserving Node/npm with the upstream runtime and a mature, bundled npm.
# pip is deliberately disabled above: remove its unused vendored libraries and
# ensurepip wheel too, while keeping uv as the project's package installer.
# The base keeps its own record of each package in /var/lib/dpkg/status.d,
# which dpkg never updates: drop the records of packages apt upgraded or
# removed above, or scanners report the base's old builds as still installed.
RUN apt-get purge -y --auto-remove nodejs npm \
 && rm -rf /usr/local/lib/python3.14/site-packages/pip \
      /usr/local/lib/python3.14/site-packages/pip-*.dist-info \
      /usr/lib/python3/dist-packages/pip \
      /usr/lib/python3/dist-packages/pip-*.dist-info \
      /usr/local/lib/python3.14/ensurepip \
      /usr/lib/python3.14/ensurepip \
 && for record in /var/lib/dpkg/status.d/*; do \
      package=$(sed -n 's/^Package: //p' "$record" | head -n 1); \
      [ -n "$package" ] || continue; \
      version=$(sed -n 's/^Version: //p' "$record" | head -n 1); \
      [ "$(dpkg-query -W -f='${Version}' "$package" 2>/dev/null)" = "$version" ] || rm -f "$record"; \
    done

COPY --from=node-runtime /usr/bin/node /usr/local/bin/node

# These archives are unpacked without executing package lifecycle scripts.
# npm 11.21.1 includes the fixed tar/brace-expansion/pacote dependencies, but
# its separately vendored Undici still needs the CVE-2026-109869 repair.
RUN curl -fsSL https://registry.npmjs.org/npm/-/npm-11.21.1.tgz -o /tmp/npm.tgz \
 && echo 'dd77c48eb845f4856c2cdba347cfb52bd877a2655a1ea48ff0c4796e3df9dd7b  /tmp/npm.tgz' | sha256sum -c - \
 && mkdir -p /usr/local/lib/node_modules/npm \
 && tar -xzf /tmp/npm.tgz --strip-components=1 -C /usr/local/lib/node_modules/npm \
 && curl -fsSL https://registry.npmjs.org/undici/-/undici-6.29.1.tgz -o /tmp/undici.tgz \
 && echo '29c4b8e0b2d86cb8795571c1959012ce057a14ecfd34858335f47c31e770a04f  /tmp/undici.tgz' | sha256sum -c - \
 && rm -rf /usr/local/lib/node_modules/npm/node_modules/undici \
 && mkdir -p /usr/local/lib/node_modules/npm/node_modules/undici \
 && tar -xzf /tmp/undici.tgz --strip-components=1 -C /usr/local/lib/node_modules/npm/node_modules/undici \
 && ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && rm /tmp/npm.tgz /tmp/undici.tgz \
 && node --version && npm --version

# Provenance marker: a running sandbox can `cat` this to confirm it is on the
# baked base (the runtime-built fallback base does not write this file).
RUN printf 'archestra sandbox base: prebuilt/baked image\n' > /etc/archestra-sandbox-base \
 && chmod 0444 /etc/archestra-sandbox-base

USER 1000:1000
ENV HOME=/home/sandbox \
    VIRTUAL_ENV=/home/sandbox/.venv \
    PATH=/home/sandbox/.venv/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
WORKDIR /home/sandbox

# user setup: the uv project + venv, with the default deps installed from the
# committed, hashed lockfile — reproducible, no floating resolution at build time.
# The pyproject stays in the image so a runtime `uv add` can extend the project.
COPY --chown=1000:1000 pyproject.toml requirements.lock /home/sandbox/
RUN uv venv --python python3 /home/sandbox/.venv \
 && uv pip sync --require-hashes --compile-bytecode requirements.lock

# Exercise the actual image toolchain without external network access.
RUN --network=none \
    --mount=type=bind,source=tests,target=/tmp/sandbox-base-tests \
    python3 /tmp/sandbox-base-tests/runtime.py
