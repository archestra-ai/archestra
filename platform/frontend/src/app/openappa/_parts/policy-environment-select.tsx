"use client";

import type { PolicyEnvironment } from "@/lib/guardrails-policy.query";
import { EnvironmentSelect } from "./environment-select";

/**
 * Which environment's policy is read. Every option states how that
 * environment stands to the built-in one, whose policy every other follows,
 * so no option leaves its status to a blank.
 */
export function PolicyEnvironmentSelect({
  environments,
  ...props
}: {
  /** In the order they are offered: the built-in environment first. */
  environments: PolicyEnvironment[];
  /** The selected environment's id. */
  value: string;
  onChange: (id: string) => void;
  /** Sized for the file workspace's bar instead of a page header. */
  compact?: boolean;
  className?: string;
}) {
  const builtIn = environments.find((environment) => environment.isDefault);
  return (
    <EnvironmentSelect
      {...props}
      options={environments.map((environment) => ({
        id: environment.id,
        name: environment.name,
        status: environment.isDefault
          ? FOLLOWED_BY_EVERY_ENVIRONMENT
          : environment.hasOverrides
            ? "Has its own rules"
            : `Follows ${builtIn?.name ?? "the policy"}`,
      }))}
    />
  );
}

/** What is said of the built-in environment's policy wherever it is offered. */
export const FOLLOWED_BY_EVERY_ENVIRONMENT = "Every environment follows it";
