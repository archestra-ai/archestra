// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import {
  type archestraApiTypes,
  type IdentityProviderFormValues,
  type IdentityProviderSecretPath,
  isEntraHostname,
  isOktaHostname,
  OAUTH_TOKEN_TYPE,
} from "@archestra/shared";

export type EnterpriseSubjectTokenType = NonNullable<
  NonNullable<
    NonNullable<
      archestraApiTypes.CreateIdentityProviderData["body"]["oidcConfig"]
    >["enterpriseManagedCredentials"]
  >["subjectTokenType"]
>;

export function normalizeIdentityProviderFormValues(
  data: IdentityProviderFormValues,
  options?: {
    /** Secrets the provider already stores, which come back blank. */
    storedSecretPaths?: readonly IdentityProviderSecretPath[];
  },
): IdentityProviderFormValues {
  // Outer white space is never part of an identifier or a URL; it would be
  // stored and then fail to match what the identity provider sends.
  data = {
    ...data,
    providerId: data.providerId.trim(),
    issuer: data.issuer.trim(),
  };
  if (data.providerType === "saml" && data.samlConfig) {
    return {
      ...data,
      samlConfig: {
        ...data.samlConfig,
        issuer: data.samlConfig.issuer.trim(),
        entryPoint: data.samlConfig.entryPoint.trim(),
        callbackUrl: fillSamlCallbackUrl({
          callbackUrl: data.samlConfig.callbackUrl,
          providerId: data.providerId,
        }),
      },
    };
  }
  if (data.providerType !== "oidc" || !data.oidcConfig) {
    return data;
  }

  const issuerNormalizedConfig = normalizeOidcIssuerFields(data);
  const enterpriseManagedCredentials = withoutBlankAgentIdentity({
    credentials: withoutBlankEntraAgentId(
      issuerNormalizedConfig.enterpriseManagedCredentials,
    ),
    privateKeyStored:
      options?.storedSecretPaths?.includes(AGENT_IDENTITY_PRIVATE_KEY_PATH) ??
      false,
  });
  const oidcConfig = {
    ...issuerNormalizedConfig,
    enterpriseManagedCredentials,
  };
  if (!enterpriseManagedCredentials) {
    return {
      ...data,
      oidcConfig,
    };
  }

  const inferredExchangeType = inferEnterpriseExchangeType({
    issuer: data.issuer,
    providerId: data.providerId,
  });

  const hasConfiguredEnterpriseManagedFields = Object.values(
    enterpriseManagedCredentials,
  ).some((value) => {
    if (typeof value === "string") {
      return value.trim().length > 0;
    }

    return value !== undefined && value !== null;
  });

  if (!hasConfiguredEnterpriseManagedFields) {
    return {
      ...data,
      oidcConfig,
    };
  }

  const exchangeStrategy =
    enterpriseManagedCredentials.exchangeStrategy || inferredExchangeType;

  return {
    ...data,
    oidcConfig: normalizeOidcConfigForEnterpriseExchange({
      oidcConfig,
      exchangeStrategy,
      enterpriseManagedCredentials: withoutUnshownExchangeSecret({
        exchangeStrategy: enterpriseManagedCredentials.exchangeStrategy
          ? enterpriseManagedCredentials.exchangeStrategy
          : inferredExchangeType,
        ...enterpriseManagedCredentials,
        tokenEndpointAuthentication:
          enterpriseManagedCredentials.tokenEndpointAuthentication ??
          getDefaultTokenEndpointAuthentication(inferredExchangeType),
        subjectTokenType:
          enterpriseManagedCredentials.subjectTokenType ??
          getDefaultSubjectTokenType(inferredExchangeType),
      }),
    }),
  };
}

