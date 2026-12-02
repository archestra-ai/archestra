import {
  DEFAULT_OAUTH_ACCESS_TOKEN_LIFETIME_SECONDS,
  MEMBER_ROLE_NAME,
} from "@archestra/shared";

/**
 * Shared form model for the auth settings page: both lifetime sections and
 * the page-level switch/role fields register into this single form so one
 * floating save bar can PATCH auth settings in a single request.
 */
export type AuthSettingsFormValues = {
  oauthLifetimePreset: string;
  /** Null while the custom lifetime box is empty. */
  oauthCustomLifetimeSeconds: number | null;
  sessionLifetimePreset: string;
  /** Null while the custom lifetime box is empty. */
  sessionCustomLifetimeSeconds: number | null;
  requireTwoFactor: boolean;
  defaultMemberRole: string;
  /** A member's user id, or LONGEST_STANDING_ADMIN when none is set. */
  departingMemberOwnerId: string;
};

/** Picker value for "no one set": the longest-standing admin takes over. */
export const LONGEST_STANDING_ADMIN = "longest-standing-admin";

export const CUSTOM_LIFETIME_VALUE = "custom";
export const NO_SESSION_LIMIT_VALUE = "none";

export const OAUTH_LIFETIME_PRESETS = [
  { label: "1 hour", value: 3_600 },
  { label: "7 days", value: 604_800 },
  { label: "30 days", value: 2_592_000 },
  { label: "1 year", value: DEFAULT_OAUTH_ACCESS_TOKEN_LIFETIME_SECONDS },
] as const;

export const SESSION_LIFETIME_PRESETS = [
  { label: "8 hours", value: 28_800 },
  { label: "24 hours", value: 86_400 },
  { label: "7 days", value: 604_800 },
  { label: "30 days", value: 2_592_000 },
] as const;

/** Fallback shown in the custom session input before a custom value is set. */
const DEFAULT_SESSION_CUSTOM_LIFETIME_SECONDS = 604_800;

type AuthSettingsSource = {
  oauthAccessTokenLifetimeSeconds?: number | null;
  sessionMaxAgeSeconds?: number | null;
  requireTwoFactor?: boolean | null;
  defaultMemberRole?: string | null;
  departingMemberOwnerId?: string | null;
};

export function getServerOauthLifetimeSeconds(
  organization: AuthSettingsSource | null | undefined,
): number {
  return (
    organization?.oauthAccessTokenLifetimeSeconds ??
    DEFAULT_OAUTH_ACCESS_TOKEN_LIFETIME_SECONDS
  );
}

export function getOauthPresetSelectValue(lifetimeSeconds: number): string {
  const preset = OAUTH_LIFETIME_PRESETS.find(
    (option) => option.value === lifetimeSeconds,
  );
  return preset ? String(preset.value) : CUSTOM_LIFETIME_VALUE;
}

/** The chosen token lifetime; NaN while a custom lifetime is still empty. */
export function getSelectedOauthLifetimeSeconds(values: {
  oauthLifetimePreset: string;
  oauthCustomLifetimeSeconds: number | null;
}): number {
  if (values.oauthLifetimePreset === CUSTOM_LIFETIME_VALUE) {
    return values.oauthCustomLifetimeSeconds ?? Number.NaN;
  }

  return Number(values.oauthLifetimePreset);
}

function getSessionPresetSelectValue(lifetimeSeconds: number | null): string {
  if (lifetimeSeconds === null) {
    return NO_SESSION_LIMIT_VALUE;
  }
  const preset = SESSION_LIFETIME_PRESETS.find(
    (option) => option.value === lifetimeSeconds,
  );
  return preset ? String(preset.value) : CUSTOM_LIFETIME_VALUE;
}

/**
 * The chosen session cap: null for "No limit", NaN while a custom lifetime is
 * still empty (an empty box must never be read as "No limit").
 */
export function getSelectedSessionLifetimeSeconds(values: {
  sessionLifetimePreset: string;
  sessionCustomLifetimeSeconds: number | null;
}): number | null {
  if (values.sessionLifetimePreset === NO_SESSION_LIMIT_VALUE) {
    return null;
  }
  if (values.sessionLifetimePreset === CUSTOM_LIFETIME_VALUE) {
    return values.sessionCustomLifetimeSeconds ?? Number.NaN;
  }
  return Number(values.sessionLifetimePreset);
}

export type LifetimeUnit = (typeof LIFETIME_UNITS)[number]["id"];

/** The units a custom lifetime is entered in, smallest first. */
export const LIFETIME_UNITS = [
  { id: "seconds", label: "Seconds", singular: "second", seconds: 1 },
  { id: "minutes", label: "Minutes", singular: "minute", seconds: 60 },
  { id: "hours", label: "Hours", singular: "hour", seconds: 3_600 },
  { id: "days", label: "Days", singular: "day", seconds: 86_400 },
] as const;

/** The largest unit that states `seconds` as a whole number. */
export function largestWholeUnit(seconds: number) {
  return (
    LIFETIME_UNITS.findLast(
      (unit) => seconds >= unit.seconds && seconds % unit.seconds === 0,
    ) ?? LIFETIME_UNITS[0]
  );
}

/** A lifetime in words, in its largest whole unit: 300 is "5 minutes". */
export function formatLifetime(seconds: number): string {
  const unit = largestWholeUnit(seconds);
  const amount = seconds / unit.seconds;
  return `${amount.toLocaleString("en-US")} ${unit.singular}${amount === 1 ? "" : "s"}`;
}

/**
 * Build the full form snapshot from the organization. Used for the initial
 * defaults (organization may still be loading, keeping the OAuth select
 * empty) and for every reset after load, save, or cancel.
 */
export function buildAuthSettingsFormValues(
  organization: AuthSettingsSource | null | undefined,
): AuthSettingsFormValues {
  const oauthLifetimeSeconds = getServerOauthLifetimeSeconds(organization);
  const sessionMaxAgeSeconds = organization?.sessionMaxAgeSeconds ?? null;
  return {
    oauthLifetimePreset: organization
      ? getOauthPresetSelectValue(oauthLifetimeSeconds)
      : "",
    oauthCustomLifetimeSeconds: oauthLifetimeSeconds,
    sessionLifetimePreset: getSessionPresetSelectValue(sessionMaxAgeSeconds),
    sessionCustomLifetimeSeconds:
      sessionMaxAgeSeconds ?? DEFAULT_SESSION_CUSTOM_LIFETIME_SECONDS,
    requireTwoFactor: organization?.requireTwoFactor ?? false,
    // Null column means "fall back to member", so surface member as selected.
    defaultMemberRole: organization?.defaultMemberRole ?? MEMBER_ROLE_NAME,
    departingMemberOwnerId:
      organization?.departingMemberOwnerId ?? LONGEST_STANDING_ADMIN,
  };
}
