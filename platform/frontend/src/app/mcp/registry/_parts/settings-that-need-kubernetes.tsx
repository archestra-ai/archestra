"use client";

import type { UseFormReturn } from "react-hook-form";
import { useResetDeploymentYaml } from "@/lib/mcp/internal-mcp-catalog.query";
import type { McpCatalogFormValues } from "./mcp-catalog-form.types";
import { NeedsKubernetesNotice } from "./needs-kubernetes-notice";

/**
 * What a self-hosted server has saved, or was imported with, that Docker
 * cannot apply. The form has no controls for these there.
 */
export function SettingsThatNeedKubernetes({
  form,
  hasUnsavedEdits,
  catalogId,
  hasDeploymentYaml,
}: {
  form: UseFormReturn<McpCatalogFormValues>;
  /** Anywhere in the form, labels included. */
  hasUnsavedEdits: boolean;
  /** Omitted while the server is created. */
  catalogId: string | undefined;
  hasDeploymentYaml: boolean;
}) {
  const resetYaml = useResetDeploymentYaml();
  const [serviceAccount, envFrom = [], pullSecrets = []] = form.watch([
    "localConfig.serviceAccount",
    "localConfig.envFrom",
    "localConfig.imagePullSecrets",
  ]);
  const edited = { shouldDirty: true };
  const isExisting = ({ source }: { source: string }) => source === "existing";

  return (
    <>
      {/* Saves at once and reloads the form, which drops unsaved edits. */}
      {hasDeploymentYaml && catalogId && (
        <NeedsKubernetesNotice
          setting="Custom deployment YAML"
          onRemove={() => resetYaml.mutate(catalogId)}
          disabled={resetYaml.isPending || hasUnsavedEdits}
          hint={
            hasUnsavedEdits
              ? "Save your other changes to remove it."
              : undefined
          }
        />
      )}
      {serviceAccount && serviceAccount !== "default" && (
        <NeedsKubernetesNotice
          setting={`Service account ${serviceAccount}`}
          onRemove={() =>
            form.setValue("localConfig.serviceAccount", "", edited)
          }
        />
      )}
      {envFrom.length > 0 && (
        <NeedsKubernetesNotice
          setting={`Variables from ${envFrom.map(({ name }) => name).join(", ")}`}
          onRemove={() => form.setValue("localConfig.envFrom", [], edited)}
        />
      )}
      {pullSecrets.some(isExisting) && (
        <NeedsKubernetesNotice
          setting="Existing image pull secrets"
          onRemove={() =>
            form.setValue(
              "localConfig.imagePullSecrets",
              pullSecrets.filter((secret) => !isExisting(secret)),
              edited,
            )
          }
        />
      )}
    </>
  );
}
