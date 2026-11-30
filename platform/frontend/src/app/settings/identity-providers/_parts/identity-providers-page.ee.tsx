"use client";

import {
  BUILT_IN_IDENTITY_PROVIDER_IDS,
  IDENTITY_PROVIDER_ID,
  type IdentityProviderId,
} from "@archestra/shared";
import { useCallback, useState } from "react";
import { useIdentityProviders } from "@/lib/auth/identity-provider.query.ee";
import { useDialogUrlParam } from "@/lib/hooks/use-dialog-url-param";
import { useSearchParams } from "@/lib/navigation";
import { CreateIdentityProviderDialog } from "./create-identity-provider-dialog.ee";
import { EditIdentityProviderDialog } from "./edit-identity-provider-dialog.ee";
import type { IdentityProviderDialogSection } from "./identity-provider-dialog-shell.ee";
import { defaultSamlCallbackUrl } from "./identity-provider-form.utils";
import { IdentityProviderList } from "./identity-provider-list.ee";

/** Configuration for a predefined identity provider card */
interface IdpConfig {
  /** Internal ID for the config (used as React key) */
  id: string;
  /** Canonical provider ID used for registration and callbacks */
  providerId: string;
  /** Display name */
  name: string;
  /** Short description */
  description: string;
  /** Tailwind background color class for the icon container */
  bgColor: string;
  /** Hide the provider ID field in the form (for predefined providers) */
  hideProviderId: boolean;
  /** Disable PKCE (for providers that don't support it like GitHub) */
  disablePkce?: boolean;
  /** Provider type: oidc or saml */
  providerType: "oidc" | "saml";
  /**
   * The protocol named beside the provider, when it is not the form's:
   * GitHub sign-in is plain OAuth 2.0 (it publishes no OIDC discovery
   * document) although it is configured through the OIDC form.
   */
  protocolLabel?: string;
  /** Default OIDC configuration values (for OIDC providers) */
  defaultOidcConfig?: {
    issuer: string;
    discoveryEndpoint: string;
    /** Register without OIDC discovery (for providers that publish no discovery document) */
    skipDiscovery?: boolean;
    authorizationEndpoint?: string;
    tokenEndpoint?: string;
    userInfoEndpoint?: string;
    jwksEndpoint?: string;
    enableRpInitiatedLogout?: boolean;
    scopes: string[];
    mapping: {
      id: string;
      email: string;
      name: string;
    };
  };
  /** Default SAML configuration values (for SAML providers) */
  defaultSamlConfig?: {
    issuer: string;
    entryPoint: string;
    cert: string;
    callbackUrl: string;
    mapping?: {
      id?: string;
      email?: string;
      name?: string;
      firstName?: string;
      lastName?: string;
    };
  };
}

