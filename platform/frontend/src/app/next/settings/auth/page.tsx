"use client";

import {
  type archestraApiTypes,
  MEMBER_ROLE_NAME,
  OAUTH_ACCESS_TOKEN_MAX_LIFETIME_SECONDS,
  OAUTH_ACCESS_TOKEN_MIN_LIFETIME_SECONDS,
  SESSION_MAX_AGE_MAX_SECONDS,
  SESSION_MAX_AGE_MIN_SECONDS,
} from "@archestra/shared";
import { X } from "lucide-react";
import { useState } from "react";
import {
  formatIacManagedLabel,
  getServerOauthLifetimeSeconds,
  OAUTH_LIFETIME_PRESETS,
  parseIacManagedLabel,
  SESSION_LIFETIME_PRESETS,
} from "@/app/settings/auth/_parts/auth-settings-form";
import { Button } from "@/components/kit/button";
import { Card } from "@/components/kit/card";
import { Input } from "@/components/kit/field";
import { LoadError } from "@/components/kit/load-error";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { SaveBar } from "@/components/kit/save-bar";
import { Section, SectionStack } from "@/components/kit/section";
import { Select } from "@/components/kit/select";
import { Skeleton } from "@/components/kit/skeleton";
import { Switch } from "@/components/kit/switch";
import { Tooltip } from "@/components/kit/tooltip";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import { RemoteUserSelect } from "@/components/remote-user-select";
import { RoleAssignmentBlockedNotice } from "@/components/role-assignment-blocked-notice";
import { KitRoleSelect } from "@/components/roles/kit-role-select";
import { SmallTeamTierBanner } from "@/components/small-team-tier-banner";
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { authClient } from "@/lib/clients/auth/auth-client";
import {
  useDisableBasicAuth,
  useEnterpriseFeature,
} from "@/lib/config/config.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import {
  useIsGlobalAdmin,
  useOrganization,
  useUpdateAuthSettings,
} from "@/lib/organization.query";
import { clearPersistedQueryCache } from "@/lib/query-persistence";
// oxlint-disable-next-line no-restricted-imports -- dual-licensed; reset is a no-op when RUM never started
import { rumClient } from "@/lib/rum.ee";
import { formatRoleName } from "@/lib/utils/role";
import { cn } from "@/lib/utils/tailwind";

type Organization = archestraApiTypes.GetOrganizationResponses["200"];
type AuthPatch = archestraApiTypes.UpdateAuthSettingsData["body"];

/**
 * Auth: how long sign-ins and tokens last, whether two-factor is required,
 * what new people get, who inherits a leaver's things, and the label that
 * locks objects managed as code. Edited in place; one save bar saves them in
 * one request.
 */
export default function NextAuthSettingsPage() {
  usePageTitle("Auth");
  const organization = useOrganization();
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar title="Auth" />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        {organization.data ? (
          <AuthForm organization={organization.data} />
        ) : organization.isError ? (
          <LoadError
            title="Couldn't load auth settings"
            error={organization.error}
            onRetry={() => void organization.refetch()}
          />
        ) : (
          <SectionStack>
            <Skeleton className="h-24 w-full" />
            <Skeleton className="h-24 w-full" />
            <Skeleton className="h-24 w-full" />
          </SectionStack>
        )}
      </div>
    </div>
  );
}

// === Internal helpers

const CUSTOM = "custom";
const NO_LIMIT = "none";
const LONGEST_STANDING_ADMIN = "";

type Draft = {
  /** Seconds, as a string while typed. */
  oauthLifetime: string;
  oauthCustom: boolean;
  /** Seconds, "" for no limit. */
  sessionLifetime: string;
  sessionCustom: boolean;
  requireTwoFactor: boolean;
  defaultMemberRole: string;
  /** A member's user id, "" for the longest-standing admin. */
  departingMemberOwnerId: string;
  /** `key:value`, "" when the lock is off. */
  iacManagedLabel: string;
};

function savedDraft(organization: Organization): Draft {
  const oauth = getServerOauthLifetimeSeconds(organization);
  const session = organization.sessionMaxAgeSeconds ?? null;
  return {
    oauthLifetime: String(oauth),
    oauthCustom: !OAUTH_LIFETIME_PRESETS.some((p) => p.value === oauth),
    sessionLifetime: session === null ? "" : String(session),
    sessionCustom:
      session !== null &&
      !SESSION_LIFETIME_PRESETS.some((p) => p.value === session),
    requireTwoFactor: organization.requireTwoFactor ?? false,
    defaultMemberRole: organization.defaultMemberRole ?? MEMBER_ROLE_NAME,
    departingMemberOwnerId:
      organization.departingMemberOwnerId ?? LONGEST_STANDING_ADMIN,
    iacManagedLabel: formatIacManagedLabel(organization.iacManagedLabel),
  };
}

