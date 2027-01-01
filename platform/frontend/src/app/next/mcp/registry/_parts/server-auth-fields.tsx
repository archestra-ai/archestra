"use client";

import { DocsPage } from "@archestra/shared";
import { ExternalLink } from "lucide-react";
import { useState } from "react";
import { useController } from "react-hook-form";
import {
  AwsIamAuthFields,
  WorkloadGrantAuthFields,
} from "@/app/mcp/registry/_parts/mcp-catalog-form";
import type { McpCatalogFormValues } from "@/app/mcp/registry/_parts/mcp-catalog-form.types";
import type { McpCatalogFormState } from "@/app/mcp/registry/_parts/use-mcp-catalog-form";
import {
  type EnterpriseManagedConfigInput,
  EnterpriseManagedCredentialFields,
} from "@/components/enterprise-managed-credential-fields";
import { Checkbox } from "@/components/kit/checkbox";
import { Disclosure } from "@/components/kit/disclosure";
import { Field, Input } from "@/components/kit/field";
import { Select, type SelectOption } from "@/components/kit/select";
import { getFrontendDocsUrl, getVisibleDocsUrl } from "@/lib/docs/docs";

type AuthMethod = McpCatalogFormValues["authMethod"];

/**
 * How callers prove who they are to this server: the method, then only the
 * fields that method reads.
 */
export function ServerAuthFields({ state }: { state: McpCatalogFormState }) {
  const { authMethod } = state;
  const docsHref = getVisibleDocsUrl(
    getFrontendDocsUrl(
      DocsPage.McpAuthentication,
      "upstream-mcp-server-authentication",
    ),
  );
  return (
    <div className="flex flex-col gap-4">
      <Field label="Authentication">
        <Select
          aria-label="Authentication"
          options={authOptions(state)}
          value={authMethod}
          onValueChange={(value) =>
            state.handleAuthMethodChange(value as AuthMethod)
          }
          action={
            docsHref
              ? {
                  label: "Compare the methods",
                  icon: <ExternalLink aria-hidden />,
                  onSelect: () =>
                    window.open(docsHref, "_blank", "noopener,noreferrer"),
                }
              : undefined
          }
        />
      </Field>
      {authMethod === "oauth" && <OAuthFields state={state} />}
      {authMethod === "oauth_client_credentials" && (
        <>
          <TextField
            state={state}
            name="oauthConfig.tokenEndpoint"
            label="Token endpoint"
            placeholder="https://auth.example.com/oauth/token"
          />
          <TextField
            state={state}
            name="oauthConfig.authServerUrl"
            label="Authorization server URL"
            hint="Used to find the token endpoint when none is set."
            placeholder="https://auth.example.com"
            optional
          />
          <TextField
            state={state}
            name="oauthConfig.wellKnownUrl"
            label="Well-known metadata URL"
            placeholder="https://auth.example.com/.well-known/openid-configuration"
            optional
          />
          <TextField
            state={state}
            name="oauthConfig.audience"
            label="Default audience"
            hint="Each connection can override it."
            placeholder="https://api.example.com"
            optional
          />
          <TextField
            state={state}
            name="oauthConfig.scopes"
            label="Scopes"
            placeholder="read, write"
            optional
          />
        </>
      )}
      {authMethod === "bearer" && (
        <>
          <TextField
            state={state}
            name="authHeaderName"
            label="Header name"
            placeholder="Authorization"
            optional
          />
          <CheckboxField
            state={state}
            name="includeBearerPrefix"
            label="Send the token with a Bearer prefix"
          />
        </>
      )}
      {authMethod === "aws_iam" && <AwsIamAuthFields form={state.form} />}
      {authMethod === "workload_grant" && (
        <WorkloadGrantAuthFields form={state.form} />
      )}
      {(authMethod === "enterprise_managed" || authMethod === "idp_jwt") && (
        <IdentityProviderField state={state} />
      )}
      {authMethod === "enterprise_managed" && (
        <EnterpriseManagedCredentialFields
          value={
            (state.form.watch("enterpriseManagedConfig") as
              | EnterpriseManagedConfigInput
              | null
              | undefined) ?? null
          }
          onChange={(value) =>
            state.form.setValue("enterpriseManagedConfig", value, {
              shouldDirty: true,
            })
          }
        />
      )}
    </div>
  );
}

