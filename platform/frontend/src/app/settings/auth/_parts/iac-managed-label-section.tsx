"use client";

import { useEffect, useState } from "react";
import { ButtonWithTooltip } from "@/components/button-with-tooltip";
import { SettingsBlock } from "@/components/settings/settings-block";
import { Input } from "@/components/ui/input";
import {
  useIsGlobalAdmin,
  useOrganization,
  useUpdateSecuritySettings,
} from "@/lib/organization.query";

const ADMIN_ONLY = "Only an administrator can change this";

/**
 * The label that marks objects as managed by infrastructure as code. Objects
 * carrying it are read-only in the app; only a service account can change
 * them. It saves on its own, outside the page's form: clearing it unlocks
 * everything, so the server takes it from an administrator alone.
 */
export function IacManagedLabelSection() {
  const { data: organization } = useOrganization();
  const { isGlobalAdmin } = useIsGlobalAdmin();
  const update = useUpdateSecuritySettings(
    "IaC lock updated",
    "Failed to update the IaC lock",
  );
  const saved = organization?.iacManagedLabel ?? null;
  const [key, setKey] = useState(saved?.key ?? "");
  const [value, setValue] = useState(saved?.value ?? "");

  // Adopt the server value once it arrives, and again after a save.
  useEffect(() => {
    setKey(saved?.key ?? "");
    setValue(saved?.value ?? "");
  }, [saved?.key, saved?.value]);

  const next = { key: key.trim(), value: value.trim() };
  const complete = next.key !== "" && next.value !== "";
  const changed =
    next.key !== (saved?.key ?? "") || next.value !== (saved?.value ?? "");
  const busy = update.isPending;

  return (
    <SettingsBlock
      id="iac-lock"
      title="Lock Objects Managed as Code"
      description="Objects with this label are read-only in the app. Only a service account, such as the one Terraform or Crossplane uses, can change them."
      control={
        <div className="flex w-full flex-col gap-2 sm:w-80">
          <div className="flex gap-2">
            <Input
              aria-label="Label key"
              placeholder="managed-by"
              value={key}
              onChange={(event) => setKey(event.target.value)}
              disabled={!isGlobalAdmin || busy}
            />
            <Input
              aria-label="Label value"
              placeholder="terraform"
              value={value}
              onChange={(event) => setValue(event.target.value)}
              disabled={!isGlobalAdmin || busy}
            />
          </div>
          <div className="flex justify-end gap-2">
            {saved && (
              <ButtonWithTooltip
                type="button"
                variant="outline"
                size="sm"
                disabled={!isGlobalAdmin || busy}
                disabledText={ADMIN_ONLY}
                onClick={() => update.mutate({ iacManagedLabel: null })}
              >
                Turn off
              </ButtonWithTooltip>
            )}
            <ButtonWithTooltip
              type="button"
              size="sm"
              disabled={!isGlobalAdmin || busy || !complete || !changed}
              disabledText={
                !isGlobalAdmin
                  ? ADMIN_ONLY
                  : !complete
                    ? "Enter a key and a value"
                    : "No changes"
              }
              onClick={() => update.mutate({ iacManagedLabel: next })}
            >
              {saved ? "Save" : "Turn on"}
            </ButtonWithTooltip>
          </div>
        </div>
      }
    />
  );
}
