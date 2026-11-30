// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import {
  hasSamlSignOnTarget,
  type IdentityProviderFormValues,
  isHttpUrl,
} from "@archestra/shared";
import type { FieldErrors, FieldPath } from "react-hook-form";
import type { IdentityProviderDialogSection } from "./identity-provider-wizard-shell.ee";
import { hasTemplateSyntaxError } from "./sso-template-engine.ee";

/** One field the form refuses, with the sentence shown under it. */
interface IdentityProviderFieldIssue {
  path: FieldPath<IdentityProviderFormValues>;
  message: string;
}

/**
 * The provider as the server stores it, when the form edits one. A value kept
 * as stored is not checked: a provider saved before these rules stays
 * editable, and only what the admin types or changes has to pass.
 */
export type StoredIdentityProviderValues = Partial<
  Pick<
    IdentityProviderFormValues,
    "providerId" | "issuer" | "roleMapping" | "teamSyncConfig"
  >
> & {
  oidcConfig?: Partial<NonNullable<IdentityProviderFormValues["oidcConfig"]>>;
  samlConfig?: Partial<NonNullable<IdentityProviderFormValues["samlConfig"]>>;
};

/**
 * What the form can tell is wrong before anything is sent, every field at
 * once. Without these checks the admin learned of one problem per save, from
 * a server error that named internal fields ("OIDC discovery endpoint
 * "not a url/.well-known/openid-configuration" is not a valid URL").
 */
export function findIdentityProviderFieldIssues(
  data: IdentityProviderFormValues,
  stored?: StoredIdentityProviderValues | null,
): IdentityProviderFieldIssue[] {
  const issues: IdentityProviderFieldIssue[] = [];
  const add = (path: FieldPath<IdentityProviderFormValues>, message: string) =>
    issues.push({ path, message });
  const keptAsStored = (storedValue: unknown, value: string) =>
    stored != null && text(storedValue) === value;

  const providerId = text(data.providerId);
  if (
    providerId &&
    !keptAsStored(stored?.providerId, providerId) &&
    !PROVIDER_ID_PATTERN.test(providerId)
  ) {
    // The ID is a path segment of the callback URLs.
    add(
      "providerId",
      "Use letters, numbers, dots, hyphens and underscores, without spaces",
    );
  }

  const issuer = text(data.issuer);
  if (issuer && !keptAsStored(stored?.issuer, issuer) && !isHttpUrl(issuer)) {
    add(
      "issuer",
      "Enter the issuer as a URL that starts with https:// or http://",
    );
  }

  if (data.providerType === "oidc") {
    const oidcConfig = data.oidcConfig;
    if (!text(oidcConfig?.clientId)) {
      add("oidcConfig.clientId", "Client ID is required");
    }
    const clientSecret = oidcConfig?.clientSecret ?? "";
    if (!stored && !text(clientSecret)) {
      add("oidcConfig.clientSecret", "Client secret is required");
    } else if (clientSecret.length > 0 && !text(clientSecret)) {
      // On an edit a blank box keeps the stored secret; spaces are a typo.
      add("oidcConfig.clientSecret", "Client secret cannot be only spaces");
    }
    for (const field of OIDC_URL_FIELDS) {
      const value = text(oidcConfig?.[field]);
      if (
        value &&
        !keptAsStored(stored?.oidcConfig?.[field], value) &&
        !isHttpUrl(value)
      ) {
        add(`oidcConfig.${field}`, URL_MESSAGE);
      }
    }
  }

  if (data.providerType === "saml") {
    const samlConfig = data.samlConfig;
    const entryPoint = text(samlConfig?.entryPoint);
    // The API's own rule, read with what the boxes hold once trimmed. A
    // provider registered through the API may keep its sign-on service list
    // instead of either box; it is sent back as stored.
    const hasSignOnTarget = hasSamlSignOnTarget({
      idpMetadata: {
        metadata: text(samlConfig?.idpMetadata?.metadata),
        singleSignOnService: samlConfig?.idpMetadata?.singleSignOnService,
      },
    });
    if (!entryPoint && !hasSignOnTarget) {
      add(
        "samlConfig.entryPoint",
        "Enter the SSO entry point URL, or paste the IdP metadata XML below",
      );
    } else if (
      entryPoint &&
      !keptAsStored(stored?.samlConfig?.entryPoint, entryPoint) &&
      !isHttpUrl(entryPoint)
    ) {
      add("samlConfig.entryPoint", URL_MESSAGE);
    }
    const callbackUrl = text(samlConfig?.callbackUrl);
    if (
      callbackUrl &&
      !keptAsStored(stored?.samlConfig?.callbackUrl, callbackUrl) &&
      !isHttpUrl(callbackUrl)
    ) {
      add("samlConfig.callbackUrl", URL_MESSAGE);
    }
  }

  return issues;
}

