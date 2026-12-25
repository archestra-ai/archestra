import type * as k8s from "@kubernetes/client-node";
import { resolvableOwner } from "./builtin-sandbox-controller";
import type { AgentSandbox } from "./manifests";

/**
 * The owner reference that ties an object's lifetime to a Sandbox.
 *
 * A Sandbox has no API in the cluster, and Kubernetes cannot garbage-collect
 * by an owner it cannot look up, so the reference names the ConfigMap that
 * holds the Sandbox.
 */
export function agentSandboxOwnerReference(
  sandbox: AgentSandbox,
  fallbackName: string,
): k8s.V1OwnerReference | undefined {
  if (!sandbox.metadata.uid) return undefined;
  return resolvableOwner({
    apiVersion: sandbox.apiVersion,
    kind: sandbox.kind,
    name: sandbox.metadata.name ?? fallbackName,
    uid: sandbox.metadata.uid,
  });
}

/** A Sandbox's own owners, as references a new object can carry. */
export function inheritedSandboxOwnerReferences(
  sandbox: AgentSandbox,
): k8s.V1OwnerReference[] | undefined {
  return sandbox.metadata.ownerReferences?.map(resolvableOwner);
}
