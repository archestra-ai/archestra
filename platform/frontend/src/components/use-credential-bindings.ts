"use client";

import type { NewCredentialInput } from "@/components/credential-variable-dialog";
import type { CredentialBindingOption } from "@/components/environment-variable-dialog";
import { slugifyCredentialKey } from "@/components/settings/runtime-credential-definition-dialog";
import {
  useHasPermissions,
  useScopedCapabilities,
} from "@/lib/auth/auth.query";
import { holdsItemGrant } from "@/lib/auth/auth.utils";
import {
  type RuntimeCredentialDefinition,
  useCanAttachCredential,
  useConnectGitHubInPopup,
  useCreateRuntimeCredential,
  useRuntimeCredentials,
  useSetRuntimeCredentialConnection,
} from "@/lib/runtime-credentials.query";

/**
 * Everything a credential dialog needs, for any place that binds saved
 * credentials to environment variables (an Agent's runtime, an MCP server):
 * the reader's options, and making, connecting and signing in to credentials
 * without leaving the page.
 */
export function useCredentialBindings({
  enabled = true,
}: {
  enabled?: boolean;
} = {}) {
  const credentials = useRuntimeCredentials(enabled);
  const canAttach = useCanAttachCredential();
  const { data: canCreate } = useHasPermissions({ credential: ["create"] });
  const createDefinition = useCreateRuntimeCredential({ silent: true });
  const connectValue = useSetRuntimeCredentialConnection({ silent: true });
  const signIn = useConnectGitHubInPopup();
  // Setting an organization credential's value is an edit of the credential.
  const { data: grants } = useScopedCapabilities();

  const options: CredentialBindingOption[] = (credentials.data ?? []).map(
    (definition) => ({
      ...toCredentialBindingOption(definition),
      canAttach: canAttach(definition.id),
      canConnect: holdsItemGrant({
        grants,
        resource: "credential",
        action: "update",
        id: definition.id,
      }),
    }),
  );

  // Made in one step: the credential, then the organization's value when one
  // was pasted.
  const createCredential = async ({
    name,
    scope,
    value,
  }: NewCredentialInput): Promise<CredentialBindingOption> => {
    const organization = scope === "static";
    const created = await createDefinition.mutateAsync({
      key: slugifyCredentialKey(name),
      kind: "secret",
      name,
      description: "",
      icon: null,
      allowPersonal: !organization,
      allowOrganization: organization,
    });
    if (!created) throw new Error("Credential was not created");
    if (organization && value)
      await connectValue.mutateAsync({
        key: created.key,
        name: created.name,
        scope: "organization",
        value,
      });
    const { data } = await credentials.refetch();
    const saved = data?.find((definition) => definition.id === created.id);
    return toCredentialBindingOption(
      saved ?? {
        ...created,
        builtIn: false,
        personalConfigured: false,
        organizationConfigured: organization && value !== "",
      },
    );
  };

  const connectCredential = async (key: string, value: string) => {
    const definition = credentials.data?.find((entry) => entry.key === key);
    if (!definition) return;
    await connectValue.mutateAsync({
      key,
      name: definition.name,
      scope: "organization",
      value,
    });
    await credentials.refetch();
  };

  return {
    options,
    createCredential: canCreate ? createCredential : undefined,
    connectCredential,
    connectGitHub: (key: string) => signIn.mutateAsync(key),
  };
}

export function toCredentialBindingOption(
  definition: RuntimeCredentialDefinition,
): CredentialBindingOption {
  const github =
    definition.kind === "github_app_user" || definition.kind === "github_app";
  return {
    id: definition.key,
    label: definition.name,
    icon: definition.icon ?? (github ? "logo:github" : null),
    sourceLabel:
      definition.kind === "github_app_user"
        ? "GitHub connection"
        : definition.kind === "github_app"
          ? "GitHub App connection"
          : undefined,
    defaultKey: defaultCredentialEnvironmentKey(definition),
    description: definition.description,
    githubSignIn: definition.kind === "github_app_user",
    personallyConnected: definition.personalConfigured,
    // Each person connects a personal one themselves.
    connected: definition.allowOrganization
      ? definition.organizationConfigured
      : undefined,
    allowedScopes: [
      ...(definition.allowPersonal ? (["installation"] as const) : []),
      ...(definition.allowOrganization ? (["static"] as const) : []),
    ],
  };
}

function defaultCredentialEnvironmentKey({
  key,
  kind,
}: Pick<RuntimeCredentialDefinition, "key" | "kind">): string {
  // Every GitHub credential hands over a token, which git and gh read from
  // GITHUB_TOKEN.
  if (key === "github" || kind === "github_app_user" || kind === "github_app")
    return "GITHUB_TOKEN";
  // Keys made in the app are "credential-<name>"; the variable is the name.
  return key
    .replace(/^credential-/, "")
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .toUpperCase();
}
