import { useFeature } from "@/lib/config/config.query";

/**
 * Which orchestrator runs the local MCP servers, and what one running server
 * is called there. Pages say "pod" only where there are pods.
 */
export function useOrchestrator(): {
  isDocker: boolean;
  workload: "pod" | "container";
} {
  const isDocker = useFeature("orchestratorBackend") === "docker";
  return { isDocker, workload: isDocker ? "container" : "pod" };
}

/** Why a local server cannot be installed, for tooltips that take a string. */
export function useLocalMcpDisabledReason(): string {
  return useOrchestrator().isDocker
    ? "Unable to connect to Docker. Ensure it is running and DOCKER_HOST is correct."
    : "Unable to connect to Kubernetes cluster. Ensure K8s is running and the orchestrator configuration is correct.";
}
