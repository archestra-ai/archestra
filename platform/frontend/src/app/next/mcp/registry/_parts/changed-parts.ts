import isEqual from "lodash-es/isEqual";
import type { McpCatalogFormValues } from "@/app/mcp/registry/_parts/mcp-catalog-form.types";

/**
 * The page's own names for what differs from the saved server, in page order.
 * Compares values rather than reading the form's dirty flags: those count an
 * empty object where nothing was saved as an edit, and miss a removed row.
 */
export function changedParts({
  saved,
  values,
  labelsChanged,
}: {
  saved: Partial<McpCatalogFormValues>;
  values: McpCatalogFormValues;
  labelsChanged: boolean;
}): string[] {
  const before = partsOf(saved);
  const after = partsOf(values);
  const names = Object.keys(after).filter(
    (name) => !isEqual(withoutEmpty(before[name]), withoutEmpty(after[name])),
  );
  return labelsChanged ? [...names, "Labels"] : names;
}

// ===

function partsOf(
  values: Partial<McpCatalogFormValues>,
): Record<string, unknown> {
  const { environment, envFrom, imagePullSecrets, runtimeTier, ...container } =
    values.localConfig ?? {};
  return {
    Name: values.name,
    Icon: values.icon,
    Description: values.description,
    [values.serverType === "local" ? "Deployment" : "Connection"]: {
      container,
      serverUrl: values.serverUrl,
      desktopConfig: values.desktopConfig,
      authMethod: values.authMethod,
      includeBearerPrefix: values.includeBearerPrefix,
      authHeaderName: values.authHeaderName,
      oauthConfig: values.oauthConfig,
      enterpriseManagedConfig: values.enterpriseManagedConfig,
      awsIamConfig: values.awsIamConfig,
      workloadGrantConfig: values.workloadGrantConfig,
    },
    "Environment variables": { environment, envFrom },
    Headers: values.additionalHeaders,
    "Private registries": imagePullSecrets,
    Resources: runtimeTier,
    Environment: [values.environmentId, values.sharedEnvironmentIds],
  };
}

/** Drops what means "not set" at any depth, so two ways to say it match. */
function withoutEmpty(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.length > 0 ? value.map(withoutEmpty) : undefined;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value)
      .map(([key, child]) => [key, withoutEmpty(child)] as const)
      .filter(([, child]) => child !== undefined);
    return entries.length > 0 ? Object.fromEntries(entries) : undefined;
  }
  return value === null || value === "" || value === false ? undefined : value;
}
