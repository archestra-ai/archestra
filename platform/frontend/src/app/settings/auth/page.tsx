"use client";

import type { archestraApiTypes } from "@archestra/shared";
import { useEffect, useState } from "react";
import { useForm } from "react-hook-form";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
import { RemoteUserSelect } from "@/components/remote-user-select";
import {
  isRoleAssignmentBlocked,
  RoleAssignmentBlockedNotice,
} from "@/components/role-assignment-blocked-notice";
import {
  SettingsBlock,
  SettingsSaveBar,
  SettingsSectionStack,
} from "@/components/settings/settings-block";
import { SmallTeamTierBanner } from "@/components/small-team-tier-banner";
import { Form, FormField } from "@/components/ui/form";
import { RoleSelect } from "@/components/ui/role-select";
import { Switch } from "@/components/ui/switch";
import { useSession } from "@/lib/auth/auth.query";
import { authClient } from "@/lib/clients/auth/auth-client";
import {
  useDisableBasicAuth,
  useEnterpriseFeature,
} from "@/lib/config/config.query";
import {
  useOrganization,
  useUpdateAuthSettings,
} from "@/lib/organization.query";
import { clearPersistedQueryCache } from "@/lib/query-persistence";
// oxlint-disable-next-line no-restricted-imports -- dual-licensed; reset is a no-op when RUM never started
import { rumClient } from "@/lib/rum.ee";
import { formatRoleName } from "@/lib/utils/role";
import {
  type AuthSettingsFormValues,
  buildAuthSettingsFormValues,
  getSelectedOauthLifetimeSeconds,
  getSelectedSessionLifetimeSeconds,
  getServerOauthLifetimeSeconds,
  LONGEST_STANDING_ADMIN,
} from "./_parts/auth-settings-form";
import { OAuthTokenLifetimeSection } from "./_parts/oauth-token-lifetime-section";
import { SessionLifetimeSection } from "./_parts/session-lifetime-section";