export function normalizeOidcIssuerFields(
  data: IdentityProviderFormValues,
): NonNullable<IdentityProviderFormValues["oidcConfig"]> {
  const oidcConfig = data.oidcConfig;
  if (!oidcConfig) {
    throw new Error("OIDC configuration is required");
  }

  const issuer = data.issuer.trim();
  const endpoints = trimmedOidcEndpoints(oidcConfig);
  // The form's own promise: "Leave blank for providers that publish no
  // discovery document, and set the endpoints below instead." A blank field
  // with the sign-in endpoints typed in is that case, so registration must not
  // go looking for a document at the issuer.
  const skipDiscovery =
    oidcConfig.skipDiscovery ||
    (!oidcConfig.discoveryEndpoint?.trim() &&
      hasManualSignInEndpoints(endpoints));

  return {
    ...oidcConfig,
    ...endpoints,
    clientId: oidcConfig.clientId.trim(),
    issuer,
    ...(skipDiscovery ? { skipDiscovery: true } : {}),
    discoveryEndpoint: resolveDiscoveryEndpoint({
      oidcConfig: { ...oidcConfig, skipDiscovery },
      issuer,
    }),
  };
}

/**
 * The endpoints that make an OIDC provider usable without a discovery
 * document: where to send the person and where to redeem the code.
 */
function hasManualSignInEndpoints(oidcConfig: {
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
}): boolean {
  return Boolean(
    oidcConfig.authorizationEndpoint?.trim() &&
    oidcConfig.tokenEndpoint?.trim(),
  );
}

/**
 * The SAML Assertion Consumer Service URL this deployment answers on for a
 * provider. While no provider ID is typed, the place it will take is held by
 * {@link SAML_CALLBACK_PROVIDER_ID_TOKEN}.
 */
export function defaultSamlCallbackUrl(params: {
  origin: string;
  providerId: string;
}): string {
  return `${params.origin}${SAML_CALLBACK_PATH}${
    params.providerId.trim() || SAML_CALLBACK_PROVIDER_ID_TOKEN
  }`;
}

/**
 * The callback URL after the provider ID changed. A URL that still ends with
 * the previous ID (or the unfilled token) is this deployment's own default,
 * so it follows the ID; a URL the admin wrote themselves is left alone.
 */
export function followProviderIdInSamlCallbackUrl(params: {
  callbackUrl: string;
  previousProviderId: string;
  providerId: string;
}): string {
  const previousEnding =
    params.previousProviderId.trim() || SAML_CALLBACK_PROVIDER_ID_TOKEN;
  for (const ending of [previousEnding, SAML_CALLBACK_PROVIDER_ID_TOKEN]) {
    const suffix = `${SAML_CALLBACK_PATH}${ending}`;
    if (params.callbackUrl.endsWith(suffix)) {
      return `${params.callbackUrl.slice(0, -ending.length)}${
        params.providerId.trim() || SAML_CALLBACK_PROVIDER_ID_TOKEN
      }`;
    }
  }
  return params.callbackUrl;
}

/**
 * The callback URL of a provider whose ID is known, as it is saved and as the
 * edit dialog shows it: a token still in it (a provider saved before the
 * field followed the ID, or an ID never retyped) becomes the ID, so the URL
 * handed to the identity provider never carries literal braces.
 */
export function fillSamlCallbackUrl(params: {
  callbackUrl: string;
  providerId: string;
}): string {
  const callbackUrl = params.callbackUrl.trim();
  return params.providerId
    ? callbackUrl.replaceAll(SAML_CALLBACK_PROVIDER_ID_TOKEN, params.providerId)
    : callbackUrl;
}

const SAML_CALLBACK_PATH = "/api/auth/sso/saml2/sp/acs/";
const SAML_CALLBACK_PROVIDER_ID_TOKEN = "{providerId}";

function trimmedOidcEndpoints(
  oidcConfig: NonNullable<IdentityProviderFormValues["oidcConfig"]>,
) {
  const trimmed: Partial<
    Record<(typeof OIDC_OPTIONAL_ENDPOINT_FIELDS)[number], string>
  > = {};
  for (const field of OIDC_OPTIONAL_ENDPOINT_FIELDS) {
    const value = oidcConfig[field];
    if (typeof value === "string") trimmed[field] = value.trim();
  }
  return trimmed;
}