// Predefined identity provider configurations
const IDP_CONFIGS: IdpConfig[] = [
  {
    id: "okta",
    // Use the canonical provider ID from shared constants
    providerId: IDENTITY_PROVIDER_ID.OKTA,
    name: "Okta",
    description: "Enterprise identity and access management",
    bgColor: "bg-blue-50",
    // Hide the provider ID field for predefined providers
    hideProviderId: true,
    providerType: "oidc",
    defaultOidcConfig: {
      issuer: "",
      discoveryEndpoint: "",
      scopes: ["openid", "email", "profile"],
      mapping: {
        id: "sub",
        email: "email",
        name: "name",
      },
    },
  },
  {
    id: "google",
    providerId: IDENTITY_PROVIDER_ID.GOOGLE,
    name: "Google",
    description: "Sign in with Google accounts",
    bgColor: "bg-red-50",
    hideProviderId: true,
    providerType: "oidc",
    defaultOidcConfig: {
      issuer: "https://accounts.google.com",
      discoveryEndpoint:
        "https://accounts.google.com/.well-known/openid-configuration",
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      userInfoEndpoint: "https://openidconnect.googleapis.com/v1/userinfo",
      jwksEndpoint: "https://www.googleapis.com/oauth2/v3/certs",
      scopes: ["openid", "email", "profile"],
      mapping: {
        id: "sub",
        email: "email",
        name: "name",
      },
    },
  },
  {
    id: "github",
    providerId: IDENTITY_PROVIDER_ID.GITHUB,
    name: "GitHub",
    description: "Sign in with GitHub accounts",
    bgColor: "bg-gray-50",
    hideProviderId: true,
    providerType: "oidc",
    protocolLabel: "OAuth 2.0",
    /**
     * GitHub doesn't support PKCE
     * https://github.com/orgs/community/discussions/15752
     */
    disablePkce: true,
    defaultOidcConfig: {
      issuer: "https://github.com",
      /**
       * GitHub OAuth doesn't have a standard OIDC discovery endpoint
       * https://stackoverflow.com/a/52164558
       * https://docs.github.com/en/actions/concepts/security/openid-connect
       *
       * Registration therefore has to skip discovery outright and rely on the
       * endpoints below; without this the backend fetches
       * `${issuer}/.well-known/openid-configuration`, GitHub answers 404, and
       * creating the provider fails.
       */
      discoveryEndpoint: "",
      skipDiscovery: true,
      authorizationEndpoint: "https://github.com/login/oauth/authorize",
      tokenEndpoint: "https://github.com/login/oauth/access_token",
      userInfoEndpoint: "https://api.github.com/user",
      scopes: ["read:user", "user:email"],
      mapping: {
        id: "id",
        email: "email",
        name: "name",
      },
    },
  },
  {
    id: "gitlab",
    providerId: IDENTITY_PROVIDER_ID.GITLAB,
    name: "GitLab",
    description: "Sign in with GitLab accounts",
    bgColor: "bg-orange-50",
    hideProviderId: true,
    providerType: "oidc",
    defaultOidcConfig: {
      issuer: "https://gitlab.com",
      discoveryEndpoint: "https://gitlab.com/.well-known/openid-configuration",
      authorizationEndpoint: "https://gitlab.com/oauth/authorize",
      tokenEndpoint: "https://gitlab.com/oauth/token",
      userInfoEndpoint: "https://gitlab.com/oauth/userinfo",
      jwksEndpoint: "https://gitlab.com/oauth/discovery/keys",
      scopes: ["openid", "email", "profile"],
      mapping: {
        id: "sub",
        email: "email",
        name: "name",
      },
    },
  },
  {
    id: "entra",
    providerId: IDENTITY_PROVIDER_ID.ENTRA_ID,
    name: "Microsoft Entra ID",
    description: "Sign in with Microsoft work or school accounts",
    bgColor: "bg-sky-50",
    hideProviderId: true,
    providerType: "oidc",
    /**
     * Microsoft Entra ID (formerly Azure AD) configuration
     * Users need to replace {tenant-id} with their Azure tenant ID
     * See: https://grafana.com/docs/grafana/latest/setup-grafana/configure-access/configure-authentication/entraid/
     */
    defaultOidcConfig: {
      issuer: "https://login.microsoftonline.com/{tenant-id}/v2.0",
      discoveryEndpoint:
        "https://login.microsoftonline.com/{tenant-id}/v2.0/.well-known/openid-configuration",
      authorizationEndpoint:
        "https://login.microsoftonline.com/{tenant-id}/oauth2/v2.0/authorize",
      tokenEndpoint:
        "https://login.microsoftonline.com/{tenant-id}/oauth2/v2.0/token",
      userInfoEndpoint: "https://graph.microsoft.com/oidc/userinfo",
      jwksEndpoint:
        "https://login.microsoftonline.com/{tenant-id}/discovery/v2.0/keys",
      scopes: ["openid", "email", "profile"],
      mapping: {
        id: "sub",
        email: "email",
        name: "name",
      },
    },
  },
  {
    id: "generic-oidc",
    // Generic OAuth allows custom provider IDs
    providerId: "",
    name: "Generic OIDC",
    description: "Configure any OpenID Connect provider",
    bgColor: "bg-purple-50",
    // Show the provider ID field for generic providers
    hideProviderId: false,
    providerType: "oidc",
    defaultOidcConfig: {
      issuer: "",
      discoveryEndpoint: "",
      scopes: ["openid", "email", "profile"],
      mapping: {
        id: "sub",
        email: "email",
        name: "name",
      },
    },
  },
  {
    id: "generic-saml",
    // Generic SAML allows custom provider IDs
    providerId: "",
    name: "Generic SAML",
    description: "Configure any SAML 2.0 identity provider",
    bgColor: "bg-indigo-50",
    // Show the provider ID field for generic providers
    hideProviderId: false,
    providerType: "saml",
    defaultSamlConfig: {
      issuer: "",
      entryPoint: "",
      cert: "",
      callbackUrl: "",
      mapping: {
        id: "nameID",
        email: "email",
        name: "name",
        firstName: "firstName",
        lastName: "lastName",
      },
    },
  },
];

type IdentityProvider = NonNullable<
  ReturnType<typeof useIdentityProviders>["data"]
>[number];