export default function AuthSettingsPage() {
  const { data: organization, isPending: isOrganizationPending } =
    useOrganization();
  const { data: session } = useSession();
  const updateAuthSettingsMutation = useUpdateAuthSettings(
    "Auth settings updated",
    "Failed to update Auth settings",
  );
  const enterpriseCoreActive = useEnterpriseFeature("core");
  // Enrollment confirms a password, so a password-less (SSO-only) deployment
  // cannot satisfy the requirement — the backend refuses it too.
  const isBasicAuthDisabled = useDisableBasicAuth() === true;

  const serverValues = buildAuthSettingsFormValues(organization);
  const serverOauthLifetimeSeconds =
    getServerOauthLifetimeSeconds(organization);
  const serverSessionMaxAgeSeconds = organization?.sessionMaxAgeSeconds ?? null;

  const form = useForm<AuthSettingsFormValues>({
    defaultValues: buildAuthSettingsFormValues(organization),
    mode: "onChange",
  });

  useEffect(() => {
    if (!organization) {
      return;
    }
    form.reset(buildAuthSettingsFormValues(organization));
  }, [form, organization]);

  /**
   * Diff a form snapshot against the server values, keeping only real
   * changes so one save PATCHes exactly the dirty auth fields. Also derives
   * the save bar's dirty state (from the watched values) — and, because the
   * submit handler diffs the values react-hook-form passes at submit time, a
   * cancel-reset never reaches the API.
   */
  function computeAuthSettingsPatch(
    values: AuthSettingsFormValues,
  ): archestraApiTypes.UpdateAuthSettingsData["body"] {
    const data: archestraApiTypes.UpdateAuthSettingsData["body"] = {};
    if (isOrganizationPending) {
      return data;
    }

    const oauthLifetimeSeconds = getSelectedOauthLifetimeSeconds({
      oauthLifetimePreset:
        values.oauthLifetimePreset || serverValues.oauthLifetimePreset,
      oauthCustomLifetimeSeconds: values.oauthCustomLifetimeSeconds,
    });
    if (
      Number.isFinite(oauthLifetimeSeconds) &&
      oauthLifetimeSeconds !== serverOauthLifetimeSeconds
    ) {
      data.oauthAccessTokenLifetimeSeconds = oauthLifetimeSeconds;
    }

    // Enterprise-only policies are hidden without a license, so their
    // (unchanged) form values must never leak into the PATCH body.
    if (enterpriseCoreActive) {
      const sessionMaxAgeSeconds = getSelectedSessionLifetimeSeconds(values);
      if (
        // NaN: a custom lifetime that is still empty, which is not a change.
        !Number.isNaN(sessionMaxAgeSeconds) &&
        sessionMaxAgeSeconds !== serverSessionMaxAgeSeconds
      ) {
        data.sessionMaxAgeSeconds = sessionMaxAgeSeconds;
      }
      if (values.requireTwoFactor !== serverValues.requireTwoFactor) {
        data.requireTwoFactor = values.requireTwoFactor;
      }
    }

    if (values.defaultMemberRole !== serverValues.defaultMemberRole) {
      data.defaultMemberRole = values.defaultMemberRole;
    }

    if (values.departingMemberOwnerId !== serverValues.departingMemberOwnerId) {
      data.departingMemberOwnerId =
        values.departingMemberOwnerId === LONGEST_STANDING_ADMIN
          ? null
          : values.departingMemberOwnerId;
    }

    return data;
  }

  const watchedValues = form.watch();
  const pendingPatch = computeAuthSettingsPatch(watchedValues);
  const hasChanges = Object.keys(pendingPatch).length > 0;
  const currentOauthLifetimeSeconds = getSelectedOauthLifetimeSeconds({
    oauthLifetimePreset:
      watchedValues.oauthLifetimePreset || serverValues.oauthLifetimePreset,
    oauthCustomLifetimeSeconds: watchedValues.oauthCustomLifetimeSeconds,
  });

  // Requiring 2FA signs people out the moment it is saved, so that save
  // waits here for an explicit yes. Holds the values Save was pressed with.
  const [twoFactorConfirmation, setTwoFactorConfirmation] =
    useState<AuthSettingsFormValues | null>(null);
  const isEnrolledInTwoFactor = !!session?.user.twoFactorEnabled;

  async function handleSave(values: AuthSettingsFormValues) {
    const data = computeAuthSettingsPatch(values);
    if (Object.keys(data).length === 0) {
      return;
    }
    if (data.requireTwoFactor === true) {
      setTwoFactorConfirmation(values);
      return;
    }
    await saveAuthSettings(data);
  }

  async function saveAuthSettings(
    data: archestraApiTypes.UpdateAuthSettingsData["body"],
  ) {
    const updatedOrganization = await updateAuthSettingsMutation
      .mutateAsync(data)
      // A refused default role shows as a notice under its setting.
      .catch(() => null);
    if (!updatedOrganization) {
      return;
    }

    // Turning the requirement on revokes every non-enrolled member's session
    // server-side — including this one. Sign out cleanly (the cookie cache
    // would otherwise keep the dead session alive for up to a minute) and
    // send the admin through sign-in, which lands on the enrollment page.
    if (data.requireTwoFactor === true && !isEnrolledInTwoFactor) {
      // Direct sign-out (bypasses /auth/sign-out): tear down RUM state the
      // same way that page does.
      rumClient.reset();
      clearPersistedQueryCache();
      await authClient.signOut();
      window.location.assign("/auth/sign-in");
      return;
    }

    form.reset(buildAuthSettingsFormValues(updatedOrganization));
  }

  function handleCancel() {
    form.reset(buildAuthSettingsFormValues(organization));
  }

  return (
    <Form {...form}>
      <form onSubmit={form.handleSubmit(handleSave)} noValidate>
        <SettingsSectionStack>
          <SmallTeamTierBanner />
          <OAuthTokenLifetimeSection form={form} />

          {/* Enterprise-only auth policies are hidden (not greyed out)
              without a license; the API refuses the writes regardless. */}
          {enterpriseCoreActive && (
            <>
              <SettingsBlock
                title="Require two-factor authentication"
                description={
                  isBasicAuthDisabled
                    ? "Unavailable while email/password sign-in is disabled: enrolling in 2FA requires confirming a password, so requiring it would lock every member out. Enforce multi-factor authentication at your identity provider instead."
                    : "Every member must enroll in 2FA. Turning this on signs out members who haven't enrolled; their next sign-in requires setup before anything else."
                }
                control={
                  <FormField
                    control={form.control}
                    name="requireTwoFactor"
                    render={({ field }) => (
                      <Switch
                        id="requireTwoFactor"
                        // The block's title is a heading, not a label.
                        aria-label="Require two-factor authentication"
                        checked={field.value}
                        onCheckedChange={field.onChange}
                        disabled={isBasicAuthDisabled}
                      />
                    )}
                  />
                }
              />

              <SessionLifetimeSection form={form} />
            </>
          )}

          <SettingsBlock
            title="Default roles for new users"
            description="Roles assigned to users who join via email/password self-signup or ChatOps auto-provisioning. SSO users are governed by their identity provider's role mapping."
            control={
              <FormField
                control={form.control}
                name="defaultMemberRole"
                render={({ field }) => (
                  <RoleSelect
                    id="defaultMemberRole"
                    value={field.value}
                    onValueChange={(value) => {
                      field.onChange(value);
                      updateAuthSettingsMutation.reset();
                    }}
                    // The block's title is a heading, not a label, so the
                    // combobox has no name of its own to announce.
                    ariaLabel="Default roles for new users"
                    data-testid="default-member-role-select"
                    className="w-full sm:w-80"
                    multiple
                  />
                )}
              />
            }
          >
            {isRoleAssignmentBlocked(updateAuthSettingsMutation.error) && (
              <RoleAssignmentBlockedNotice
                error={updateAuthSettingsMutation.error}
                name={formatRoleName(watchedValues.defaultMemberRole)}
              />
            )}
          </SettingsBlock>

          <SettingsBlock
            title="New owner when someone leaves"
            description="When someone is deactivated by your identity provider or leaves on their own, what they shared with others, such as agents, skills and MCP servers, moves to this person. When you remove someone yourself, you pick the new owner then."
            control={
              <FormField
                control={form.control}
                name="departingMemberOwnerId"
                render={({ field }) => (
                  <RemoteUserSelect
                    source="members"
                    value={field.value}
                    onValueChange={field.onChange}
                    ariaLabel="New owner when someone leaves"
                    className="w-full sm:w-80"
                    pinnedOption={{
                      value: LONGEST_STANDING_ADMIN,
                      label: "Longest-standing admin",
                    }}
                  />
                )}
              />
            }
          />

          {/* Single save bar: every dirty auth field lands in one PATCH. */}
          <SettingsSaveBar
            hasChanges={hasChanges}
            isSaving={updateAuthSettingsMutation.isPending}
            permissions={{ organizationSettings: ["update"] }}
            onSave={form.handleSubmit(handleSave)}
            onCancel={handleCancel}
            disabledSave={
              !form.formState.isValid ||
              !Number.isFinite(currentOauthLifetimeSeconds)
            }
          />
        </SettingsSectionStack>
      </form>
      <DeleteConfirmDialog
        open={twoFactorConfirmation !== null}
        onOpenChange={(open) => {
          if (!open) setTwoFactorConfirmation(null);
        }}
        title="Require two-factor authentication?"
        description={
          <span className="flex flex-col gap-2">
            <span>
              Saving signs out every member who has not set up two-factor
              authentication. At their next sign-in they set it up before they
              can do anything else.
            </span>
            <span>
              {isEnrolledInTwoFactor
                ? "You have set it up, so you stay signed in."
                : "You have not set it up, so you are signed out too."}
            </span>
          </span>
        }
        confirmLabel="Save and sign members out"
        pendingLabel="Saving..."
        confirmVariant="default"
        isPending={updateAuthSettingsMutation.isPending}
        onConfirm={async () => {
          if (!twoFactorConfirmation) return;
          await saveAuthSettings(
            computeAuthSettingsPatch(twoFactorConfirmation),
          );
          setTwoFactorConfirmation(null);
        }}
      />
    </Form>
  );
}
