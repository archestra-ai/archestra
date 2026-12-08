import type * as k8s from "@kubernetes/client-node";
import {
  isBuiltinSandboxObject,
  resolvableOwner,
} from "./builtin-sandbox-controller";
import type { AgentSandbox } from "./manifests";

/**
 * The owner reference that ties an object's lifetime to a Sandbox.
 *
 * A Sandbox the upstream controller serves is a real object and is named as
 * itself. One the built-in controller serves has no API in the cluster, and
 * Kubernetes cannot garbage-collect by an owner it cannot look up, so the
 * reference names the ConfigMap that holds the Sandbox.
 */
export function agentSandboxOwnerReference(
  sandbox: AgentSandbox,
  fallbackName: string,
): k8s.V1OwnerReference | undefined {
  if (!sandbox.metadata.uid) return undefined;
  return resolvable(sandbox, {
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
  return sandbox.metadata.ownerReferences?.map((owner) =>
    resolvable(sandbox, owner),
  );
}

// A Sandbox's owners are served where it is: both by one controller.
function resolvable(
  sandbox: AgentSandbox,
  owner: k8s.V1OwnerReference,
): k8s.V1OwnerReference {
  return isBuiltinSandboxObject(sandbox) ? resolvableOwner(owner) : owner;
}
