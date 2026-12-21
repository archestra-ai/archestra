"use client";

import { FOLLOWED_BY_EVERY_ENVIRONMENT } from "@/app/openappa/_parts/policy-environment-select";
import { Select } from "@/components/kit/select";
import {
  type PolicyEnvironment,
  useGuardrailsPolicyEnvironments,
} from "@/lib/guardrails-policy.query";
import { useSearchParams } from "@/lib/navigation";

/** The query parameter the Guardrails pages keep the environment in, old and new alike. */
export const ENVIRONMENT_PARAM = "environment";

/**
 * The environment a Guardrails page is read for: the one the URL names,
 * among those the reader may read, or the built-in one. The built-in
 * environment is never named in the URL.
 */
export function useGuardrailsEnvironment(): {
  /** Every environment the reader may read, the built-in one first. */
  environments: PolicyEnvironment[] | undefined;
  /** The built-in environment, once the list is loaded. */
  builtIn: PolicyEnvironment | undefined;
  /** The selected named environment; null for the built-in one. */
  named: PolicyEnvironment | null;
  /** The selected environment's id as the URL spells it; null for the built-in one. */
  selectedId: string | null;
} {
  const searchParams = useSearchParams();
  const { data: environments } = useGuardrailsPolicyEnvironments();
  const asked = searchParams.get(ENVIRONMENT_PARAM);
  const builtIn = environments?.find((environment) => environment.isDefault);
  const named =
    (asked &&
      environments?.find(
        (environment) => !environment.isDefault && environment.id === asked,
      )) ||
    null;
  return { environments, builtIn, named, selectedId: named?.id ?? null };
}

/**
 * Which environment's Guardrails a page reads. Each option says how that
 * environment stands to the built-in one, whose policy every other follows.
 * Shown only when there is more than one environment to choose from.
 */
export function EnvironmentPicker({
  value,
  onChange,
  className,
}: {
  /** The selected named environment's id; null for the built-in one. */
  value: string | null;
  /** The chosen environment's id; null for the built-in one. */
  onChange: (id: string | null) => void;
  className?: string;
}) {
  const { environments, builtIn } = useGuardrailsEnvironment();
  if (!environments || environments.length < 2 || !builtIn) return null;
  return (
    <Select
      aria-label="Environment"
      className={className ?? "w-48"}
      value={value ?? builtIn.id}
      onValueChange={(id) => onChange(id === builtIn.id ? null : id)}
      options={environments.map((environment) => ({
        value: environment.id,
        label: environment.name,
        description: environment.isDefault
          ? FOLLOWED_BY_EVERY_ENVIRONMENT
          : environment.hasOverrides
            ? "Has its own rules"
            : `Follows ${builtIn.name}`,
      }))}
    />
  );
}
