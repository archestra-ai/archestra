import { archestraApiSdk, type archestraApiTypes } from "@archestra/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { organizationKeys } from "@/lib/organization.query";
import { getApiErrorMessage, handleApiError } from "@/lib/utils/api";

const { createConnectionSetup } = archestraApiSdk;

export type CreateConnectionSetupBody =
  archestraApiTypes.CreateConnectionSetupData["body"];
export type CreateConnectionSetupResult =
  archestraApiTypes.CreateConnectionSetupResponses["200"];

export function useCreateConnectionSetup(options?: {
  /**
   * Receives the user-facing reason when the backend refuses the setup, with
   * the refused request's body.
   */
  onRefused?: (message: string, body: CreateConnectionSetupBody) => void;
}) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (body: CreateConnectionSetupBody) => {
      const { data, error } = await createConnectionSetup({ body });
      if (error) {
        options?.onRefused?.(getApiErrorMessage(error), body);
        await handleConnectionSetupError(queryClient, error);
        return null;
      }
      return data;
    },
    onSuccess: (data) => {
      if (!data) return;
      // the setup may have provisioned a personal virtual key and, on script
      // fetch, will create a skill share link — keep those lists fresh.
      queryClient.invalidateQueries({ queryKey: ["virtual-api-keys"] });
      queryClient.invalidateQueries({ queryKey: ["skill-share-links"] });
    },
  });
}

async function handleConnectionSetupError(
  queryClient: ReturnType<typeof useQueryClient>,
  error: unknown,
) {
  // Reconcile a setup that raced an admin disabling a Connect feature.
  const message = getApiErrorMessage(error);
  if (
    message === "Connecting the LLM Proxy is disabled for this organization" ||
    message === "Connecting skills is disabled for this organization" ||
    message === "Connecting plugins is disabled for this organization"
  ) {
    await queryClient.invalidateQueries({
      queryKey: organizationKeys.details(),
      refetchType: "active",
    });
  }
  handleApiError(error);
}
