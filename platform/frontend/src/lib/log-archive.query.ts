import { archestraApiSdk, type archestraApiTypes } from "@archestra/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { blobProviderKeys } from "@/lib/blob-provider.query";
import { throwOnApiError } from "@/lib/utils/api";

export type LogArchiveStatus = archestraApiTypes.GetLogArchiveResponses["200"];

const logArchiveKeys = {
  all: ["log-archive"] as const,
};

/** Where old log content moves to, the deployment's age, and the last run. */
export function useLogArchive() {
  return useQuery({
    queryKey: logArchiveKeys.all,
    queryFn: async () => {
      const { data, error } = await archestraApiSdk.getLogArchive();
      throwOnApiError(error);
      return data ?? null;
    },
  });
}

export function useUpdateLogArchive() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (blobProviderId: string | null) => {
      const { data, error } = await archestraApiSdk.updateLogArchive({
        body: { blobProviderId },
      });
      throwOnApiError(error);
      return data;
    },
    onSuccess: (status) => {
      queryClient.setQueryData(logArchiveKeys.all, status);
      // A provider's "used by" now names or drops the log archive.
      queryClient.invalidateQueries({ queryKey: blobProviderKeys.all });
      toast.success(
        status?.blobProviderId ? "Log archive saved" : "Log archive turned off",
      );
    },
  });
}
