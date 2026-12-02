// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import type { IdentityProviderFormValues } from "@archestra/shared";
import { describe, expect, it } from "vitest";
import { identityProviderFormResolver } from "./identity-provider-form-resolver.ee";
import {
  findIdentityProviderFieldIssues,
  findIdentityProviderTemplateIssues,
  listIdentityProviderFormIssues,
} from "./identity-provider-form-validation.ee";

const BROKEN_RULE = "{{#if (includes groups 'platform-admins'}}broken";
const VALID_RULE = '{{#includes groups "admins"}}true{{/includes}}';

function oidc(
  overrides: Partial<Omit<IdentityProviderFormValues, "oidcConfig">> & {
    oidcConfig?: Partial<NonNullable<IdentityProviderFormValues["oidcConfig"]>>;
  } = {},
): IdentityProviderFormValues {
  const { oidcConfig, ...rest } = overrides;
  return {
    providerId: "acme-idp",
    issuer: "https://idp.example.test",
    domain: "",
    providerType: "oidc",
    oidcConfig: {
      issuer: "https://idp.example.test",
      pkce: true,
      clientId: "client",
      clientSecret: "secret",
      discoveryEndpoint: "",
      ...oidcConfig,
    },
    ...rest,
  };
}

function saml(
  samlConfig: Partial<NonNullable<IdentityProviderFormValues["samlConfig"]>>,
): IdentityProviderFormValues {
  return {
    providerId: "acme-saml",
    issuer: "https://idp.example.test",
    domain: "",
    providerType: "saml",
    samlConfig: {
      issuer: "urn:acme",
      entryPoint: "https://idp.example.test/sso",
      cert: "CERT",
      callbackUrl:
        "https://app.example.test/api/auth/sso/saml2/sp/acs/acme-saml",
      spMetadata: {},
      ...samlConfig,
    },
  };
}

const paths = (issues: Array<{ path: string }>) =>
  issues.map((issue) => issue.path);

describe("findIdentityProviderFieldIssues", () => {
  it("accepts a filled-in provider", () => {
    expect(findIdentityProviderFieldIssues(oidc())).toEqual([]);
    expect(findIdentityProviderFieldIssues(saml({}))).toEqual([]);
  });

  it("reports every wrong OIDC field at once, in the form's own words", () => {
    const issues = findIdentityProviderFieldIssues(
      oidc({
        providerId: "B Bad ID / with spaces?",
        issuer: "not a url",
        oidcConfig: {
          clientId: "   ",
          clientSecret: "   ",
          authorizationEndpoint: "javascript:alert(1)",
          tokenEndpoint: "https://idp.example.test/token",
          jwksEndpoint: "idp.example.test/jwks",
        },
      }),
    );

    expect(issues).toEqual([
      {
        path: "providerId",
        message:
          "Use letters, numbers, dots, hyphens and underscores, without spaces",
      },
      {
        path: "issuer",
        message:
          "Enter the issuer as a URL that starts with https:// or http://",
      },
      { path: "oidcConfig.clientId", message: "Client ID is required" },
      { path: "oidcConfig.clientSecret", message: "Client secret is required" },
      {
        path: "oidcConfig.authorizationEndpoint",
        message: "Enter a URL that starts with https:// or http://",
      },
      {
        path: "oidcConfig.jwksEndpoint",
        message: "Enter a URL that starts with https:// or http://",
      },
    ]);
  });

  it("on an edit, a blank secret keeps the stored one, and values kept as stored are not checked", () => {
    const stored = {
      providerId: "Legacy ID with spaces",
      issuer: "legacy-issuer",
      oidcConfig: { authorizationEndpoint: "legacy/authorize" },
    };
    const kept = oidc({
      providerId: "Legacy ID with spaces",
      issuer: "legacy-issuer",
      oidcConfig: {
        clientSecret: "",
        authorizationEndpoint: "legacy/authorize",
      },
    });

    expect(findIdentityProviderFieldIssues(kept, stored)).toEqual([]);
    expect(
      paths(
        findIdentityProviderFieldIssues(
          {
            ...kept,
            issuer: "another-bad-issuer",
            oidcConfig: {
              ...kept.oidcConfig,
              pkce: true,
              issuer: "",
              clientId: "client",
              discoveryEndpoint: "",
              clientSecret: "  ",
              authorizationEndpoint: "changed/authorize",
            },
          },
          stored,
        ),
      ),
    ).toEqual([
      "issuer",
      "oidcConfig.clientSecret",
      "oidcConfig.authorizationEndpoint",
    ]);
  });

  it("asks SAML for a sign-on target: an entry point URL or the IdP metadata", () => {
    expect(findIdentityProviderFieldIssues(saml({ entryPoint: "" }))).toEqual([
      {
        path: "samlConfig.entryPoint",
        message:
          "Enter the SSO entry point URL, or paste the IdP metadata XML below",
      },
    ]);
    expect(
      findIdentityProviderFieldIssues(
        saml({ entryPoint: "", idpMetadata: { metadata: "<xml/>" } }),
      ),
    ).toEqual([]);
    expect(
      paths(
        findIdentityProviderFieldIssues(
          saml({ entryPoint: "not a url", callbackUrl: "also not a url" }),
        ),
      ),
    ).toEqual(["samlConfig.entryPoint", "samlConfig.callbackUrl"]);
  });

  it("accepts every SAML sign-on target the API accepts, so a provider registered there stays editable", () => {
    // The form has no field for the sign-on service list; a provider that
    // holds only that is sent back as stored and must not be refused.
    const viaApi = saml({
      entryPoint: "",
      idpMetadata: {
        singleSignOnService: [
          {
            Binding: "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect",
            Location: "https://idp.example.test/sso",
          },
        ],
      },
    });

    expect(findIdentityProviderFieldIssues(viaApi)).toEqual([]);
    expect(
      findIdentityProviderFieldIssues(viaApi, {
        samlConfig: viaApi.samlConfig,
      }),
    ).toEqual([]);
    // An empty list is no target, and neither is a box of spaces.
    expect(
      paths(
        findIdentityProviderFieldIssues(
          saml({
            entryPoint: " ",
            idpMetadata: { metadata: "  ", singleSignOnService: [] },
          }),
        ),
      ),
    ).toEqual(["samlConfig.entryPoint"]);
  });
});