function AuthForm({ organization }: { organization: Organization }) {
  const appName = useAppName();
  const { data: session } = useSession();
  const { data: canEdit } = useHasPermissions({
    organizationSettings: ["update"],
  });
  const { isGlobalAdmin } = useIsGlobalAdmin();
  const enterprise = useEnterpriseFeature("core");
  // Enrolling confirms a password, so an SSO-only deployment can't require
  // two-factor: the backend refuses it too.
  const basicAuthDisabled = useDisableBasicAuth() === true;
  const update = useUpdateAuthSettings(
    "Auth settings saved",
    "Couldn't save auth settings",
  );

  const saved = savedDraft(organization);
  const [edits, setEdits] = useState<Partial<Draft>>({});
  const draft: Draft = { ...saved, ...edits };
  const set = (next: Partial<Draft>) => {
    if (canEdit) setEdits((current) => ({ ...current, ...next }));
  };
  const [tried, setTried] = useState(false);

  // ===== What would be sent, and why it can't be yet =====
  const oauthSeconds = Number(draft.oauthLifetime);
  const oauthError = draft.oauthCustom
    ? lifetimeError(
        draft.oauthLifetime,
        OAUTH_ACCESS_TOKEN_MIN_LIFETIME_SECONDS,
        OAUTH_ACCESS_TOKEN_MAX_LIFETIME_SECONDS,
      )
    : null;
  const sessionSeconds =
    draft.sessionLifetime === "" ? null : Number(draft.sessionLifetime);
  const sessionError =
    enterprise && draft.sessionCustom
      ? lifetimeError(
          draft.sessionLifetime,
          SESSION_MAX_AGE_MIN_SECONDS,
          SESSION_MAX_AGE_MAX_SECONDS,
        )
      : null;
  const parsedLabel = parseIacManagedLabel(draft.iacManagedLabel);
  const labelError =
    parsedLabel && "error" in parsedLabel ? parsedLabel.error : null;

  const patch: AuthPatch = {};
  if (!oauthError && oauthSeconds !== Number(saved.oauthLifetime))
    patch.oauthAccessTokenLifetimeSeconds = oauthSeconds;
  // Enterprise-only policies are hidden without a license: never sent.
  if (enterprise) {
    if (
      !sessionError &&
      sessionSeconds !== (organization.sessionMaxAgeSeconds ?? null)
    )
      patch.sessionMaxAgeSeconds = sessionSeconds;
    if (draft.requireTwoFactor !== saved.requireTwoFactor)
      patch.requireTwoFactor = draft.requireTwoFactor;
  }
  if (draft.defaultMemberRole !== saved.defaultMemberRole)
    patch.defaultMemberRole = draft.defaultMemberRole;
  if (draft.departingMemberOwnerId !== saved.departingMemberOwnerId)
    patch.departingMemberOwnerId = draft.departingMemberOwnerId || null;
  if (!labelError && draft.iacManagedLabel.trim() !== saved.iacManagedLabel)
    patch.iacManagedLabel = parsedLabel as AuthPatch["iacManagedLabel"];

  const changed = (fields: (keyof Draft)[]) =>
    fields.some((field) => draft[field] !== saved[field]);
  const changes = [
    ...(enterprise && changed(["requireTwoFactor"]) ? ["Two-factor"] : []),
    ...(enterprise && changed(["sessionLifetime", "sessionCustom"])
      ? ["Session lifetime"]
      : []),
    ...(changed(["oauthLifetime", "oauthCustom"])
      ? ["OAuth token lifetime"]
      : []),
    ...(changed(["defaultMemberRole"]) ? ["Default roles"] : []),
    ...(changed(["departingMemberOwnerId"]) ? ["New owner"] : []),
    ...(draft.iacManagedLabel.trim() !== saved.iacManagedLabel
      ? ["Managed as code"]
      : []),
  ];
  const problem = oauthError
    ? "Fix the OAuth token lifetime."
    : sessionError
      ? "Fix the session lifetime."
      : labelError
        ? "Fix the managed-as-code label."
        : null;

  const discard = () => {
    setEdits({});
    setTried(false);
    update.reset();
  };
  const save = async () => {
    setTried(true);
    if (problem) {
      requestAnimationFrame(() =>
        document.querySelector<HTMLElement>("[aria-invalid=true]")?.focus(),
      );
      return;
    }
    if (update.isPending) return;
    // Picking Custom and keeping the same number changes nothing.
    if (Object.keys(patch).length === 0) return discard();
    const updated = await update
      .mutateAsync(patch)
      // A refused default role is explained under its section.
      .catch(() => null);
    if (!updated) return;
    // Requiring two-factor revokes the session of everyone not enrolled,
    // this one included: sign out cleanly and go through sign-in, which
    // lands on enrollment.
    if (patch.requireTwoFactor === true && !session?.user.twoFactorEnabled) {
      rumClient.reset();
      clearPersistedQueryCache();
      await authClient.signOut();
      window.location.assign("/auth/sign-in");
      return;
    }
    setEdits({});
    setTried(false);
  };

  const readOnly = canEdit !== true;
  return (
    <>
      <UnsavedPageGuard changes={changes} onSave={() => void save()} />
      <SectionStack>
        <SmallTeamTierBanner />
        {/* Enterprise-only policies are hidden, not greyed out, without a
            license; the API refuses the writes regardless. */}
        {enterprise && (
          <Section title="Two-factor authentication">
            <Card className="space-y-1">
              <Switch
                label="Require two-factor authentication"
                checked={draft.requireTwoFactor}
                disabled={readOnly || basicAuthDisabled}
                onCheckedChange={(requireTwoFactor) =>
                  set({ requireTwoFactor })
                }
              />
              <p className="pl-10 text-xs text-muted-foreground">
                {basicAuthDisabled
                  ? "Unavailable while email and password sign-in is off: enrolling needs a password. Require it at your identity provider instead."
                  : "Turning it on signs out everyone who hasn't enrolled. They set it up at their next sign-in."}
              </p>
            </Card>
          </Section>
        )}
        {enterprise && (
          <Section title="Session lifetime">
            <Card>
              <LifetimeField
                label="Session lifetime"
                hint="Counted from sign-in, however active they are. Otherwise sessions renew while in use."
                presets={[
                  { value: NO_LIMIT, label: "No limit" },
                  ...SESSION_LIFETIME_PRESETS.map((preset) => ({
                    value: String(preset.value),
                    label: preset.label,
                  })),
                ]}
                selected={
                  draft.sessionCustom
                    ? CUSTOM
                    : draft.sessionLifetime || NO_LIMIT
                }
                seconds={draft.sessionLifetime}
                error={tried ? sessionError : null}
                disabled={readOnly}
                onSelect={(value) =>
                  set(
                    value === CUSTOM
                      ? {
                          sessionCustom: true,
                          sessionLifetime: draft.sessionLifetime || "604800",
                        }
                      : {
                          sessionCustom: false,
                          sessionLifetime: value === NO_LIMIT ? "" : value,
                        },
                  )
                }
                onSeconds={(sessionLifetime) => set({ sessionLifetime })}
              />
            </Card>
          </Section>
        )}
        <Section title="OAuth token lifetime">
          <Card>
            <LifetimeField
              label="OAuth token lifetime"
              hint={`How long access tokens ${appName} issues stay valid. Clients get it as expires_in.`}
              presets={OAUTH_LIFETIME_PRESETS.map((preset) => ({
                value: String(preset.value),
                label: preset.label,
              }))}
              selected={draft.oauthCustom ? CUSTOM : draft.oauthLifetime}
              seconds={draft.oauthLifetime}
              error={tried ? oauthError : null}
              disabled={readOnly}
              onSelect={(value) =>
                set(
                  value === CUSTOM
                    ? { oauthCustom: true }
                    : { oauthCustom: false, oauthLifetime: value },
                )
              }
              onSeconds={(oauthLifetime) => set({ oauthLifetime })}
            />
          </Card>
        </Section>
        <Section title="Default roles for new users">
          <Card className="space-y-4">
            <div className="space-y-2">
              <KitRoleSelect
                aria-label="Default roles for new users"
                value={draft.defaultMemberRole}
                disabled={readOnly}
                onValueChange={(defaultMemberRole) => {
                  set({ defaultMemberRole });
                  update.reset();
                }}
              />
              <Hint>
                For people who sign up with email or arrive through a chat app.
                Single sign-on users get roles from their identity provider.
              </Hint>
            </div>
            <RoleAssignmentBlockedNotice
              error={update.error}
              name={formatRoleName(draft.defaultMemberRole)}
            />
          </Card>
        </Section>
        <Section title="New owner when someone leaves">
          <Card>
            <div className="space-y-2">
              <RemoteUserSelect
                source="members"
                ariaLabel="New owner when someone leaves"
                size="sm"
                className="w-full"
                value={draft.departingMemberOwnerId}
                onValueChange={(departingMemberOwnerId) =>
                  set({ departingMemberOwnerId })
                }
                pinnedOption={{
                  value: LONGEST_STANDING_ADMIN,
                  label: "Longest-standing admin",
                }}
                disabled={readOnly}
              />
              <Hint>
                When someone is deactivated by your identity provider or leaves,
                what they shared moves to this person. When you remove someone
                or delete a service account yourself, this person is the
                suggested new owner and you can pick someone else.
              </Hint>
            </div>
          </Card>
        </Section>
        <Section title="Lock objects managed as code">
          <Card>
            <div className="space-y-2">
              <Tooltip
                content={
                  isGlobalAdmin ? null : "Only an administrator can change this"
                }
              >
                <div>
                  <Input
                    aria-label="Managed-as-code label"
                    aria-invalid={tried && !!labelError}
                    placeholder="managed-by:terraform"
                    value={draft.iacManagedLabel}
                    disabled={readOnly || !isGlobalAdmin}
                    onChange={(event) =>
                      set({ iacManagedLabel: event.target.value })
                    }
                    suffix={
                      draft.iacManagedLabel &&
                      isGlobalAdmin &&
                      !readOnly && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          icon
                          className="-mr-2"
                          aria-label="Turn off the lock"
                          onClick={() => set({ iacManagedLabel: "" })}
                        >
                          <X aria-hidden />
                        </Button>
                      )
                    }
                  />
                </div>
              </Tooltip>
              {tried && labelError && <FieldError>{labelError}</FieldError>}
              <Hint>
                Objects with this label are read-only in the app. Only a service
                account, such as the one Terraform uses, can change them.
              </Hint>
            </div>
          </Card>
        </Section>
      </SectionStack>
      <SaveBar
        changes={readOnly ? [] : changes}
        problem={tried ? problem : null}
        saving={update.isPending}
        onDiscard={discard}
        onSave={() => void save()}
      />
    </>
  );
}

