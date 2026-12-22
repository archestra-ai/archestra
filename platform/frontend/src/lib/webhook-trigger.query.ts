// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { archestraApiSdk, type archestraApiTypes } from "@archestra/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { handleApiError, throwOnApiError, toApiError } from "./utils/api";

const {
  getWebhookTriggers,
  createWebhookTrigger,
  updateWebhookTrigger,
  deleteWebhookTrigger,
  enableWebhookTrigger,
  disableWebhookTrigger,
  getWebhookTriggerDeliveries,
} = archestraApiSdk;

export type WebhookTrigger =
  archestraApiTypes.GetWebhookTriggersResponses["200"][number];
export type WebhookTriggerDelivery =
  archestraApiTypes.GetWebhookTriggerDeliveriesResponses["200"][number];
export type CreateWebhookTriggerBody =
  archestraApiTypes.CreateWebhookTriggerData["body"];
export type UpdateWebhookTriggerBody =
  archestraApiTypes.UpdateWebhookTriggerData["body"];
export type WebhookSignatureScheme = WebhookTrigger["signatureScheme"];

const webhookTriggerKeys = {
  all: ["webhook-triggers"] as const,
  forAgent: (agentId: string) =>
    [...webhookTriggerKeys.all, "agent", agentId] as const,
  deliveries: (id: string) =>
    [...webhookTriggerKeys.all, "deliveries", id] as const,
};

export function useAgentWebhookTriggers(agentId: string | null) {
  return useQuery({
    queryKey: webhookTriggerKeys.forAgent(agentId ?? ""),
    enabled: !!agentId,
    queryFn: async () => {
      const { data, error } = await getWebhookTriggers({
        query: { agentId: agentId ?? "" },
      });
      throwOnApiError(error, { toastOnError: false });
      return data ?? [];
    },
  });
}

export function useWebhookTriggerDeliveries(id: string | null) {
  return useQuery({
    queryKey: webhookTriggerKeys.deliveries(id ?? ""),
    enabled: !!id,
    queryFn: async () => {
      const { data, error } = await getWebhookTriggerDeliveries({
        path: { id: id ?? "" },
        query: { limit: 50 },
      });
      throwOnApiError(error, { toastOnError: false });
      return data ?? [];
    },
  });
}

export function useCreateWebhookTrigger() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (body: CreateWebhookTriggerBody) => {
      const { data, error } = await createWebhookTrigger({ body });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
    onSuccess: () => {
      toast.success("Webhook trigger created");
      void queryClient.invalidateQueries({ queryKey: webhookTriggerKeys.all });
    },
  });
}

export function useUpdateWebhookTrigger() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      id,
      body,
    }: {
      id: string;
      body: UpdateWebhookTriggerBody;
    }) => {
      const { data, error } = await updateWebhookTrigger({
        path: { id },
        body,
      });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
    onSuccess: () => {
      toast.success("Webhook trigger saved");
      void queryClient.invalidateQueries({ queryKey: webhookTriggerKeys.all });
    },
  });
}

export function useSetWebhookTriggerEnabled() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, enabled }: { id: string; enabled: boolean }) => {
      const call = enabled ? enableWebhookTrigger : disableWebhookTrigger;
      const { data, error } = await call({ path: { id } });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
    onSuccess: (_data, { enabled }) => {
      toast.success(
        enabled ? "Webhook trigger enabled" : "Webhook trigger disabled",
      );
      void queryClient.invalidateQueries({ queryKey: webhookTriggerKeys.all });
    },
  });
}

export function useDeleteWebhookTrigger() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const { error } = await deleteWebhookTrigger({ path: { id } });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
    },
    onSuccess: () => {
      toast.success("Webhook trigger deleted");
      void queryClient.invalidateQueries({ queryKey: webhookTriggerKeys.all });
    },
  });
}
