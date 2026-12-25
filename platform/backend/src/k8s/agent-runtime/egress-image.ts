import { readFileSync } from "node:fs";
import config from "@/config";
import logger from "@/logging";
import type { AgentRunEgress } from "@/services/agent-runtime/backends/types";

/** The credential sidecar every new run Pod gets, and the platform address it forwards to. */
export function resolveAgentRunEgress(): AgentRunEgress {
  const ca = platformExtraCa();
  return {
    image: config.agentRuntime.egressImage,
    upstream: config.agentRuntime.platformBaseUrl.replace(/\/+$/, ""),
    ...(ca ? { ca } : {}),
  };
}

let extraCa: { value: string | undefined } | undefined;

/**
 * The certificates in NODE_EXTRA_CA_CERTS, which the platform trusts for a
 * GitHub Enterprise or GitLab server with a private CA, or behind a
 * TLS-inspecting proxy: the sidecar must reach the same hosts. Read once,
 * as Node reads it at start.
 */
function platformExtraCa(): string | undefined {
  if (extraCa) return extraCa.value;
  const file = process.env.NODE_EXTRA_CA_CERTS?.trim();
  let value: string | undefined;
  if (file) {
    try {
      const certificates = readFileSync(file, "utf8").match(
        /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g,
      );
      value = certificates?.join("\n");
    } catch (error) {
      // Node itself starts with a warning when this file cannot be read.
      logger.warn(
        { err: error, file },
        "NODE_EXTRA_CA_CERTS could not be read; egress sidecars trust only public roots",
      );
    }
  }
  extraCa = { value };
  return value;
}