describe("findIdentityProviderTemplateIssues", () => {
  it("names each rule and the groups template that Handlebars cannot parse", async () => {
    const issues = await findIdentityProviderTemplateIssues(
      oidc({
        roleMapping: {
          rules: [
            { expression: VALID_RULE, role: "member" },
            { expression: BROKEN_RULE, role: "admin" },
          ],
        },
        teamSyncConfig: { groupsExpression: "{{#each roles}}" },
      }),
    );

    expect(paths(issues)).toEqual([
      "roleMapping.rules.1.expression",
      "teamSyncConfig.groupsExpression",
    ]);
    expect(issues[0].message).toBe(
      "This template has a syntax error. The preview below shows where.",
    );
  });

  it("leaves a rule the provider already stores alone, and checks it once it is edited", async () => {
    const stored = {
      roleMapping: { rules: [{ expression: BROKEN_RULE, role: "member" }] },
    };

    expect(
      await findIdentityProviderTemplateIssues(
        oidc({ roleMapping: stored.roleMapping }),
        stored,
      ),
    ).toEqual([]);
    expect(
      paths(
        await findIdentityProviderTemplateIssues(
          oidc({
            roleMapping: {
              rules: [{ expression: `${BROKEN_RULE} `, role: "member" }],
            },
          }),
          stored,
        ),
      ),
    ).toEqual(["roleMapping.rules.0.expression"]);
  });
});

describe("identityProviderFormResolver", () => {
  it("returns the schema's errors and the form's own together, each under its field and section", async () => {
    const result = await identityProviderFormResolver()(
      oidc({
        providerId: "",
        issuer: "not a url",
        roleMapping: { rules: [{ expression: BROKEN_RULE, role: "member" }] },
      }),
      undefined,
      { fields: {}, shouldUseNativeValidation: false },
    );

    expect(listIdentityProviderFormIssues(result.errors)).toEqual([
      {
        path: "providerId",
        message: "Provider ID is required",
        section: "general",
      },
      {
        path: "issuer",
        message:
          "Enter the issuer as a URL that starts with https:// or http://",
        section: "general",
      },
      {
        path: "roleMapping.rules.0.expression",
        message:
          "This template has a syntax error. The preview below shows where.",
        section: "role-mapping",
      },
    ]);
  });

  it("passes a valid provider through with its values", async () => {
    const values = oidc({
      roleMapping: { rules: [{ expression: VALID_RULE, role: "member" }] },
    });
    const result = await identityProviderFormResolver()(values, undefined, {
      fields: {},
      shouldUseNativeValidation: false,
    });

    expect(result.errors).toEqual({});
    expect(result.values).toMatchObject({ providerId: "acme-idp" });
  });
});
