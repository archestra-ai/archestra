"use client";

import { useEffect, useRef, useState } from "react";
import Link from "@/components/link";
import { WithPermissions } from "@/components/roles/with-permissions";
import { SettingsSaveBar } from "@/components/settings/settings-block";
import { Switch } from "@/components/ui/switch";
import {
  useOrganization,
  useUpdateSecuritySettings,
} from "@/lib/organization.query";

/**
 * Whether the LLM proxy refuses models it would charge at the default
 * estimate. Off by default: unpriced models are served and estimated.
 */
export function BlockUnpricedModelsSection() {
  const { data: organization } = useOrganization();
  const updateMutation = useUpdateSecuritySettings(
    "Pricing settings updated",
    "Failed to update pricing settings",
  );

  const saved = organization?.blockUnpricedModels ?? false;
  const [blocked, setBlocked] = useState(saved);

  // Adopt the server value once it arrives, and again after a save replaces it.
  const lastSaved = useRef(saved);
  useEffect(() => {
    if (lastSaved.current === saved) return;
    lastSaved.current = saved;
    setBlocked(saved);
  }, [saved]);

  const handleSave = async () => {
    await updateMutation.mutateAsync({ blockUnpricedModels: blocked });
  };

  return (
    <>
      <section
        className="space-y-3"
        aria-labelledby="block-unpriced-models-title"
      >
        <h2
          id="block-unpriced-models-title"
          className="text-sm font-medium leading-5"
        >
          Block unpriced models
        </h2>
        <div className="flex items-center justify-between gap-4">
          <p
            id="block-unpriced-models-description"
            className="text-sm leading-5 text-muted-foreground"
          >
            Refuse LLM requests to models that have no price, instead of
            charging them at the default estimate. Set prices on the{" "}
            <Link href="/llm/models" className="underline">
              Models
            </Link>{" "}
            page.
          </p>
          <WithPermissions
            permissions={{ organizationSettings: ["update"] }}
            noPermissionHandle="tooltip"
          >
            {({ hasPermission }) => (
              <div className="flex shrink-0 items-center gap-2.5">
                <span className="text-sm text-muted-foreground">
                  {blocked ? "On" : "Off"}
                </span>
                <Switch
                  checked={blocked}
                  onCheckedChange={setBlocked}
                  disabled={updateMutation.isPending || !hasPermission}
                  aria-label="Block unpriced models"
                  aria-describedby="block-unpriced-models-description"
                />
              </div>
            )}
          </WithPermissions>
        </div>
      </section>
      <SettingsSaveBar
        hasChanges={blocked !== saved}
        isSaving={updateMutation.isPending}
        permissions={{ organizationSettings: ["update"] }}
        onSave={handleSave}
        onCancel={() => setBlocked(saved)}
      />
    </>
  );
}