export function IdentityProvidersSettingsContent() {
  const searchParams = useSearchParams();
  const { data: identityProviders = [], isLoading } = useIdentityProviders();
  const [createConfig, setCreateConfig] = useState<{
    providerId: string;
    config: IdpConfig;
  } | null>(null);

  const editIdFromUrl = searchParams.get("edit");
  const providerFromUrl =
    identityProviders.find((item) => item.id === editIdFromUrl) ?? null;
  const {
    entity: editingProvider,
    open: openEditDialog,
    close: closeEditDialog,
    openedFromUrl: editOpenedFromUrl,
  } = useDialogUrlParam<IdentityProvider>({
    paramName: "edit",
    entityFromUrl: providerFromUrl,
    alsoClearOnClose: ["section"],
  });
  const initialEditSection = editOpenedFromUrl
    ? getDeepLinkedSection(searchParams.get("section"))
    : undefined;

  // Find existing providers by matching provider ID
  const getProviderStatus = useCallback(
    (config: IdpConfig) => {
      const provider = identityProviders.find((p) => {
        // For predefined providers, match exactly by canonical provider ID
        if (config.providerId) {
          return p.providerId === config.providerId;
        }

        // For generic providers (empty providerId), match custom providers by
        // provider type as well (OIDC vs SAML).
        const isCustomProvider = !BUILT_IN_IDENTITY_PROVIDER_IDS.includes(
          p.providerId as IdentityProviderId,
        );
        if (!isCustomProvider) {
          return false;
        }

        // Determine provider type from config presence
        const existingProviderType = p.samlConfig ? "saml" : "oidc";
        return existingProviderType === config.providerType;
      });
      return provider;
    },
    [identityProviders],
  );

  const handleProviderClick = useCallback(
    (config: IdpConfig) => {
      const existingProvider = getProviderStatus(config);

      if (existingProvider) {
        // Edit existing provider
        openEditDialog(existingProvider);
      } else {
        // Create new provider
        setCreateConfig({
          providerId: config.id,
          config,
        });
      }
    },
    [getProviderStatus, openEditDialog],
  );

  // Gating is handled by the parent (DisabledEnterpriseSection in
  // identity-providers/page.tsx). When disabled the wrapper renders this UI
  // dimmed and non-interactive, so we no longer short-circuit here.
  if (isLoading) return null;

  return (
    <div>
      <IdentityProviderList
        providers={IDP_CONFIGS.map((config) => {
          const existing = getProviderStatus(config);
          return {
            id: config.id,
            providerId: config.providerId,
            name: config.name,
            description: config.description,
            protocolLabel:
              config.protocolLabel ?? config.providerType.toUpperCase(),
            configured: !!existing,
            signInEnabled: existing?.ssoLoginEnabled ?? false,
          };
        })}
        onSelect={(id) => {
          const config = IDP_CONFIGS.find((item) => item.id === id);
          if (config) handleProviderClick(config);
        }}
      />

      {/* Create Dialog */}
      {createConfig && (
        <CreateIdentityProviderDialog
          open={!!createConfig}
          onOpenChange={(open) => !open && setCreateConfig(null)}
          defaultValues={
            createConfig.config.providerType === "saml"
              ? {
                  providerId: createConfig.config.providerId || "",
                  issuer: createConfig.config.defaultSamlConfig?.issuer || "",
                  domain: "",
                  providerType: "saml" as const,
                  roleMapping: { rules: [] },
                  samlConfig: {
                    issuer: createConfig.config.defaultSamlConfig?.issuer || "",
                    entryPoint:
                      createConfig.config.defaultSamlConfig?.entryPoint || "",
                    cert: createConfig.config.defaultSamlConfig?.cert || "",
                    callbackUrl:
                      createConfig.config.defaultSamlConfig?.callbackUrl ||
                      defaultSamlCallbackUrl({
                        origin:
                          typeof window !== "undefined"
                            ? window.location.origin
                            : "",
                        providerId: createConfig.config.providerId,
                      }),
                    spMetadata: {},
                    mapping:
                      createConfig.config.defaultSamlConfig?.mapping || {},
                  },
                }
              : {
                  providerId: createConfig.config.providerId || "",
                  issuer: createConfig.config.defaultOidcConfig?.issuer || "",
                  domain: "",
                  providerType: "oidc" as const,
                  roleMapping: { rules: [] },
                  oidcConfig: {
                    ...createConfig.config.defaultOidcConfig,
                    issuer: createConfig.config.defaultOidcConfig?.issuer || "",
                    discoveryEndpoint:
                      createConfig.config.defaultOidcConfig
                        ?.discoveryEndpoint || "",
                    enableRpInitiatedLogout:
                      createConfig.config.defaultOidcConfig
                        ?.enableRpInitiatedLogout ?? true,
                    scopes: createConfig.config.defaultOidcConfig?.scopes || [
                      "openid",
                      "email",
                      "profile",
                    ],
                    mapping: createConfig.config.defaultOidcConfig?.mapping || {
                      id: "sub",
                      email: "email",
                      name: "name",
                    },
                    clientId: "",
                    clientSecret: "",
                    pkce: !createConfig.config.disablePkce,
                    overrideUserInfo: true,
                  },
                }
          }
          providerName={createConfig.config.name}
          hidePkce={createConfig.config.disablePkce}
          hideProviderId={createConfig.config.hideProviderId}
          providerType={createConfig.config.providerType}
        />
      )}

      {/* Edit Dialog */}
      {editingProvider && (
        <EditIdentityProviderDialog
          identityProviderId={editingProvider.id}
          open={!!editingProvider}
          onOpenChange={(open) => !open && closeEditDialog()}
          initialSection={initialEditSection}
        />
      )}
    </div>
  );
}

function getDeepLinkedSection(
  section: string | null,
): IdentityProviderDialogSection | undefined {
  return section === "team-sync" || section === "role-mapping"
    ? section
    : undefined;
}
