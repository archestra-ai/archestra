# The Agent Runtime egress sidecar: holds a run's credentials next to the agent
# container and adds them to requests it forwards to the platform and, as the
# agent's HTTPS proxy, to the hosts its third-party credentials belong to (see
# egress.mjs). Zero-dependency scripts on the hardened Node runtime, which has no
# shell: the platform delivers credentials with `write-bundle` over exec.

# The tests run in the build. The runtime stage copies the script from here, so
# an image cannot be built from a script whose tests fail.
FROM dhi.io/node:24.24.0-alpine3.23-dev@sha256:a840e950dcabd0fa0e4b7d85f24f37416c57ee2014d1349e3d4e3f1de5ec5867 AS test
WORKDIR /app
COPY egress.mjs mint.mjs ssh-agent.mjs egress.test.mjs proxy.test.mjs ssh-agent.test.mjs ./
RUN node --test egress.test.mjs proxy.test.mjs ssh-agent.test.mjs

FROM dhi.io/node:24.24.0-alpine3.23@sha256:e30f1262d232ea1ff92a0547e0cd2405b4283914e79c95a1e679478f7456b087
# Explicit world-readable mode: COPY keeps the build context's file mode, and
# the sidecar runs as uid 65532.
COPY --from=test --chmod=0444 /app/egress.mjs /app/mint.mjs /app/ssh-agent.mjs /app/

# Matches the container securityContext the platform sets (runAsNonRoot,
# readOnlyRootFilesystem; /var/run/archestra-egress/live and /ca are emptyDirs).
USER 65532:65532
ENV NODE_ENV=production

ENTRYPOINT ["node", "/app/egress.mjs"]
CMD ["serve"]
