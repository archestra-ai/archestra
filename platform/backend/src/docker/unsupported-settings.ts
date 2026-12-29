import type { InternalMcpCatalog, NetworkPolicy } from "@/types";

/**
 * Names everything a server's settings ask for that Docker cannot do, one
 * sentence each. A setting is never dropped silently: the server would run
 * without something its owner relies on.
 */
export function findUnsupportedDockerSettings({
  catalogItem,
  placement,
  networkPolicy,
  hasHostBoundCredentials,
}: {
  catalogItem: Pick<InternalMcpCatalog, "deploymentSpecYaml" | "localConfig">;
  /** Of the item's environment, or the organization's defaults. */
  placement: { namespace?: string | null; nodePool?: string | null };
  networkPolicy: Pick<NetworkPolicy, "egressMode"> | null | undefined;
  /** Credentials for named hosts, and SSH keys, never enter the container. */
  hasHostBoundCredentials: boolean;
}): string[] {
  const { deploymentSpecYaml, localConfig } = catalogItem;
  const found: Array<[boolean, string]> = [
    [
      Boolean(deploymentSpecYaml?.trim()),
      "A custom deployment YAML needs Kubernetes. Remove it.",
    ],
    [
      hasServiceAccount(localConfig?.serviceAccount),
      `The service account "${localConfig?.serviceAccount}" needs Kubernetes. Remove it.`,
    ],
    [
      Boolean(localConfig?.envFrom?.length),
      "Environment variables from existing Secrets and ConfigMaps need Kubernetes. Remove them and add the variables here.",
    ],
    [
      Boolean(
        localConfig?.imagePullSecrets?.some(
          ({ source }) => source === "existing",
        ),
      ),
      "Existing image pull secrets need Kubernetes. Enter the registry's username and password instead.",
    ],
    [localConfig?.nodePort != null, "A node port needs Kubernetes. Remove it."],
    [
      Boolean(placement.namespace),
      `The environment's namespace "${placement.namespace}" needs Kubernetes. Remove it from the environment.`,
    ],
    [
      Boolean(placement.nodePool),
      `The environment's node pool "${placement.nodePool}" needs Kubernetes. Remove it from the environment.`,
    ],
    [
      networkPolicy?.egressMode === "restricted",
      "Limiting egress to chosen domains or addresses needs Kubernetes. Set egress to unrestricted or off.",
    ],
    [
      hasHostBoundCredentials,
      "Saved credentials limited to certain hosts, and SSH keys, need Kubernetes. Use a credential without hosts.",
    ],
  ];
  return found.filter(([isSet]) => isSet).map(([, message]) => message);
}

/** Every namespace has this one, so it asks for nothing. */
function hasServiceAccount(name: string | undefined): boolean {
  return Boolean(name?.trim()) && name?.trim() !== "default";
}
