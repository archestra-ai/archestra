import { useFeature } from "@/lib/config/config.query";

/**
 * Whether this deployment's agents work on people's own computers. Those run
 * the harness installed there: nothing about a container applies.
 */
export function useAgentsRunOnComputers(): boolean {
  return useFeature("agentRuntimeBackend")?.name === "computer";
}
