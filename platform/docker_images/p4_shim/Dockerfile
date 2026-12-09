# The p4 shim: a minimal in-cluster HTTP proxy that executes an allowlisted
# set of Perforce CLI commands for the knowledge-base permission-sync feature.
#
# The image deliberately does NOT contain the proprietary `p4` binary: the
# platform backend downloads it (pinned version, checksum-verified) and pushes
# it to the running pod over the in-cluster provisioning endpoint, so nothing
# Archestra publishes redistributes Perforce software and the pod's egress can
# stay pinned to the customer's Perforce server alone.
#
# The official `p4` binary needs glibc, so this image uses Debian 13.
# The published image needs only Node, glibc and tini. Keep apt and the shell
# in a throwaway stage, then copy the process reaper into the runtime image.
FROM dhi.io/debian-base:trixie-debian13-dev@sha256:c0157ccf600227f3f7dd2e58136f4b924f32292773284d13496913ca43fd3258 AS tini-build
RUN apt-get update && apt-get install -y --no-install-recommends tini

FROM dhi.io/node:24.22.3-debian13@sha256:873f89d5345578fe721ce9329924aea5e76028930eb18fa9cd59d036468fc693 AS runtime

# The runtime has no apt, and its OpenSSL libraries trail DHI's mirror. Unpack
# the mirror's libssl3t64 and openssl-provider-legacy here and replace their
# entries in a copy of the runtime's dpkg database, so scanners see the build
# that ships. The floor fails the build if the mirror still serves an old one.
FROM tini-build AS openssl
ARG OPENSSL_MIN_VERSION=3.5.10-1~deb13u1+dhi0
COPY --from=runtime /var/lib/dpkg /openssl/var/lib/dpkg
RUN mkdir -p /tmp/openssl-debs && cd /tmp/openssl-debs \
 && apt-get update \
 && apt-get download libssl3t64 openssl-provider-legacy \
 && db=/openssl/var/lib/dpkg \
 && for deb in *.deb; do \
      package=$(dpkg-deb -f "$deb" Package); \
      dpkg --compare-versions "$(dpkg-deb -f "$deb" Version)" ge "$OPENSSL_MIN_VERSION" || exit 1; \
      dpkg-deb -x "$deb" /openssl; \
      dpkg-deb -e "$deb" "control-$package"; \
      dpkg-deb -f "$deb" > "$db/status.d/$package"; \
      cp "control-$package/md5sums" "$db/info/$package.md5sums"; \
      dpkg-deb -c "$deb" | awk '{ sub(/^\./, "", $6); print ($6 == "/" ? "/." : $6) }' | sed 's:/$::' > "$db/info/$package.list"; \
      awk -v RS= -v ORS='\n\n' -v p="Package: $package" 'index($0, p "\n") != 1' "$db/status" > "$db/status.new"; \
      dpkg-deb -f "$deb" | sed '1a Status: install ok installed' >> "$db/status.new"; \
      printf '\n' >> "$db/status.new"; \
      mv "$db/status.new" "$db/status"; \
    done \
 && rm -rf /tmp/openssl-debs /var/lib/apt/lists/*

FROM runtime
COPY --from=tini-build /usr/bin/tini /usr/bin/tini
COPY --from=openssl /openssl/ /

# Explicit world-readable mode: COPY preserves the build context's file mode,
# and the server runs as uid 65534.
COPY --chmod=0444 server.mjs /app/server.mjs

# Matches the pod securityContext (runAsNonRoot 65534, readOnlyRootFilesystem;
# /work is an emptyDir mounted by the runtime manager).
USER 65534:65534
ENV NODE_ENV=production
EXPOSE 8080

ENTRYPOINT ["/usr/bin/tini", "--", "node", "/app/server.mjs"]
