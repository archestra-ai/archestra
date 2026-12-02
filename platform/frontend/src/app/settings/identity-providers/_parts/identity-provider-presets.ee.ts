// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise

import {
  BUILT_IN_IDENTITY_PROVIDER_IDS,
  IDENTITY_PROVIDER_ID,
  type IdentityProviderFormValues,
  type IdentityProviderId,
} from "@archestra/shared";
import { defaultSamlCallbackUrl } from "./identity-provider-form.utils";
import type { IdentityProviderDialogSection } from "./identity-provider-wizard-shell.ee";

/** Configuration for a predefined or generic identity provider entry. */
export interface IdpConfig {
  /** Internal ID for URLs and list keys (e.g. "okta", "generic-oidc"). */
  id: string;
  /** Canonical provider ID used for registration and callbacks ("" for generic). */
  providerId: string;
  /** Display name. */
  name: string;
  /** Short description. */
  description: string;
  /** Hide the provider ID field in the create form (for predefined providers). */
  hideProviderId: boolean;
  /** Disable PKCE (for providers that don't support it like GitHub). */
  disablePkce?: boolean;
  /** Provider type: oidc or saml. */
  providerType: "oidc" | "saml";
  /**
   * The protocol named beside the provider, when it is not the form's:
   * GitHub sign-in is plain OAuth 2.0 (it publishes no OIDC discovery
   * document) although it is configured through the OIDC form.
   */
  protocolLabel?: string;
  /** Default OIDC configuration values (for OIDC providers). */
  defaultOidcConfig?: {
    issuer: string;
    discoveryEndpoint: string;
    /** Register without OIDC discovery (for providers that publish no discovery document). */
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
  /** Default SAML configuration values (for SAML providers). */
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

const GENERIC_OIDC_CONFIG: IdpConfig = {
  id: "generic-oidc",
  providerId: "",
  name: "Generic OIDC",
  description: "Configure any OpenID Connect provider",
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
};

export const IDP_CONFIGS: ReadonlyArray<IdpConfig> = [
  {
    id: "okta",
    providerId: IDENTITY_PROVIDER_ID.OKTA,
    name: "Okta",
    description: "Enterprise identity and access management",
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
    hideProviderId: true,
    providerType: "oidc",
    protocolLabel: "OAuth 2.0",
    // GitHub doesn't support PKCE (https://github.com/orgs/community/discussions/15752)
    disablePkce: true,
    defaultOidcConfig: {
      issuer: "https://github.com",
      // GitHub OAuth publishes no OIDC discovery document, so registration
      // skips discovery and uses the explicit endpoints below.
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
    hideProviderId: true,
    providerType: "oidc",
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
  GENERIC_OIDC_CONFIG,
  {
    id: "generic-saml",
    providerId: "",
    name: "Generic SAML",
    description: "Configure any SAML 2.0 identity provider",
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

export function findIdentityProviderPreset(id: string | null): IdpConfig {
  return IDP_CONFIGS.find((config) => config.id === id) ?? GENERIC_OIDC_CONFIG;
}

export function findBuiltInIdentityProviderPreset(
  providerId: string,
): IdpConfig | undefined {
  if (
    !BUILT_IN_IDENTITY_PROVIDER_IDS.includes(providerId as IdentityProviderId)
  )
    return undefined;
  return IDP_CONFIGS.find((config) => config.providerId === providerId);
}

export function buildCreateIdentityProviderDefaultValues(
  config: IdpConfig,
): Partial<IdentityProviderFormValues> {
  if (config.providerType === "saml") {
    return {
      providerId: config.providerId || "",
      issuer: config.defaultSamlConfig?.issuer || "",
      ssoLoginEnabled: true,
      domain: "",
      providerType: "saml" as const,
      roleMapping: { rules: [] },
      samlConfig: {
        issuer: config.defaultSamlConfig?.issuer || "",
        entryPoint: config.defaultSamlConfig?.entryPoint || "",
        cert: config.defaultSamlConfig?.cert || "",
        callbackUrl:
          config.defaultSamlConfig?.callbackUrl ||
          defaultSamlCallbackUrl({
            origin: typeof window !== "undefined" ? window.location.origin : "",
            providerId: config.providerId,
          }),
        spMetadata: {},
        mapping: config.defaultSamlConfig?.mapping || {},
      },
    };
  }

  return {
    providerId: config.providerId || "",
    issuer: config.defaultOidcConfig?.issuer || "",
    ssoLoginEnabled: true,
    domain: "",
    providerType: "oidc" as const,
    roleMapping: { rules: [] },
    oidcConfig: {
      ...config.defaultOidcConfig,
      issuer: config.defaultOidcConfig?.issuer || "",
      discoveryEndpoint: config.defaultOidcConfig?.discoveryEndpoint || "",
      enableRpInitiatedLogout:
        config.defaultOidcConfig?.enableRpInitiatedLogout ?? true,
      scopes: config.defaultOidcConfig?.scopes || [
        "openid",
        "email",
        "profile",
      ],
      mapping: config.defaultOidcConfig?.mapping || {
        id: "sub",
        email: "email",
        name: "name",
      },
      clientId: "",
      clientSecret: "",
      pkce: !config.disablePkce,
      overrideUserInfo: true,
    },
  };
}

export function resolveIdentityProviderSection(
  sectionParam: string | null,
  validSections: ReadonlyArray<{ id: IdentityProviderDialogSection }>,
): IdentityProviderDialogSection {
  const match = validSections.find((item) => item.id === sectionParam);
  return match?.id ?? "general";
}
