import { DocsPage } from "@archestra/shared";
import { Info } from "lucide-react";
import { ExternalDocsLink } from "@/components/external-docs-link";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { InlineNoticeDetails } from "@/components/ui/inline-notice-details";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import { getFrontendDocsUrl } from "@/lib/docs/docs";
import { useK8sCapabilities } from "@/lib/environment.query";
import { useAppName } from "@/lib/hooks/use-app-name";

/**
 * Shared runtime availability notice for the agent catalog and settings.
 *
 * Agent Runtime can be unavailable for two different reasons, and each has
 * its own fix. With Kubernetes connected, the Agent Sandbox controller is
 * missing: install it. Without Kubernetes at all there is no cluster to
 * install anything into, so the notice says that instead, and links to
 * connecting one.
 */
export function AgentRuntimeUnavailableNotice({
  className,
}: {
  className?: string;
}) {
  const appName = useAppName();
  // Capability inspection requires environment:update.
  const { data: canInspectCluster } = useHasPermissions({
    environment: ["update"],
  });
  const { data: capabilities } = useK8sCapabilities(canInspectCluster === true);
  const missingResources = capabilities?.agentSandbox?.missingResources ?? [];
  const noKubernetes =
    useFeature("orchestratorK8sRuntime") === false &&
    missingResources.length === 0;
  const setupDocsUrl = getFrontendDocsUrl(
    `${DocsPage.PlatformAgentRuntime}/setup`,
    "cluster-prerequisites",
  );
  const diagnostics = missingResources.length
    ? `Missing API resources:\n${missingResources.join("\n")}`
    : capabilities?.agentSandbox?.message;

  return (
    <InlineNotice variant="info" mobileLayout="stacked" className={className}>
      <Info />
      <InlineNoticeText>
        <span className="font-medium">
          {noKubernetes
            ? "Agent Runtime is unavailable."
            : "Some agent options are unavailable."}
        </span>{" "}
        <span>
          {noKubernetes
            ? canInspectCluster
              ? `${appName} is not connected to a Kubernetes cluster.`
              : `Ask an administrator to connect ${appName} to a Kubernetes cluster.`
            : canInspectCluster
              ? "The Agent Sandbox controller is not installed."
              : "Ask an administrator to install the Agent Sandbox controller."}
        </span>
      </InlineNoticeText>
      {canInspectCluster && (
        <span className="ml-auto" data-slot="inline-notice-action">
          <ExternalDocsLink
            href={setupDocsUrl}
            className="underline underline-offset-2"
          >
            {noKubernetes ? "Set up Kubernetes" : "Install controller"}
          </ExternalDocsLink>
        </span>
      )}
      {canInspectCluster && diagnostics && (
        <InlineNoticeDetails expandOnMobile>{diagnostics}</InlineNoticeDetails>
      )}
    </InlineNotice>
  );
}
