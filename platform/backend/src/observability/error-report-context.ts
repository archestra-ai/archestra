import * as Sentry from "@sentry/node";
import config from "@/config";

/**
 * Say what the current request or task is working with, on every error it
 * reports from here on: the model in use, the MCP server called, the session.
 * Empty values are skipped. Values must be names and identifiers, never
 * content.
 *
 * Never throws: error reporting may be off, and context is not worth failing
 * a request for.
 */
export function tagErrorReports(
  tags: Record<string, string | null | undefined>,
): void {
  try {
    const scope = Sentry.getIsolationScope();
    for (const [name, value] of Object.entries(tags)) {
      if (value) scope.setTag(name, value);
    }
  } catch {
    // Error reporting is not available.
  }
}

/**
 * Say which installation and what kind of deployment every error report of
 * this process comes from, so that reports can be counted per installation
 * and compared between deployments.
 */
export function tagErrorReportsWithDeployment(params: {
  instanceId: string | null;
}): void {
  try {
    Sentry.getGlobalScope().setTags({
      ...(params.instanceId ? { instance_id: params.instanceId } : {}),
      process_type: config.processType,
      license: config.enterpriseFeatures.core ? "enterprise" : "community",
      install_method: config.orchestrator.kubernetes.helmReleaseName
        ? "helm"
        : "other",
      orchestrator:
        config.orchestrator.kubernetesEnabled === false ? "off" : "kubernetes",
    });
  } catch {
    // Error reporting is not available.
  }
}
