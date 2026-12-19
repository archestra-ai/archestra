import { readDocumentBoot } from "@/lib/document-boot";
import { useLocalMode } from "@/lib/local-mode.context";

/**
 * Whether the Nocturne pages exist: in the app when the deployment turns
 * dreamer on, and always in the local app, which has nothing else.
 */
export function useDreamerEnabled(): boolean {
  const local = useLocalMode();
  return local || readDocumentBoot().env.dreamerEnabled === true;
}
