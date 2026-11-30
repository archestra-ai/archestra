// @vitest-environment node
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import {
  type IdentityProviderFormValues,
  OAUTH_TOKEN_TYPE,
} from "@archestra/shared";
import { describe, expect, it } from "vitest";
import { normalizeIdentityProviderFormValues } from "./identity-provider-form.utils";

function makeOidcFormValues(
  overrides?: Partial<IdentityProviderFormValues>,
): IdentityProviderFormValues {
  return {
    providerId: "keycloak",
    issuer: "http://localhost:30081/realms/archestra",
    domain: "example.com",
    providerType: "oidc",
    oidcConfig: {
      issuer: "http://localhost:30081/realms/archestra",
      pkce: true,
      clientId: "archestra-oidc",
      clientSecret: "archestra-oidc-secret",
      discoveryEndpoint:
        "http://localhost:30081/realms/archestra/.well-known/openid-configuration",
      mapping: { id: "sub", email: "email", name: "name" },
      ...overrides?.oidcConfig,
    },
    ...overrides,
  };
}

describe("normalizeIdentityProviderFormValues", () => {
  it("keeps allowed email domains for non-Google OIDC providers", () => {
    const normalized = normalizeIdentityProviderFormValues(
      makeOidcFormValues({
        providerId: "Okta",
        domain: "example.com",
      }),
    );

    expect(normalized.domain).toBe("example.com");
  });

  it("syncs the nested OIDC issuer with the visible issuer field", () => {
    const normalized = normalizeIdentityProviderFormValues(
      makeOidcFormValues({
        issuer: "https://integrator-8514409.okta.com",
        providerId: "Okta",
        oidcConfig: {
          issuer: "https://your-domain.okta.com",
          pkce: true,
          clientId: "client-id",
          clientSecret: "client-secret",
          discoveryEndpoint:
            "https://your-domain.okta.com/.well-known/openid-configuration",
          mapping: { id: "sub", email: "email", name: "name" },
        },
      }),
    );

    expect(normalized.oidcConfig?.issuer).toBe(
      "https://integrator-8514409.okta.com",
    );
    expect(normalized.oidcConfig?.discoveryEndpoint).toBe(
      "https://integrator-8514409.okta.com/.well-known/openid-configuration",
    );
  });

  it("keeps a custom discovery endpoint while syncing the nested OIDC issuer", () => {
    const normalized = normalizeIdentityProviderFormValues(
      makeOidcFormValues({
        issuer: "https://login.example.com",
        oidcConfig: {
          issuer: "https://old-login.example.com",
          pkce: true,
          clientId: "client-id",
          clientSecret: "client-secret",
          discoveryEndpoint:
            "https://discovery.example.com/.well-known/openid-configuration",
          mapping: { id: "sub", email: "email", name: "name" },
        },
      }),
    );

    expect(normalized.oidcConfig?.issuer).toBe("https://login.example.com");
    expect(normalized.oidcConfig?.discoveryEndpoint).toBe(
      "https://discovery.example.com/.well-known/openid-configuration",
    );
  });

  it("leaves the discovery endpoint blank for providers that skip discovery", () => {
    const normalized = normalizeIdentityProviderFormValues(
      makeOidcFormValues({
        providerId: "GitHub",
        issuer: "https://github.com",
        oidcConfig: {
          issuer: "https://github.com",
          skipDiscovery: true,
          pkce: false,
          clientId: "client-id",
          clientSecret: "client-secret",
          discoveryEndpoint: "",
          authorizationEndpoint: "https://github.com/login/oauth/authorize",
          tokenEndpoint: "https://github.com/login/oauth/access_token",
          userInfoEndpoint: "https://api.github.com/user",
          mapping: { id: "id", email: "email", name: "name" },
        },
      }),
    );

    expect(normalized.oidcConfig?.discoveryEndpoint).toBe("");
    expect(normalized.oidcConfig?.authorizationEndpoint).toBe(
      "https://github.com/login/oauth/authorize",
    );
  });

  it("keeps an explicit discovery endpoint even when discovery is skipped", () => {
    const normalized = normalizeIdentityProviderFormValues(
      makeOidcFormValues({
        providerId: "generic-oidc",
        issuer: "https://login.example.com",
        oidcConfig: {
          issuer: "https://login.example.com",
          skipDiscovery: true,
          pkce: true,
          clientId: "client-id",
          clientSecret: "client-secret",
          discoveryEndpoint:
            "https://discovery.example.com/.well-known/openid-configuration",
          mapping: { id: "sub", email: "email", name: "name" },
        },
      }),
    );

    expect(normalized.oidcConfig?.discoveryEndpoint).toBe(
      "https://discovery.example.com/.well-known/openid-configuration",
    );
  });

  it("still derives a blank discovery endpoint from the issuer when discovery runs", () => {
    const normalized = normalizeIdentityProviderFormValues(
      makeOidcFormValues({
        providerId: "Okta",
        issuer: "https://integrator-8514409.okta.com",
        oidcConfig: {
          issuer: "",
          pkce: true,
          clientId: "client-id",
          clientSecret: "client-secret",
          discoveryEndpoint: "",
          mapping: { id: "sub", email: "email", name: "name" },
        },
      }),
    );

    expect(normalized.oidcConfig?.discoveryEndpoint).toBe(
      "https://integrator-8514409.okta.com/.well-known/openid-configuration",
    );
  });

  it("fills inferred Keycloak enterprise-managed defaults when the section is used", () => {
    const normalized = normalizeIdentityProviderFormValues(
      makeOidcFormValues({
        oidcConfig: {
          issuer: "http://localhost:30081/realms/archestra",
          pkce: true,
          clientId: "archestra-oidc",
          clientSecret: "archestra-oidc-secret",
          discoveryEndpoint:
            "http://localhost:30081/realms/archestra/.well-known/openid-configuration",
          mapping: { id: "sub", email: "email", name: "name" },
          enterpriseManagedCredentials: {
            clientId: "archestra-oidc",
            clientSecret: "archestra-oidc-secret",
            tokenEndpoint:
              "http://localhost:30081/realms/archestra/protocol/openid-connect/token",
          },
        },
      }),
    );

    expect(normalized.oidcConfig?.enterpriseManagedCredentials).toEqual(
      expect.objectContaining({
        exchangeStrategy: "rfc8693",
        tokenEndpointAuthentication: "client_secret_post",
        subjectTokenType: OAUTH_TOKEN_TYPE.AccessToken,
      }),
    );
  });

  it("drops an Entra Agent ID section left without a blueprint client ID", () => {
    const normalized = normalizeIdentityProviderFormValues(
      makeOidcFormValues({
        oidcConfig: {
          ...makeOidcFormValues().oidcConfig!,
          enterpriseManagedCredentials: {
            entraAgentId: {
              blueprintClientId: "  ",
              certificateThumbprint: "",
              requireAgentIdentity: false,
            },
          },
        },
      }),
    );

    expect(normalized.oidcConfig?.enterpriseManagedCredentials).toBeUndefined();
  });

  it("keeps a configured Entra Agent ID section, trimmed and without blank fields", () => {
    const normalized = normalizeIdentityProviderFormValues(
      makeOidcFormValues({
        issuer: "https://login.microsoftonline.com/tenant-id/v2.0",
        providerId: "EntraID",
        oidcConfig: {
          ...makeOidcFormValues().oidcConfig!,
          enterpriseManagedCredentials: {
            entraAgentId: {
              blueprintClientId: " blueprint-id ",
              clientSecret: "",
              certificateThumbprint: " abc ",
              requireAgentIdentity: true,
            },
          },
        },
      }),
    );

    expect(
      normalized.oidcConfig?.enterpriseManagedCredentials?.entraAgentId,
    ).toEqual({
      blueprintClientId: "blueprint-id",
      certificateThumbprint: "abc",
      requireAgentIdentity: true,
    });
  });

  it("drops an Agent Identities section left untouched", () => {
    const normalized = normalizeIdentityProviderFormValues(
      makeOidcFormValues({
        oidcConfig: {
          ...makeOidcFormValues().oidcConfig!,
          enterpriseManagedCredentials: {
            agentIdentity: {
              privateKeyPem: "",
              privateKeyId: " ",
              requireAgentIdentity: false,
            },
          },
        },
      }),
    );

    expect(normalized.oidcConfig?.enterpriseManagedCredentials).toBeUndefined();
  });

  it("keeps the Agent Identities section of a stored key left blank, so the key is kept", () => {
    const normalized = normalizeIdentityProviderFormValues(
      makeOidcFormValues({
        oidcConfig: {
          ...makeOidcFormValues().oidcConfig!,
          enterpriseManagedCredentials: {
            exchangeStrategy: "okta_managed",
            agentIdentity: { privateKeyPem: "", requireAgentIdentity: false },
          },
        },
      }),
      {
        storedSecretPaths: [
          "oidcConfig.enterpriseManagedCredentials.agentIdentity.privateKeyPem",
        ],
      },
    );

    expect(
      normalized.oidcConfig?.enterpriseManagedCredentials?.agentIdentity,
    ).toEqual({});
  });

  it("keeps a configured Agent Identities section, trimmed and without blank fields", () => {
    const normalized = normalizeIdentityProviderFormValues(
      makeOidcFormValues({
        oidcConfig: {
          ...makeOidcFormValues().oidcConfig!,
          enterpriseManagedCredentials: {
            agentIdentity: {
              privateKeyPem: "",
              privateKeyId: " archestra-agents ",
              actorTokenScope: "",
              requireAgentIdentity: true,
            },
          },
        },
      }),
    );

    expect(
      normalized.oidcConfig?.enterpriseManagedCredentials?.agentIdentity,
    ).toEqual({ privateKeyId: "archestra-agents", requireAgentIdentity: true });
  });

  it("does not create enterprise-managed defaults when the section is unused", () => {
    const normalized = normalizeIdentityProviderFormValues(
      makeOidcFormValues({
        oidcConfig: {
          issuer: "http://localhost:30081/realms/archestra",
          pkce: true,
          clientId: "archestra-oidc",
          clientSecret: "archestra-oidc-secret",
          discoveryEndpoint:
            "http://localhost:30081/realms/archestra/.well-known/openid-configuration",
          mapping: { id: "sub", email: "email", name: "name" },
          enterpriseManagedCredentials: {},
        },
      }),
    );

    expect(normalized.oidcConfig?.enterpriseManagedCredentials).toEqual({});
  });

  it("does not infer Okta from an attacker-controlled issuer substring", () => {
    const normalized = normalizeIdentityProviderFormValues(
      makeOidcFormValues({
        providerId: "generic-oidc",
        issuer: "https://attacker.example/.okta.com/path",
        oidcConfig: {
          issuer: "https://attacker.example/.okta.com/path",
          pkce: true,
          clientId: "client-id",
          clientSecret: "client-secret",
          discoveryEndpoint:
            "https://attacker.example/.okta.com/.well-known/openid-configuration",
          mapping: { id: "sub", email: "email", name: "name" },
          enterpriseManagedCredentials: {
            clientId: "exchange-client",
          },
        },
      }),
    );

    expect(normalized.oidcConfig?.enterpriseManagedCredentials).toEqual(
      expect.objectContaining({
        exchangeStrategy: "rfc8693",
        tokenEndpointAuthentication: "client_secret_post",
        subjectTokenType: OAUTH_TOKEN_TYPE.AccessToken,
      }),
    );
  });

  it("fills inferred Entra enterprise-managed defaults when the section is used", () => {
    const normalized = normalizeIdentityProviderFormValues(
      makeOidcFormValues({
        providerId: "EntraID",
        issuer: "https://login.microsoftonline.com/test-tenant/v2.0",
        oidcConfig: {
          issuer: "https://login.microsoftonline.com/test-tenant/v2.0",
          pkce: true,
          clientId: "archestra-oidc",
          clientSecret: "archestra-oidc-secret",
          userInfoEndpoint: "https://graph.microsoft.com/oidc/userinfo",
          discoveryEndpoint:
            "https://login.microsoftonline.com/test-tenant/v2.0/.well-known/openid-configuration",
          mapping: { id: "sub", email: "", name: "name" },
          enterpriseManagedCredentials: {
            clientId: "archestra-oidc",
            clientSecret: "archestra-oidc-secret",
            tokenEndpoint:
              "https://login.microsoftonline.com/test-tenant/oauth2/v2.0/token",
          },
        },
      }),
    );

    expect(normalized.oidcConfig?.enterpriseManagedCredentials).toEqual(
      expect.objectContaining({
        exchangeStrategy: "entra_obo",
        tokenEndpointAuthentication: "client_secret_post",
        subjectTokenType: OAUTH_TOKEN_TYPE.AccessToken,
      }),
    );
    expect(normalized.oidcConfig?.userInfoEndpoint).toBeUndefined();
    expect(normalized.oidcConfig?.mapping?.email).toBe("preferred_username");
  });

  it.each(["email", "preferred_username", "upn"])(
    "preserves an explicit Entra OBO email claim: %s",
    (emailClaim) => {
      const normalized = normalizeIdentityProviderFormValues(
        makeOidcFormValues({
          providerId: "EntraID",
          issuer: "https://login.microsoftonline.com/test-tenant/v2.0",
          oidcConfig: {
            issuer: "https://login.microsoftonline.com/test-tenant/v2.0",
            pkce: true,
            clientId: "archestra-oidc",
            clientSecret: "archestra-oidc-secret",
            userInfoEndpoint: "https://graph.microsoft.com/oidc/userinfo",
            discoveryEndpoint:
              "https://login.microsoftonline.com/test-tenant/v2.0/.well-known/openid-configuration",
            mapping: { id: "sub", email: emailClaim, name: "name" },
            enterpriseManagedCredentials: {
              exchangeStrategy: "entra_obo",
              clientId: "archestra-oidc",
            },
          },
        }),
      );

      expect(normalized.oidcConfig?.userInfoEndpoint).toBeUndefined();
      expect(normalized.oidcConfig?.mapping?.email).toBe(emailClaim);
    },
  );
});
