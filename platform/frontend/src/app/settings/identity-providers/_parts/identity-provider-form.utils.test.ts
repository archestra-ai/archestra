// @vitest-environment node
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import {
  type IdentityProviderFormValues,
  OAUTH_TOKEN_TYPE,
} from "@archestra/shared";
import { describe, expect, it } from "vitest";
import {
  defaultSamlCallbackUrl,
  fillSamlCallbackUrl,
  followProviderIdInSamlCallbackUrl,
  normalizeIdentityProviderFormValues,
} from "./identity-provider-form.utils";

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

  it("saves only the exchange secret of the chosen authentication, not one typed and then hidden", () => {
    const withBoth = (
      tokenEndpointAuthentication:
        | "private_key_jwt"
        | "client_secret_post"
        | "client_secret_basic",
    ) =>
      normalizeIdentityProviderFormValues(
        makeOidcFormValues({
          oidcConfig: {
            ...makeOidcFormValues().oidcConfig,
            issuer: "http://localhost:30081/realms/archestra",
            pkce: true,
            clientId: "archestra-oidc",
            clientSecret: "archestra-oidc-secret",
            discoveryEndpoint: "",
            enterpriseManagedCredentials: {
              tokenEndpointAuthentication,
              clientSecret: "typed-exchange-secret",
              privateKeyPem: "-----BEGIN PRIVATE KEY-----typed",
              privateKeyId: "kid-1",
            },
          },
        }),
      ).oidcConfig?.enterpriseManagedCredentials;

    expect(withBoth("client_secret_post")).toMatchObject({
      clientSecret: "typed-exchange-secret",
      privateKeyPem: "",
    });
    expect(withBoth("client_secret_basic")).toMatchObject({
      clientSecret: "typed-exchange-secret",
      privateKeyPem: "",
    });
    expect(withBoth("private_key_jwt")).toMatchObject({
      clientSecret: "",
      privateKeyPem: "-----BEGIN PRIVATE KEY-----typed",
      privateKeyId: "kid-1",
    });
    // The provider's own client secret, used for sign-in, is another field.
    expect(
      normalizeIdentityProviderFormValues(
        makeOidcFormValues({
          oidcConfig: {
            ...makeOidcFormValues().oidcConfig,
            issuer: "http://localhost:30081/realms/archestra",
            pkce: true,
            clientId: "archestra-oidc",
            clientSecret: "archestra-oidc-secret",
            discoveryEndpoint: "",
            enterpriseManagedCredentials: {
              tokenEndpointAuthentication: "private_key_jwt",
              privateKeyPem: "key",
            },
          },
        }),
      ).oidcConfig?.clientSecret,
    ).toBe("archestra-oidc-secret");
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

  it("skips discovery when the field is blank and the sign-in endpoints are typed in, as the field's help says", () => {
    const normalized = normalizeIdentityProviderFormValues(
      makeOidcFormValues({
        providerId: "no-discovery-idp",
        issuer: "https://idp.example.test",
        oidcConfig: {
          issuer: "",
          pkce: true,
          clientId: " client-id ",
          clientSecret: "client-secret",
          discoveryEndpoint: "  ",
          authorizationEndpoint: " https://idp.example.test/authorize ",
          tokenEndpoint: "https://idp.example.test/token",
          userInfoEndpoint: "https://idp.example.test/userinfo",
          mapping: { id: "sub", email: "email", name: "name" },
        },
      }),
    );

    expect(normalized.oidcConfig).toMatchObject({
      skipDiscovery: true,
      discoveryEndpoint: "",
      clientId: "client-id",
      authorizationEndpoint: "https://idp.example.test/authorize",
      tokenEndpoint: "https://idp.example.test/token",
    });
  });

  it.each([
    [
      "only the authorization endpoint",
      { authorizationEndpoint: "https://idp.example.test/authorize" },
    ],
    [
      "only the token endpoint",
      { tokenEndpoint: "https://idp.example.test/token" },
    ],
    ["blank endpoints", { authorizationEndpoint: " ", tokenEndpoint: "" }],
  ])("still discovers from the issuer with %s", (_name, endpoints) => {
    const normalized = normalizeIdentityProviderFormValues(
      makeOidcFormValues({
        issuer: "https://idp.example.test",
        oidcConfig: {
          issuer: "",
          pkce: true,
          clientId: "client-id",
          clientSecret: "client-secret",
          discoveryEndpoint: "",
          mapping: { id: "sub", email: "email", name: "name" },
          ...endpoints,
        },
      }),
    );

    expect(normalized.oidcConfig?.skipDiscovery).toBeUndefined();
    expect(normalized.oidcConfig?.discoveryEndpoint).toBe(
      "https://idp.example.test/.well-known/openid-configuration",
    );
  });

  it("keeps a typed discovery endpoint in charge even when the sign-in endpoints are filled", () => {
    const normalized = normalizeIdentityProviderFormValues(
      makeOidcFormValues({
        oidcConfig: {
          issuer: "http://localhost:30081/realms/archestra",
          pkce: true,
          clientId: "client-id",
          clientSecret: "client-secret",
          discoveryEndpoint: "https://idp.example.test/custom-discovery",
          authorizationEndpoint: "https://idp.example.test/authorize",
          tokenEndpoint: "https://idp.example.test/token",
          mapping: { id: "sub", email: "email", name: "name" },
        },
      }),
    );

    expect(normalized.oidcConfig?.skipDiscovery).toBeUndefined();
    expect(normalized.oidcConfig?.discoveryEndpoint).toBe(
      "https://idp.example.test/custom-discovery",
    );
  });

  it("saves a SAML callback URL with the provider ID in place of an unfilled token, and trims what was typed", () => {
    const normalized = normalizeIdentityProviderFormValues({
      providerId: " acme-saml ",
      issuer: " https://idp.example.test ",
      domain: "",
      providerType: "saml",
      samlConfig: {
        issuer: " urn:acme:idp ",
        entryPoint: " https://idp.example.test/sso ",
        cert: "CERT",
        callbackUrl:
          "https://app.example.test/api/auth/sso/saml2/sp/acs/{providerId}",
        spMetadata: {},
      },
    });

    expect(normalized).toMatchObject({
      providerId: "acme-saml",
      issuer: "https://idp.example.test",
      samlConfig: {
        issuer: "urn:acme:idp",
        entryPoint: "https://idp.example.test/sso",
        callbackUrl:
          "https://app.example.test/api/auth/sso/saml2/sp/acs/acme-saml",
      },
    });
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

describe("the SAML callback URL and the provider ID", () => {
  const origin = "https://app.example.test";

  it("shows a provider stored with the token under its ID, and leaves other URLs as they are", () => {
    expect(
      fillSamlCallbackUrl({
        callbackUrl: `${origin}/api/auth/sso/saml2/sp/acs/{providerId}`,
        providerId: "acme-saml",
      }),
    ).toBe(`${origin}/api/auth/sso/saml2/sp/acs/acme-saml`);
    expect(
      fillSamlCallbackUrl({
        callbackUrl: "https://proxy.example.test/saml/acs",
        providerId: "acme-saml",
      }),
    ).toBe("https://proxy.example.test/saml/acs");
  });

  it("holds the ID's place with a token until an ID is typed", () => {
    expect(defaultSamlCallbackUrl({ origin, providerId: "" })).toBe(
      "https://app.example.test/api/auth/sso/saml2/sp/acs/{providerId}",
    );
    expect(defaultSamlCallbackUrl({ origin, providerId: " acme " })).toBe(
      "https://app.example.test/api/auth/sso/saml2/sp/acs/acme",
    );
  });

  it("follows the ID as it is typed, changed and cleared", () => {
    let callbackUrl = defaultSamlCallbackUrl({ origin, providerId: "" });
    for (const [previousProviderId, providerId, ending] of [
      ["", "a", "a"],
      ["a", "acme", "acme"],
      ["acme", "acme-2", "acme-2"],
      ["acme-2", "", "{providerId}"],
    ]) {
      callbackUrl = followProviderIdInSamlCallbackUrl({
        callbackUrl,
        previousProviderId,
        providerId,
      });
      expect(callbackUrl).toBe(
        `https://app.example.test/api/auth/sso/saml2/sp/acs/${ending}`,
      );
    }
  });

  it("leaves a URL the admin wrote themselves alone", () => {
    for (const callbackUrl of [
      "https://proxy.example.test/saml/acs",
      "https://app.example.test/api/auth/sso/saml2/sp/acs/other-idp",
      "",
    ]) {
      expect(
        followProviderIdInSamlCallbackUrl({
          callbackUrl,
          previousProviderId: "acme",
          providerId: "acme-2",
        }),
      ).toBe(callbackUrl);
    }
  });
});