const OIDC_OPTIONAL_ENDPOINT_FIELDS = [
  "authorizationEndpoint",
  "tokenEndpoint",
  "userInfoEndpoint",
  "jwksEndpoint",
] as const;

export function inferEnterpriseExchangeType(params: {
  issuer: string;
  providerId: string;
}): "okta_managed" | "rfc8693" | "entra_obo" {
  const providerId = params.providerId.toLowerCase();
  const parsedIssuer = tryParseIssuerUrl(params.issuer);
  const hostname = parsedIssuer?.hostname ?? "";

  if (isOktaHostname(hostname) || providerId.includes("okta")) {
    return "okta_managed";
  }

  if (
    parsedIssuer?.pathname.includes("/realms/") ||
    providerId.includes("keycloak")
  ) {
    return "rfc8693";
  }

  if (
    isEntraHostname(hostname) ||
    providerId.includes("entra") ||
    providerId.includes("azure")
  ) {
    return "entra_obo";
  }

  return "rfc8693";
}

function tryParseIssuerUrl(issuer: string): URL | null {
  try {
    return new URL(issuer);
  } catch {
    return null;
  }
}

/**
 * Keeps the discovery endpoint in step with the issuer the admin typed.
 *
 * A blank field, or one still holding the previous issuer's default, is
 * re-derived from the new issuer so renaming the issuer doesn't leave a stale
 * URL behind; anything the admin typed themselves is left alone.
 *
 * The exception is a provider registered with `skipDiscovery`: it has no
 * discovery document to point at, so a blank field means "there isn't one" and
 * must stay blank. Deriving `${issuer}/.well-known/openid-configuration` there
 * produces a URL the IdP does not serve — GitHub answers 404 — and registration
 * fails before any of the manually configured endpoints are reached.
 */
function resolveDiscoveryEndpoint(params: {
  oidcConfig: NonNullable<IdentityProviderFormValues["oidcConfig"]>;
  issuer: string;
}): string {
  const discoveryEndpoint = params.oidcConfig.discoveryEndpoint?.trim() ?? "";
  if (!discoveryEndpoint && params.oidcConfig.skipDiscovery) {
    return "";
  }

  const previousIssuer = params.oidcConfig.issuer?.trim() ?? "";
  const defaultPreviousDiscoveryEndpoint = previousIssuer
    ? getDefaultDiscoveryEndpoint(previousIssuer)
    : "";

  return !discoveryEndpoint ||
    discoveryEndpoint === defaultPreviousDiscoveryEndpoint
    ? getDefaultDiscoveryEndpoint(params.issuer)
    : discoveryEndpoint;
}

function getDefaultDiscoveryEndpoint(issuer: string): string {
  return `${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`;
}

export function getDefaultTokenEndpointAuthentication(
  exchangeStrategy: "okta_managed" | "rfc8693" | "entra_obo",
): "private_key_jwt" | "client_secret_post" {
  return exchangeStrategy === "rfc8693" || exchangeStrategy === "entra_obo"
    ? "client_secret_post"
    : "private_key_jwt";
}

export function getDefaultSubjectTokenType(
  exchangeStrategy: "okta_managed" | "rfc8693" | "entra_obo",
): EnterpriseSubjectTokenType {
  return exchangeStrategy === "rfc8693" || exchangeStrategy === "entra_obo"
    ? OAUTH_TOKEN_TYPE.AccessToken
    : OAUTH_TOKEN_TYPE.IdToken;
}

type EnterpriseManagedCredentialsFormValues = NonNullable<
  NonNullable<
    IdentityProviderFormValues["oidcConfig"]
  >["enterpriseManagedCredentials"]
>;

/**
 * Drops an Entra Agent ID block without a blueprint client ID (the section was
 * left empty), and its blank optional fields, so an untouched section neither
 * fails validation nor turns enterprise-managed credentials on by itself.
 */
