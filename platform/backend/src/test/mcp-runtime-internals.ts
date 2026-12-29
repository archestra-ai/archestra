import type K8sDeployment from "@/k8s/mcp-server-runtime/k8s-deployment";
import type { McpServerRuntimeManager } from "@/k8s/mcp-server-runtime/manager";

/**
 * The private members of a runtime manager and of its backend as one object,
 * for tests that put fake Kubernetes clients in place of the real ones. A name
 * the backend has belongs to the backend.
 */
export function mcpRuntimeInternals<T>(manager: McpServerRuntimeManager): T {
  const backend = Reflect.get(manager, "backend") as object;
  const ownerOf = (key: PropertyKey) => (key in backend ? backend : manager);
  return new Proxy(manager, {
    get: (_target, key) => {
      const owner = ownerOf(key);
      return Reflect.get(owner, key, owner);
    },
    set: (_target, key, value) => Reflect.set(ownerOf(key), key, value),
    has: (_target, key) => key in ownerOf(key),
    defineProperty: (_target, key, descriptor) =>
      Reflect.defineProperty(ownerOf(key), key, descriptor),
    getOwnPropertyDescriptor: (_target, key) =>
      Reflect.getOwnPropertyDescriptor(ownerOf(key), key),
  }) as unknown as T;
}

/** An install's Deployment, on a manager that runs servers on Kubernetes. */
export async function loadK8sDeployment(
  manager: McpServerRuntimeManager,
  mcpServerId: string,
): Promise<K8sDeployment | undefined> {
  return (await manager.getOrLoadDeployment(mcpServerId)) as
    | K8sDeployment
    | undefined;
}
