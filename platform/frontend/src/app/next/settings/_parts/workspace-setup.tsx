"use client";

import { archestraApiSdk, DEFAULT_ADMIN_EMAIL } from "@archestra/shared";
import { useQuery } from "@tanstack/react-query";
import {
  Boxes,
  Fingerprint,
  KeyRound,
  MessagesSquare,
  Type,
  UserPlus,
} from "lucide-react";
import { useCanManageInvitations } from "@/app/settings/users/use-can-manage-invitations";
import { Button } from "@/components/kit/button";
import type { SetupStep } from "@/components/kit/setup-steps";
import Link from "@/components/link";
import {
  useDefaultCredentialsEnabled,
  useHasPermissions,
  useSession,
} from "@/lib/auth/auth.query";
import { useChatOpsStatus } from "@/lib/chatops/chatops.query";
import { useIncomingEmailStatus } from "@/lib/chatops/incoming-email.query";
import {
  useConfig,
  useDisableBasicAuth,
  useEnterpriseFeature,
} from "@/lib/config/config.query";
import { useMessagingChannelCatalog } from "@/lib/integration-overrides";
import { useHasAnyApiKey } from "@/lib/llm-provider-api-keys.query";
import {
  useInvitationsPaginated,
  useMembersPaginated,
} from "@/lib/member.query";
import { useAppearanceSettings } from "@/lib/organization.query";
import { throwOnApiError } from "@/lib/utils/api";

/**
 * What an admin still has to do before the workspace is ready, shortest
 * path to value first: a model to answer, the seeded admin password gone,
 * the team invited, then sign-in, messaging and branding. A step shows only
 * to a reader who can do it, with the status the app reads for it. Null
 * until every shown step's status is known, so nothing is claimed early.
 */
export function useWorkspaceSetupSteps(): SetupStep[] | null {
  const statuses = [
    useModelProviderStatus(),
    useAdminPasswordStatus(),
    useInviteStatus(),
    useSingleSignOnStatus(),
    useMessagingStatus(),
    useBrandingStatus(),
  ];
  if (statuses.some((status) => status === undefined)) return null;
  return statuses
    .filter((status): status is StepStatus => status !== undefined)
    .filter((status) => status.applies)
    .map((status) => ({ ...STEPS[status.id], done: status.done }));
}

// === Internal helpers

type StepId =
  | "model-provider"
  | "admin-password"
  | "invite"
  | "sso"
  | "messaging"
  | "branding";

/** Whether the step is the reader's to do, and done. Undefined while loading. */
type StepStatus = { id: StepId; applies: boolean; done: boolean };

function status(
  id: StepId,
  applies: boolean | undefined,
  done: boolean | undefined,
): StepStatus | undefined {
  if (applies === undefined) return undefined;
  if (!applies) return { id, applies, done: false };
  if (done === undefined) return undefined;
  return { id, applies, done };
}

/** At least one model provider key, so chat and agents have a model. */
function useModelProviderStatus() {
  const { data: canAdd } = useHasPermissions({
    llmProviderApiKey: ["create", "read"],
    llmModel: ["read"],
  });
  const keys = useHasAnyApiKey();
  return status(
    "model-provider",
    canAdd,
    keys.isLoading || keys.isLoadError ? undefined : keys.hasAnyApiKey,
  );
}

/**
 * The seeded admin's password changed: only that admin sees it, and only
 * while password sign-in is on (the sidebar's warning uses the same check).
 */
function useAdminPasswordStatus() {
  const { data: session, isPending } = useSession();
  const disableBasicAuth = useDisableBasicAuth();
  const { data: canUpdateOrg } = useHasPermissions({
    organization: ["update"],
  });
  const applies =
    isPending || disableBasicAuth === undefined || canUpdateOrg === undefined
      ? undefined
      : canUpdateOrg &&
        !disableBasicAuth &&
        session?.user?.email === DEFAULT_ADMIN_EMAIL;
  const defaultPassword = useDefaultCredentialsEnabled({
    enabled: applies === true,
  });
  return status(
    "admin-password",
    applies,
    defaultPassword.isSuccess ? !defaultPassword.data : undefined,
  );
}