function withoutBlankEntraAgentId(
  credentials: EnterpriseManagedCredentialsFormValues | undefined,
): EnterpriseManagedCredentialsFormValues | undefined {
  if (!credentials?.entraAgentId) return credentials;
  const { entraAgentId, ...rest } = credentials;
  const blueprintClientId = entraAgentId.blueprintClientId?.trim() ?? "";
  if (!blueprintClientId) {
    return Object.keys(rest).length > 0 ? rest : undefined;
  }

  const cleaned = Object.fromEntries(
    Object.entries(entraAgentId)
      .map(([key, value]) => [
        key,
        typeof value === "string" ? value.trim() : value,
      ])
      .filter(([, value]) => value !== "" && value !== undefined),
  ) as typeof entraAgentId;
  return { ...rest, entraAgentId: { ...cleaned, blueprintClientId } };
}

/**
 * Tool access shows the secret of the chosen authentication only: the client
 * secret, or the private key. A secret typed into the other box and then
 * hidden by changing the choice is not saved, since nothing on screen says it
 * would be. Sent blank, it leaves a secret the provider already stores as it
 * is; the form keeps what was typed, so changing the choice back shows it.
 */
function withoutUnshownExchangeSecret(
  credentials: EnterpriseManagedCredentialsFormValues,
): EnterpriseManagedCredentialsFormValues {
  const unshown =
    credentials.tokenEndpointAuthentication === "private_key_jwt"
      ? "clientSecret"
      : "privateKeyPem";
  return credentials[unshown] ? { ...credentials, [unshown]: "" } : credentials;
}

const AGENT_IDENTITY_PRIVATE_KEY_PATH =
  "oidcConfig.enterpriseManagedCredentials.agentIdentity.privateKeyPem";

/**
 * Drops an Agent Identities block left untouched, and its blank fields. A
 * stored key keeps the block: the backend restores the key into it, and
 * would have nowhere to restore it without one.
 */
function withoutBlankAgentIdentity(params: {
  credentials: EnterpriseManagedCredentialsFormValues | undefined;
  privateKeyStored: boolean;
}): EnterpriseManagedCredentialsFormValues | undefined {
  const { credentials } = params;
  if (!credentials?.agentIdentity) return credentials;
  const { agentIdentity, ...rest } = credentials;
  const cleaned = Object.fromEntries(
    Object.entries(agentIdentity)
      .map(([key, value]) => [
        key,
        typeof value === "string" ? value.trim() : value,
      ])
      .filter(
        ([, value]) => value !== "" && value !== undefined && value !== false,
      ),
  ) as typeof agentIdentity;
  if (Object.keys(cleaned).length === 0 && !params.privateKeyStored) {
    return Object.keys(rest).length > 0 ? rest : undefined;
  }
  return { ...rest, agentIdentity: cleaned };
}

function normalizeOidcConfigForEnterpriseExchange(params: {
  oidcConfig: NonNullable<IdentityProviderFormValues["oidcConfig"]>;
  exchangeStrategy: "okta_managed" | "rfc8693" | "entra_obo";
  enterpriseManagedCredentials: NonNullable<
    NonNullable<
      IdentityProviderFormValues["oidcConfig"]
    >["enterpriseManagedCredentials"]
  >;
}): NonNullable<IdentityProviderFormValues["oidcConfig"]> {
  if (params.exchangeStrategy !== "entra_obo") {
    return {
      ...params.oidcConfig,
      enterpriseManagedCredentials: params.enterpriseManagedCredentials,
    };
  }

  const { userInfoEndpoint: _userInfoEndpoint, ...oidcConfig } =
    params.oidcConfig;

  return {
    ...oidcConfig,
    mapping: {
      ...oidcConfig.mapping,
      id: oidcConfig.mapping?.id ?? "sub",
      email: !oidcConfig.mapping?.email
        ? "preferred_username"
        : oidcConfig.mapping.email,
      name: oidcConfig.mapping?.name ?? "name",
    },
    enterpriseManagedCredentials: params.enterpriseManagedCredentials,
  };
}