/** A lifetime: presets, or a number of seconds typed in. */
function LifetimeField({
  label,
  hint,
  presets,
  selected,
  seconds,
  error,
  disabled,
  onSelect,
  onSeconds,
}: {
  label: string;
  hint: string;
  presets: { value: string; label: string }[];
  selected: string;
  seconds: string;
  error: string | null;
  disabled: boolean;
  onSelect: (value: string) => void;
  onSeconds: (value: string) => void;
}) {
  return (
    <div className="space-y-2">
      <div className="grid gap-2 sm:grid-cols-2">
        <Select
          aria-label={label}
          options={[...presets, { value: CUSTOM, label: "Custom" }]}
          value={selected}
          onValueChange={onSelect}
          disabled={disabled}
        />
        {selected === CUSTOM && (
          <Input
            aria-label={`${label}, in seconds`}
            aria-invalid={!!error}
            type="number"
            inputMode="numeric"
            step={1}
            value={seconds}
            disabled={disabled}
            onChange={(event) => onSeconds(event.target.value)}
            suffix="seconds"
          />
        )}
      </div>
      {error && <FieldError>{error}</FieldError>}
      <Hint>{hint}</Hint>
    </div>
  );
}

function Hint({ children }: { children: React.ReactNode }) {
  return <p className="text-xs text-muted-foreground">{children}</p>;
}

function FieldError({ children }: { children: React.ReactNode }) {
  return (
    <p role="alert" className="text-xs text-danger">
      {children}
    </p>
  );
}

function lifetimeError(text: string, min: number, max: number) {
  const value = Number(text);
  if (text.trim() === "") return "Enter a number of seconds.";
  if (!Number.isInteger(value)) return "Enter a whole number of seconds.";
  if (value < min) return `Use at least ${min} seconds.`;
  if (value > max) return `Use at most ${max} seconds.`;
  return null;
}
