import { archestraApiSdk } from "@archestra/shared";
import { useQuery } from "@tanstack/react-query";
import { throwOnApiError } from "@/lib/utils/api";

/** The organization's GitHub tokens. */
export function useGithubPats() {
  return useQuery({
    queryKey: ["github-pats"] as const,
    queryFn: async () => {
      const { data, error } = await archestraApiSdk.listGithubPats();
      throwOnApiError(error, { toastOnError: false });
      return data ?? [];
    },
  });
}

/** The organization's GitHub Apps. */
export function useGithubAppConfigs() {
  return useQuery({
    queryKey: ["github-app-configs"] as const,
    queryFn: async () => {
      const { data, error } = await archestraApiSdk.listGithubAppConfigs();
      throwOnApiError(error, { toastOnError: false });
      return data ?? [];
    },
  });
}