/** Someone else in the workspace: another member, or an invitation sent. */
function useInviteStatus() {
  const canInvite = useCanManageInvitations();
  const { data: canReadMembers } = useHasPermissions({ member: ["read"] });
  const applies =
    canInvite === undefined || canReadMembers === undefined
      ? undefined
      : canInvite && canReadMembers;
  const members = useMembersPaginated(
    { limit: 1, offset: 0 },
    { enabled: applies === true },
  );
  const invitations = useInvitationsPaginated(
    { limit: 1, offset: 0 },
    { enabled: applies === true },
  );
  return status(
    "invite",
    applies,
    members.isSuccess && invitations.isSuccess
      ? members.data.pagination.total > 1 ||
          invitations.data.pagination.total > 0
      : undefined,
  );
}

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
/** An identity provider people sign in with; needs the enterprise license. */
function useSingleSignOnStatus() {
  const { data: config } = useConfig();
  const enterprise = useEnterpriseFeature("core");
  const { data: canCreate } = useHasPermissions({
    identityProvider: ["create", "read"],
  });
  const applies =
    !config || canCreate === undefined ? undefined : enterprise && canCreate;
  // Under the identity provider pages' key, so adding one refreshes this.
  const providers = useQuery({
    queryKey: ["identity-provider", "configured"],
    enabled: applies === true,
    queryFn: async () => {
      const { data, error } = await archestraApiSdk.getIdentityProviders();
      throwOnApiError(error, { toastOnError: false });
      return (data ?? []).length > 0;
    },
  });
  return status(
    "sso",
    applies,
    providers.isSuccess
      ? providers.data
      : providers.isError
        ? false
        : undefined,
  );
}
// SPDX-SnippetEnd

/** A messaging channel set up: a chat app's credentials, or inbound email. */
function useMessagingStatus() {
  const { data: canUpdate } = useHasPermissions({
    organizationSettings: ["update"],
  });
  const { data: config } = useConfig();
  const catalog = useMessagingChannelCatalog();
  const chatOps = useChatOpsStatus({ enabled: canUpdate === true });
  const emailEnabled = !!config?.features.incomingEmail?.enabled;
  const email = useIncomingEmailStatus({
    enabled: canUpdate === true && emailEnabled,
  });
  const chatOpsConnected = chatOps.data?.some(
    (provider) =>
      provider.configured &&
      !catalog.isHidden(provider.id) &&
      (provider.id !== "telegram" || !!config?.features.chatopsTelegramEnabled),
  );
  const emailConnected =
    emailEnabled && !catalog.isHidden("email") && !!email.data?.isActive;
  return status(
    "messaging",
    canUpdate === undefined || !config ? undefined : canUpdate,
    !chatOps.isSuccess || (emailEnabled && !email.isSuccess)
      ? undefined
      : !!chatOpsConnected || emailConnected,
  );
}

/** The organization's own name or logo in place of the defaults. */
function useBrandingStatus() {
  const { data: canUpdate } = useHasPermissions({
    organizationSettings: ["update"],
  });
  const appearance = useAppearanceSettings(canUpdate === true);
  return status(
    "branding",
    canUpdate,
    appearance.isSuccess
      ? !!(
          appearance.data?.appName ||
          appearance.data?.logo ||
          appearance.data?.iconLogo
        )
      : appearance.isError
        ? false
        : undefined,
  );
}

function linkAction(href: string, label: string) {
  return (variant: "primary" | "secondary") => (
    <Button variant={variant} asChild>
      <Link href={href}>{label}</Link>
    </Button>
  );
}

const STEPS: Record<StepId, Omit<SetupStep, "done">> = {
  "model-provider": {
    id: "model-provider",
    icon: <Boxes />,
    title: "Add a model provider",
    description: "Chat and agents need a model to answer.",
    action: linkAction("/llm/model-providers", "Add provider"),
    manageHref: "/llm/model-providers",
  },
  "admin-password": {
    id: "admin-password",
    icon: <KeyRound />,
    title: "Change the default admin password",
    description: "Anyone who knows the default password can sign in as you.",
    action: linkAction("/account?highlight=change-password", "Change password"),
  },
  invite: {
    id: "invite",
    icon: <UserPlus />,
    title: "Invite your team",
    description: "Each person signs in with their own account.",
    action: linkAction("/settings/users", "Invite people"),
    manageHref: "/settings/users",
  },
  sso: {
    id: "sso",
    icon: <Fingerprint />,
    title: "Set up single sign-on",
    description: "People sign in with your identity provider.",
    action: linkAction("/settings/identity-providers", "Set up SSO"),
    manageHref: "/settings/identity-providers",
  },
  messaging: {
    id: "messaging",
    icon: <MessagesSquare />,
    title: "Connect a messaging channel",
    description: "People reach agents from the chat apps they already use.",
    action: linkAction("/settings/messaging-channels", "Connect a channel"),
    manageHref: "/settings/messaging-channels",
  },
  branding: {
    id: "branding",
    icon: <Type />,
    title: "Add your name and logo",
    description: "The app shows your organization's brand.",
    action: linkAction("/settings/appearance/branding", "Set branding"),
    manageHref: "/settings/appearance/branding",
  },
};
