# The p4 shim: a minimal in-cluster HTTP proxy that executes an allowlisted
# set of Perforce CLI commands for the knowledge-base permission-sync feature.
#
# The image deliberately does NOT contain the proprietary `p4` binary: the
# platform backend downloads it (pinned version, checksum-verified) and pushes
# it to the running pod over the in-cluster provisioning endpoint, so nothing
# Archestra publishes redistributes Perforce software and the pod's egress can
# stay pinned to the customer's Perforce server alone.
#
# Debian (glibc) base — not Alpine like the platform's other images — because
# the official `p4` binary is glibc-linked and does not run on musl.
FROM node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8

RUN apt-get update \
  && apt-get install -y --no-install-recommends apt libapt-pkg6.0 tini libpcre2-8-0 perl-base zlib1g \
    libpam0g libpam-modules libpam-modules-bin libpam-runtime login passwd libc6 libc-bin \
    util-linux util-linux-extra bsdutils mount libblkid1 libmount1 libsmartcols1 libuuid1 \
  # CVE-2026-109518: upgrade the package manager inherited from the base image.
  && for package in apt libapt-pkg6.0; do \
    dpkg --compare-versions "$(dpkg-query -W -f='${Version}' "$package")" ge 2.6.2 || exit 1; \
  done \
  # CVE-2026-86145 and CVE-2026-103111: reject a repository snapshot that
  # predates the pcre2 fixes.
  && dpkg --compare-versions \
    "$(dpkg-query --show --showformat='${Version}' libpcre2-8-0)" \
    ge 10.42-1+deb12u2 \
  # CVE-2026-8376, CVE-2026-42496, CVE-2026-13221, CVE-2026-12087,
  # CVE-2026-57432, CVE-2026-48959, CVE-2026-42497, CVE-2026-48962: perl fixes.
  && dpkg --compare-versions \
    "$(dpkg-query --show --showformat='${Version}' perl-base)" \
    ge 5.36.0-7+deb12u4 \
  # Reject a repository snapshot that predates the PAM update.
  && for package in libpam0g libpam-modules libpam-modules-bin libpam-runtime; do \
    dpkg --compare-versions "$(dpkg-query -W -f='${Version}' "$package")" ge 1.5.2-6+deb12u3 || exit 1; \
  done \
  # Reject a repository snapshot that predates the shadow (login, passwd) update.
  && for package in login passwd; do \
    dpkg --compare-versions "$(dpkg-query -W -f='${Version}' "$package")" ge 1:4.13.1+dfsg1-0+deb12u1 || exit 1; \
  done \
  # Reject a repository snapshot that predates the zlib update.
  && dpkg --compare-versions \
    "$(dpkg-query --show --showformat='${Version}' zlib1g)" \
    ge 1:1.2.13.dfsg-1+deb12u1 \
  # CVE-2026-136270: reject a repository snapshot that predates the glibc fix.
  && for package in libc6 libc-bin; do \
    dpkg --compare-versions "$(dpkg-query -W -f='${Version}' "$package")" ge 2.36-9+deb12u15 || exit 1; \
  done \
  # CVE-2026-53613 and CVE-2026-53615: reject a repository snapshot that
  # predates the util-linux fixes. bsdutils carries an epoch.
  && for package in util-linux util-linux-extra mount libblkid1 libmount1 libsmartcols1 libuuid1; do \
    dpkg --compare-versions "$(dpkg-query -W -f='${Version}' "$package")" ge 2.38.1-5+deb12u4 || exit 1; \
  done \
  && dpkg --compare-versions \
    "$(dpkg-query --show --showformat='${Version}' bsdutils)" \
    ge 1:2.38.1-5+deb12u4 \
  && rm -rf /var/lib/apt/lists/*

# The entrypoint is `node /app/server.mjs`, server.mjs imports nothing outside
# Node's standard library, and no package is ever installed here or at runtime —
# so npm and corepack are dead weight. Not harmless dead weight: npm's own
# bundled tree (tar, brace-expansion, ip-address, undici) is where every CVE
# this image has been flagged for lives, and the sibling MCP image has to patch
# those packages by hand release after release because it genuinely needs npm.
# Deleting them removes the vulnerable code instead of tracking its versions,
# and leaves less for anyone who reaches a pod holding a tenant's Perforce
# credentials to work with.
RUN rm -rf /usr/local/lib/node_modules/npm \
  /usr/local/lib/node_modules/corepack \
  /usr/local/bin/npm \
  /usr/local/bin/npx \
  /usr/local/bin/corepack

# Explicit world-readable mode: COPY preserves the build context's file mode,
# and the server runs as uid 65534.
COPY server.mjs /app/server.mjs
RUN chmod 0444 /app/server.mjs

# Matches the pod securityContext (runAsNonRoot 65534, readOnlyRootFilesystem;
# /work is an emptyDir mounted by the runtime manager).
USER 65534:65534
ENV NODE_ENV=production
EXPOSE 8080

ENTRYPOINT ["/usr/bin/tini", "--", "node", "/app/server.mjs"]
