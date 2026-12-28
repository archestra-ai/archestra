// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.

import { createHash } from "node:crypto";
import { followAgentCatalogImage } from "@archestra/shared";
import config from "@/config";
import { enterpriseTier } from "@/enterprise-tier";
import { findNodePlacement } from "@/k8s/environment-node-placement";
import { buildPrepullDaemonSet } from "@/k8s/mcp-server-runtime/image-prepuller.ee";
import { resolveRuntimeOwnerReferences } from "@/k8s/mcp-server-runtime/runtime-owner";
import {
  createK8sClients,
  isK8sConflictError,
  loadKubeConfig,
} from "@/k8s/shared";
import logger from "@/logging";
import { AgentModel, OrganizationModel } from "@/models";
import { resolveAgentRunEgress } from "./egress-image";
import { usesFloatingAgentImageTag } from "./image-pull-policy";
import { agentSandboxApi } from "./sandbox-api";

/** Warm the popular catalog at boot, without blocking server readiness.
 * DaemonSets also cover nodes added after startup. Kubelet skips cached images. */
class AgentImagePrefetcher {
  private timer: NodeJS.Timeout | undefined;
  private clients: ReturnType<typeof createK8sClients> | undefined;
  private inFlight = false;

  start(): void {
    if (this.timer) return;
    void this.reconcile();
    this.timer = setInterval(() => void this.reconcile(), 60_000);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  async reconcile(): Promise<void> {
    if (
      this.inFlight ||
      !agentSandboxApi.isInstalled ||
      !enterpriseTier.isCoreActive()
    )
      return;
    this.inFlight = true;
    try {
      this.clients ??= this.createClients();
      const { appsApi, coreApi, rbacApi, namespace } = this.clients;
      const release =
        config.orchestrator.kubernetes.helmReleaseName || "archestra";
      const labels = {
        "app.kubernetes.io/managed-by": "archestra",
        "app.kubernetes.io/component": "agent-image-prefetch",
        "app.kubernetes.io/instance": release,
      };
      const labelSelector = Object.entries(labels)
        .map(([key, value]) => `${key}=${value}`)
        .join(",");
      const [existing, account, ownerReferences] = await Promise.all([
        appsApi.listNamespacedDaemonSet({ namespace, labelSelector }),
        coreApi.readNamespacedServiceAccount({ namespace, name: "default" }),
        resolveRuntimeOwnerReferences(rbacApi, namespace),
      ]);
      const settings = config.orchestrator.mcpImagePrepull;
      const pullSecretNames = [
        ...new Set([
          ...(account.imagePullSecrets ?? []).flatMap(({ name }) =>
            name ? [name] : [],
          ),
          ...settings.bootstrapImagePullSecrets,
        ]),
      ].sort();
      const names = new Set<string>();
      // One DaemonSet per image: an unavailable image must not block its peers.
      // Disabled, nothing is desired, so the loop below removes the
      // DaemonSets an earlier run created.
      const images = await prefetchedImages();
      const nodeSelectors = images.size ? await prefetchNodeSelectors() : [];
      const targets = [...images].flatMap((image) =>
        nodeSelectors.map((nodeSelector) => ({ image, nodeSelector })),
      );
      for (const { image, nodeSelector } of targets) {
        const selectorKey = Object.keys(nodeSelector).length
          ? `:${JSON.stringify(Object.entries(nodeSelector).sort())}`
          : "";
        const name = `${release.slice(0, 30).replace(/-$/, "")}-agent-image-${hash(`${release}:${image}${selectorKey}`).slice(0, 12)}`;
        names.add(name);
        const desired = buildPrepullDaemonSet({
          name,
          namespace,
          images: [image],
          // A stable platform upgrade moves the catalog's :latest aliases.
          // Roll the prefetch pods once per platform version so their node
          // cache contains the new release before any cold-started Agent
          // needs it.
          refreshGenerations: usesFloatingAgentImageTag(image)
            ? {
                [image]: Number.parseInt(
                  hash(config.api.version).slice(0, 12),
                  16,
                ),
              }
            : undefined,
          pullSecretNames,
          bootstrapImage: settings.bootstrapImage,
          nodeSelector,
          tolerations: Object.entries(nodeSelector).map(([key, value]) => ({
            key,
            value,
            operator: "Equal",
            effect: "NoSchedule",
          })),
          ownerReferences,
          resources: settings.resources,
          priorityClassName: settings.priorityClassName,
        });
        if (!desired.metadata || !desired.spec?.template.spec) continue;
        desired.metadata.labels = { app: name, ...labels };
        desired.spec.template.metadata = {
          ...desired.spec.template.metadata,
          labels: { app: name, ...labels },
        };
        const fingerprint = hash(
          JSON.stringify({ spec: desired.spec, ownerReferences }),
        );
        desired.metadata.annotations = { [FINGERPRINT]: fingerprint };
        const previous = existing.items.find(
          (item) => item.metadata?.name === name,
        );
        if (previous?.metadata?.annotations?.[FINGERPRINT] === fingerprint)
          continue;
        try {
          if (previous) {
            desired.metadata.resourceVersion =
              previous.metadata?.resourceVersion;
            await appsApi.replaceNamespacedDaemonSet({
              namespace,
              name,
              body: desired,
            });
          } else {
            await appsApi.createNamespacedDaemonSet({
              namespace,
              body: desired,
            });
          }
        } catch (error) {
          if (!isK8sConflictError(error)) throw error;
          // Another replica reconciled this image. Recheck on the next pass.
        }
      }
      for (const previous of existing.items) {
        if (!previous.metadata?.name || names.has(previous.metadata.name))
          continue;
        await appsApi.deleteNamespacedDaemonSet({
          namespace,
          name: previous.metadata.name,
          body: {
            preconditions: {
              uid: previous.metadata.uid,
              resourceVersion: previous.metadata.resourceVersion,
            },
          },
        });
      }
    } catch (error) {
      logger.warn(
        { error },
        "Popular Agent image prefetch failed; startup will pull missing images normally",
      );
    } finally {
      this.inFlight = false;
    }
  }

  private createClients() {
    const { kubeConfig, namespace } = loadKubeConfig();
    return createK8sClients(kubeConfig, namespace);
  }
}

export const agentImagePrefetcher = new AgentImagePrefetcher();

/**
 * The images to keep on every runtime node: the credential sidecar every run
 * Pod starts, and the catalog images. With the `in-use` scope, only the
 * catalog images some Agent launches: a saved catalog image of any tag
 * launches as this release's, so that is the one to pull.
 */
async function prefetchedImages(): Promise<Set<string>> {
  const { imagePrefetchEnabled, imagePrefetchScope, catalogImages } =
    config.agentRuntime;
  if (!imagePrefetchEnabled) return new Set();
  const { image: egressImage } = resolveAgentRunEgress();
  const catalog = new Set(Object.values(catalogImages));
  if (imagePrefetchScope === "all") return new Set([egressImage, ...catalog]);
  const launched = (await AgentModel.findRuntimeImages()).map((image) =>
    followAgentCatalogImage({ image, catalogImages }),
  );
  return new Set([
    egressImage,
    ...launched.filter((image) => catalog.has(image)),
  ]);
}

const FINGERPRINT = "archestra.io/agent-image-prefetch-hash";
/**
 * The nodes to fill: those of each organization's default node pool for
 * agent runs, or every node for an organization that names none. A pool the
 * deployment no longer declares takes no runs, so it is left out.
 */
async function prefetchNodeSelectors(): Promise<Record<string, string>[]> {
  const selectors = new Map<string, Record<string, string>>();
  for (const name of await OrganizationModel.listAgentRuntimePlacements()) {
    const placement = name ? findNodePlacement(name) : null;
    if (placement === undefined) continue;
    const nodeSelector = placement?.nodeSelector ?? {};
    selectors.set(
      JSON.stringify(Object.entries(nodeSelector).sort()),
      nodeSelector,
    );
  }
  return [...selectors.values()];
}

function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
