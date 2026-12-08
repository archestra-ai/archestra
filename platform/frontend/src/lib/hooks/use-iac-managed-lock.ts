"use client";

import { hasIacManagedLabel, type IacManagedLabel } from "@archestra/shared";
import { useOrganization } from "@/lib/organization.query";

type Labels = ReadonlyArray<{ key: string; value: string }> | null | undefined;

/**
 * Why an object is read-only because infrastructure as code manages it (it
 * carries the organization's IaC-managed label), or undefined when it is not.
 * The server refuses these edits from anyone but a service account; this only
 * explains the disabled controls.
 */
export function iacManagedLockReason(
  labels: Labels,
  lock: IacManagedLabel | null | undefined,
): string | undefined {
  if (!lock || !hasIacManagedLabel(labels, lock)) return undefined;
  return `Managed as code (label ${lock.key}:${lock.value}), so only a service account can change it`;
}

/** The organization's IaC-managed label, or null when the lock is off. */
export function useIacManagedLabel(): IacManagedLabel | null {
  const { data } = useOrganization();
  return data?.iacManagedLabel ?? null;
}

/** `iacManagedLockReason` for the current organization. */
export function useIacManagedLockReason(labels: Labels): string | undefined {
  return iacManagedLockReason(labels, useIacManagedLabel());
}