/**
 * The role-mapping rules and the groups template that Handlebars cannot
 * parse. Saving one used to answer "updated successfully" while the preview
 * beside it showed the parse error.
 */
export async function findIdentityProviderTemplateIssues(
  data: IdentityProviderFormValues,
  stored?: StoredIdentityProviderValues | null,
): Promise<IdentityProviderFieldIssue[]> {
  const issues: IdentityProviderFieldIssue[] = [];
  const storedRules = new Set(
    (stored?.roleMapping?.rules ?? []).map((rule) => rule.expression),
  );
  for (const [index, rule] of (data.roleMapping?.rules ?? []).entries()) {
    const expression = rule?.expression ?? "";
    if (
      expression.trim() &&
      !storedRules.has(expression) &&
      (await hasTemplateSyntaxError(expression))
    ) {
      issues.push({
        path: `roleMapping.rules.${index}.expression`,
        message: TEMPLATE_MESSAGE,
      });
    }
  }
  const groupsExpression = data.teamSyncConfig?.groupsExpression ?? "";
  if (
    groupsExpression.trim() &&
    groupsExpression !== stored?.teamSyncConfig?.groupsExpression &&
    (await hasTemplateSyntaxError(groupsExpression))
  ) {
    issues.push({
      path: "teamSyncConfig.groupsExpression",
      message: TEMPLATE_MESSAGE,
    });
  }
  return issues;
}

/** Every field error of the form, in field order, with its dialog section. */
export function listIdentityProviderFormIssues(
  errors: FieldErrors<IdentityProviderFormValues>,
) {
  return collectIssues(errors).map((issue) => {
    const path = issue.path as FieldPath<IdentityProviderFormValues>;
    return { ...issue, path, section: sectionOf(path) };
  });
}

// === Internal helpers ===

function sectionOf(path: string): IdentityProviderDialogSection {
  if (path.startsWith("roleMapping")) return "role-mapping";
  if (path.startsWith("teamSyncConfig")) return "team-sync";
  if (
    path.startsWith("oidcConfig.mapping") ||
    path === "oidcConfig.overrideUserInfo" ||
    path.startsWith("samlConfig.mapping")
  )
    return "attribute-mapping";
  if (path.startsWith("oidcConfig.enterpriseManagedCredentials"))
    return "enterprise-managed-credentials";
  return "general";
}

function collectIssues(
  value: unknown,
  path = "",
): Array<{ path: string; message: string }> {
  if (!value || typeof value !== "object") return [];
  if ("message" in value && typeof value.message === "string")
    return [{ path, message: value.message }];
  return Object.entries(value).flatMap(([key, child]) =>
    key === "ref" || key === "types"
      ? []
      : collectIssues(child, path ? `${path}.${key}` : key),
  );
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

const PROVIDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const URL_MESSAGE = "Enter a URL that starts with https:// or http://";

const TEMPLATE_MESSAGE =
  "This template has a syntax error. The preview below shows where.";

const OIDC_URL_FIELDS = [
  "discoveryEndpoint",
  "authorizationEndpoint",
  "tokenEndpoint",
  "userInfoEndpoint",
  "jwksEndpoint",
] as const;