// ===

function OAuthFields({ state }: { state: McpCatalogFormState }) {
  const { form, hasSavedClientSecret, requiresOAuthClientCredentials } = state;
  const errors = form.formState.errors.oauthConfig;
  const overrides = form.watch("oauthConfig");
  const [open, setOpen] = useState(() =>
    OVERRIDE_FIELDS.some(({ key }) => !!overrides?.[key]),
  );
  // A problem in a closed part opens it, so its message can be read.
  const hasErrors = OVERRIDE_FIELDS.some(({ key }) => !!errors?.[key]);
  return (
    <>
      {state.currentServerType === "local" && (
        <TextField
          state={state}
          name="oauthConfig.oauthServerUrl"
          label="OAuth server URL"
          hint="The issuer's base URL, not its token endpoint."
          placeholder="https://auth.example.com"
        />
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField
          state={state}
          name="oauthConfig.client_id"
          label="Client ID"
          optional={!requiresOAuthClientCredentials}
        />
        <TextField
          state={state}
          name="oauthConfig.client_secret"
          label="Client secret"
          optional={!requiresOAuthClientCredentials}
          placeholder={
            hasSavedClientSecret ? "Saved, leave blank to keep" : undefined
          }
          secret
        />
      </div>
      <TextField
        state={state}
        name="oauthConfig.redirect_uris"
        label="Callback URLs"
        placeholder={`${window.location.origin}/oauth-callback`}
      />
      <TextField
        state={state}
        name="oauthConfig.scopes"
        label="Scopes"
        hint="Left blank, the scopes the server publishes are requested."
        placeholder="read, write"
        optional
      />
      <Disclosure
        title="Override discovery"
        open={open || hasErrors}
        onOpenChange={setOpen}
      >
        <div className="flex flex-col gap-4">
          {OVERRIDE_FIELDS.map(({ key, ...field }) => (
            <TextField
              key={key}
              state={state}
              name={`oauthConfig.${key}`}
              optional
              {...field}
            />
          ))}
          <CheckboxField
            state={state}
            name="oauthConfig.supports_resource_metadata"
            label="The server publishes OAuth resource metadata"
          />
        </div>
      </Disclosure>
    </>
  );
}

const OVERRIDE_FIELDS = [
  {
    key: "authServerUrl",
    label: "Authorization server URL",
    placeholder: "https://auth.example.com",
  },
  {
    key: "authorizationEndpoint",
    label: "Authorization endpoint",
    hint: "Set together with the token endpoint.",
    placeholder: "https://auth.example.com/oauth/authorize",
  },
  {
    key: "tokenEndpoint",
    label: "Token endpoint",
    placeholder: "https://auth.example.com/oauth/token",
  },
  {
    key: "wellKnownUrl",
    label: "Well-known metadata URL",
    placeholder: "https://auth.example.com/.well-known/openid-configuration",
  },
  {
    key: "resource",
    label: "Protected resource",
    placeholder: "https://api.example.com",
  },
  {
    key: "additional_scopes",
    label: "Additional scopes",
    hint: "Clear offline_access for a provider that rejects it.",
    placeholder: "offline_access",
  },
] as const;

type TextFieldName =
  | "authHeaderName"
  | `oauthConfig.${
      | "oauthServerUrl"
      | "client_id"
      | "client_secret"
      | "redirect_uris"
      | "scopes"
      | "audience"
      | (typeof OVERRIDE_FIELDS)[number]["key"]}`;

function TextField({
  state,
  name,
  label,
  hint,
  placeholder,
  optional,
  secret,
}: {
  state: McpCatalogFormState;
  name: TextFieldName;
  label: string;
  hint?: string;
  placeholder?: string;
  optional?: boolean;
  secret?: boolean;
}) {
  const { field, fieldState } = useController({
    control: state.form.control,
    name,
  });
  return (
    <Field
      label={label}
      hint={hint}
      optional={optional}
      error={fieldState.error?.message}
    >
      <Input
        {...field}
        value={field.value ?? ""}
        placeholder={placeholder}
        className="font-mono"
        autoComplete="off"
        secret={secret}
      />
    </Field>
  );
}

function CheckboxField({
  state,
  name,
  label,
}: {
  state: McpCatalogFormState;
  name: "includeBearerPrefix" | "oauthConfig.supports_resource_metadata";
  label: string;
}) {
  const { field } = useController({ control: state.form.control, name });
  return (
    <Checkbox
      label={label}
      checked={!!field.value}
      onCheckedChange={(checked) => field.onChange(checked === true)}
    />
  );
}

function IdentityProviderField({ state }: { state: McpCatalogFormState }) {
  const { field, fieldState } = useController({
    control: state.form.control,
    name: "enterpriseManagedConfig.identityProviderId",
  });
  return (
    <Field
      label="Identity provider"
      hint="The one the MCP gateway signs this caller in with."
      error={fieldState.error?.message}
    >
      <Select
        aria-label="Identity provider"
        placeholder="Choose an identity provider"
        options={state.oidcIdentityProviders.map((provider) => ({
          value: provider.id,
          label: provider.providerId,
          description: provider.issuer,
        }))}
        value={field.value || null}
        onValueChange={field.onChange}
      />
    </Field>
  );
}

/** The methods this server can use; one that can't be chosen says why. */
function authOptions(state: McpCatalogFormState): SelectOption[] {
  const remote = state.currentServerType === "remote";
  const noLicense = !state.isEnterpriseCoreEnabled;
  const providerBlocked = noLicense || !state.hasOidcIdentityProviders;
  const providerBadge = noLicense
    ? "Enterprise"
    : state.hasOidcIdentityProviders
      ? undefined
      : "No OIDC provider set up";
  const options: (SelectOption & { hidden?: boolean })[] = [
    {
      value: "none",
      label: "None",
      description: remote
        ? "The server is public"
        : "Credentials come from environment variables",
    },
    {
      value: "oauth",
      label: "OAuth 2.1",
      description: "Each person signs in",
      badge: "Recommended",
    },
    {
      value: "auth_header",
      label: "Token header",
      description: "Asks for a token when connecting",
      hidden: !remote && state.currentTransportType !== "streamable-http",
    },
    {
      value: "oauth_client_credentials",
      label: "OAuth 2.0 client credentials",
      description: "Server to server, nobody signs in",
      hidden: !remote,
    },
    {
      value: "enterprise_managed",
      label: "Identity provider token exchange",
      description: "Trades the caller's token for one this server takes",
      disabled: providerBlocked,
      badge: providerBadge,
    },
    {
      value: "idp_jwt",
      label: "Identity provider JWT",
      description: "Passes the caller's own token through",
      disabled: providerBlocked,
      badge: providerBadge,
    },
    {
      value: "aws_iam",
      label: "AWS IAM (SigV4)",
      description: "Each agent assumes an IAM role",
      disabled: noLicense,
      badge: noLicense ? "Enterprise" : undefined,
      hidden: !remote,
    },
    {
      value: "workload_grant",
      label: "Workload Authorization Grant",
      description: "Each agent signs in with a grant naming it",
      disabled: noLicense,
      badge: noLicense ? "Enterprise" : undefined,
      hidden: !remote,
    },
    {
      value: "bearer",
      label: "Access token header (legacy)",
      description: "Asks for a token when connecting",
      hidden: state.authMethod !== "bearer",
    },
  ];
  return options
    .filter((option) => !option.hidden || option.value === state.authMethod)
    .map(({ hidden: _hidden, ...option }) => option);
}
