import { archestraApiSdk, type archestraApiTypes } from "@archestra/shared";
import { useQuery } from "@tanstack/react-query";
import { throwOnApiError } from "@/lib/utils/api";

export type MyAi = archestraApiTypes.GetMyAiResponses["200"];
export type MyAiServer = MyAi["servers"][number];
export type MyAiSkill = MyAi["skills"][number];

/** What the reader's computer last reported: its MCP servers and skills. */
export function useMyAi(options?: { enabled?: boolean }) {
  return useQuery({
    enabled: options?.enabled ?? true,
    queryKey: ["my-ai"],
    queryFn: async () => {
      const { data, error } = await archestraApiSdk.getMyAi();
      throwOnApiError(error, { toastOnError: false });
      return data ?? null;
    },
  });
}
