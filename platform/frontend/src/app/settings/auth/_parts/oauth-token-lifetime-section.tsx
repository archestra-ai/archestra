"use client";

import {
  OAUTH_ACCESS_TOKEN_MAX_LIFETIME_SECONDS,
  OAUTH_ACCESS_TOKEN_MIN_LIFETIME_SECONDS,
} from "@archestra/shared";
import type { UseFormReturn } from "react-hook-form";
import { SettingsBlock } from "@/components/settings/settings-block";
import { FormControl, FormField, FormItem } from "@/components/ui/form";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useOrganization } from "@/lib/organization.query";
import {
  type AuthSettingsFormValues,
  CUSTOM_LIFETIME_VALUE,
  getOauthPresetSelectValue,
  getServerOauthLifetimeSeconds,
  OAUTH_LIFETIME_PRESETS,
} from "./auth-settings-form";
import { CustomLifetimeField } from "./custom-lifetime-field";

/**
 * OAuth token lifetime controls, registered into the auth page's shared form.
 * The page owns dirty tracking, saving, and the floating save bar.
 */
export function OAuthTokenLifetimeSection({
  form,
}: {
  form: UseFormReturn<AuthSettingsFormValues>;
}) {
  const appName = useAppName();
  const { data: organization, isPending: isOrganizationPending } =
    useOrganization();
  const serverValue = getServerOauthLifetimeSeconds(organization);
  const selectedPreset = form.watch("oauthLifetimePreset") ?? "";
  const lifetimePreset =
    selectedPreset ||
    (isOrganizationPending ? "" : getOauthPresetSelectValue(serverValue));
  const isCustomLifetime = lifetimePreset === CUSTOM_LIFETIME_VALUE;

  return (
    <SettingsBlock
      title="OAuth token lifetime"
      description={`Set how long ${appName}-issued user OAuth access tokens remain valid.`}
      control={
        <div className="flex w-80 flex-col gap-3">
          <FormField
            control={form.control}
            name="oauthLifetimePreset"
            render={({ field }) => (
              <FormItem>
                <Select
                  value={
                    field.value ||
                    (isOrganizationPending
                      ? ""
                      : getOauthPresetSelectValue(serverValue))
                  }
                  onValueChange={(value) => {
                    field.onChange(value);

                    if (value !== CUSTOM_LIFETIME_VALUE) {
                      form.setValue(
                        "oauthCustomLifetimeSeconds",
                        Number(value),
                        {
                          shouldDirty: true,
                          shouldValidate: true,
                        },
                      );
                    }
                  }}
                >
                  <FormControl>
                    <SelectTrigger
                      aria-label="Token lifetime"
                      className="w-full"
                    >
                      <SelectValue placeholder="Select token lifetime" />
                    </SelectTrigger>
                  </FormControl>
                  <SelectContent>
                    {OAUTH_LIFETIME_PRESETS.map((preset) => (
                      <SelectItem
                        key={preset.value}
                        value={String(preset.value)}
                      >
                        {preset.label}
                      </SelectItem>
                    ))}
                    <SelectItem value={CUSTOM_LIFETIME_VALUE}>
                      Custom lifetime
                    </SelectItem>
                  </SelectContent>
                </Select>
              </FormItem>
            )}
          />

          {isCustomLifetime && (
            <CustomLifetimeField
              form={form}
              name="oauthCustomLifetimeSeconds"
              subject="Token lifetime"
              description={
                <>
                  OAuth token responses return it as <code>expires_in</code>, in
                  seconds.
                </>
              }
              minSeconds={OAUTH_ACCESS_TOKEN_MIN_LIFETIME_SECONDS}
              maxSeconds={OAUTH_ACCESS_TOKEN_MAX_LIFETIME_SECONDS}
            />
          )}
        </div>
      }
    />
  );
}
