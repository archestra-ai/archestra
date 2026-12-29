import type { InternalMcpCatalog, NetworkPolicy } from "@/types";

/**
 * Names everything a server's settings ask for that Docker cannot do, one
 * sentence each. A setting is never dropped silently: the server would run
 * without something its owner relies on.
 */
export function findUnsupportedServerSettings({
  deploymentSpecYaml,
  localConfig,
  hasHostBoundCredentials,
}: Pick<InternalMcpCatalog, "deploymentSpecYaml" | "localConfig"> & {
  /** Credentials for named hosts, and SSH keys, never enter the container. */
  hasHostBoundCredentials: boolean;
}): string[] {
  return messagesOf([
    [
      Boolean(deploymentSpecYaml?.trim()),
      "A custom deployment YAML needs Kubernetes. Remove it.",
    ],
    [
      hasServiceAccount(localConfig?.serviceAccount),
      `The service account "${localConfig?.serviceAccount}" needs Kubernetes. Remove it.`,
    ],
    // One message per entry, so that adding a second one is noticed.
    ...(localConfig?.envFrom ?? []).map(({ type, name }): [boolean, string] => [
      true,
      `Environment variables from the ${type === "secret" ? "Secret" : "ConfigMap"} "${name}" need Kubernetes. Remove it and add the variables here.`,
    ]),
    ...(localConfig?.imagePullSecrets ?? []).map(
      (secret): [boolean, string] => [
        secret.source === "existing",
        `The image pull secret "${secret.source === "existing" ? secret.name : ""}" needs Kubernetes. Enter the registry's username and password instead.`,
      ],
    ),
    [localConfig?.nodePort != null, "A node port needs Kubernetes. Remove it."],
    [
      hasHostBoundCredentials,
      "Saved credentials limited to certain hosts, and SSH keys, need Kubernetes. Use a credential without hosts.",
    ],
  ]);
}

/** The same for the server's environment, or the organization's defaults. */
export function findUnsupportedEnvironmentSettings({
  namespace,
  nodePool,
  networkPolicy,
}: {
  namespace?: string | null;
  nodePool?: string | null;
  networkPolicy?: Pick<NetworkPolicy, "egressMode"> | null;
}): string[] {
  return messagesOf([
    [
      Boolean(namespace),
      `The environment's namespace "${namespace}" needs Kubernetes. Remove it from the environment.`,
    ],
    [
      Boolean(nodePool),
      `The environment's node pool "${nodePool}" needs Kubernetes. Remove it from the environment.`,
    ],
    [
      networkPolicy?.egressMode === "restricted",
      "Limiting egress to chosen domains or addresses needs Kubernetes. Set egress to unrestricted or off.",
    ],
  ]);
}

// =============================================================================
// Internal helpers
// =============================================================================

function messagesOf(settings: Array<[boolean, string]>): string[] {
  return settings.filter(([isSet]) => isSet).map(([, message]) => message);
}

/** Every namespace has this one, so it asks for nothing. */
function hasServiceAccount(name: string | undefined): boolean {
  return Boolean(name?.trim()) && name?.trim() !== "default";
}
