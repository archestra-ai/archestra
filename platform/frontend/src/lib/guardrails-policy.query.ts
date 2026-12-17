import { archestraApiSdk, type archestraApiTypes } from "@archestra/shared";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  guardrailsPolicyEnvironmentsQueryKey,
  guardrailsPolicyQueryKey,
} from "@/lib/openappa-policy-views";
import { throwOnApiError } from "@/lib/utils/api";

/** One environment as the policy lists it. Its id is `default` for the built-in one. */
export type PolicyEnvironment =
  archestraApiTypes.GetGuardrailsPolicyEnvironmentsResponses["200"][number];

export function useGuardrailsPolicy() {
  const { data: canRead } = useHasPermissions({ guardrailsPolicy: ["read"] });
  return useQuery({
    ...guardrailsPolicyQuery,
    enabled: canRead === true,
    refetchInterval: 10000,
  });
}

/** The policy's own text, for a caller that fetches it on demand. */
export const guardrailsPolicyQuery = queryOptions({
  queryKey: guardrailsPolicyQueryKey,
  queryFn: async () => {
    const { data, error } = await archestraApiSdk.getGuardrailsPolicy();
    throwOnApiError(error, { toastOnError: false });
    return data ?? null;
  },
});

/**
 * The environments whose policy the reader may open, the built-in one first.
 * Its policy is the policy itself; every other environment follows it, under
 * rules of its own when it has any.
 */
export function useGuardrailsPolicyEnvironments(enabled = true) {
  const { data: canRead } = useHasPermissions({ guardrailsPolicy: ["read"] });
  return useQuery({
    queryKey: guardrailsPolicyEnvironmentsQueryKey,
    queryFn: async (): Promise<PolicyEnvironment[]> => {
      const { data, error } =
        await archestraApiSdk.getGuardrailsPolicyEnvironments();
      // No screen draws this list's own error state, so the failure is toasted.
      throwOnApiError(error);
      return data ?? [];
    },
    enabled: canRead === true && enabled,
  });
}

/**
 * The own rules of an environment other than the built-in one, whose rules
 * are the policy itself; null reads none. Their text is empty when it has none.
 */
export function useGuardrailsEnvironmentPolicy(environment: string | null) {
  const { data: canRead } = useHasPermissions({ guardrailsPolicy: ["read"] });
  return useQuery({
    ...guardrailsEnvironmentPolicyQuery(environment ?? ""),
    enabled: canRead === true && environment !== null,
    refetchInterval: 10000,
  });
}

/** One environment's own rules, for a caller that fetches them on demand. */
export function guardrailsEnvironmentPolicyQuery(environment: string) {
  return queryOptions({
    queryKey: [...guardrailsPolicyEnvironmentsQueryKey, "rules", environment],
    queryFn: async () => {
      const { data, error } =
        await archestraApiSdk.getGuardrailsEnvironmentPolicy({
          path: { environment },
        });
      throwOnApiError(error, { toastOnError: false });
      return data ?? null;
    },
  });
}

/** One file an environment's own rules include from its folder, with its text. */
export type PolicyEnvironmentFile =
  archestraApiTypes.GetGuardrailsEnvironmentPolicyFilesResponses["200"]["files"][number];

/**
 * The files the own rules of an environment other than the built-in one
 * include from its folder of the connected repository, such as one rules
 * file per MCP server, in include order. Null reads none; there are none
 * without Git sync.
 */
export function useGuardrailsEnvironmentPolicyFiles(
  environment: string | null,
) {
  const { data: canRead } = useHasPermissions({ guardrailsPolicy: ["read"] });
  return useQuery({
    ...guardrailsEnvironmentPolicyFilesQuery(environment ?? ""),
    enabled: canRead === true && environment !== null,
  });
}

/** The files one environment's own rules include, for a caller that fetches them on demand. */
export function guardrailsEnvironmentPolicyFilesQuery(environment: string) {
  return queryOptions({
    queryKey: [...guardrailsPolicyEnvironmentsQueryKey, "files", environment],
    queryFn: async (): Promise<PolicyEnvironmentFile[]> => {
      const { data, error } =
        await archestraApiSdk.getGuardrailsEnvironmentPolicyFiles({
          path: { environment },
        });
      throwOnApiError(error, { toastOnError: false });
      return data?.files ?? [];
    },
  });
}

/**
 * The policy in force as one environment follows it: the built-in
 * environment's policy, with that environment's own rules applied. Null
 * reads none. Its content is null while no policy has been composed yet.
 */
export function useGuardrailsEnvironmentEffectivePolicy(
  environment: string | null,
) {
  const { data: canRead } = useHasPermissions({ guardrailsPolicy: ["read"] });
  return useQuery({
    ...guardrailsEnvironmentEffectivePolicyQuery(environment ?? ""),
    enabled: canRead === true && environment !== null,
  });
}

/** The policy in force as one environment follows it, for a caller that fetches it on demand. */
export function guardrailsEnvironmentEffectivePolicyQuery(environment: string) {
  return queryOptions({
    queryKey: [
      ...guardrailsPolicyEnvironmentsQueryKey,
      "effective",
      environment,
    ],
    queryFn: async () => {
      const { data, error } =
        await archestraApiSdk.getGuardrailsEnvironmentEffectivePolicy({
          path: { environment },
        });
      throwOnApiError(error, { toastOnError: false });
      return data ?? null;
    },
  });
}
