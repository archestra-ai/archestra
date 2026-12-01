"use client";
import {
  type archestraApiTypes,
  getResourceNameFieldProblem,
  parseRedirectUriLines,
  RESOURCE_NAME_RULES,
} from "@archestra/shared";
import type { OAuthClientScope } from "@archestra/shared/oauth";
import { useMutation } from "@tanstack/react-query";
import { Bot, Network, Workflow } from "lucide-react";
import { type RefObject, useEffect, useReducer } from "react";
import { type Resolver, type UseFormReturn, useWatch } from "react-hook-form";
import { AdvancedLabelsSection } from "@/components/advanced-labels-section";
import type { ProfileLabelsRef } from "@/components/agent-labels";
import type { AgentSelectorAgent } from "@/components/agent-selector";
import {
  AutoRoutersField,
  useCanSetAutoRouters,
} from "@/components/credential-billing/auto-routers-field";
import {
  BudgetFields,
  UsersPayNotice,
} from "@/components/credential-billing/budget-fields";
import {
  ModelPoolsField,
  useCanSetModelPools,
} from "@/components/credential-billing/model-pools-field";
import { ProviderKeyList } from "@/components/credential-billing/provider-key-list";
import type { LlmProviderApiKeyResponse } from "@/components/llm-provider-api-key-form";
import { RedirectUrisField } from "@/components/oauth-client-form-fields";
import { GatewayPicker } from "@/components/oauth-client/gateway-picker";
import { OAuthServiceAccountField } from "@/components/oauth-client/service-account-field";
import { ProviderAccessField } from "@/components/provider-access-field";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { fetchAgentOptionIds } from "@/lib/agent-options.query";
import { useScopedCapabilities } from "@/lib/auth/auth.query";

export type OAuthClientFormValues =
  archestraApiTypes.CreateOauthClientData["body"] & {
    redirectUrisText: string;
  };
/** What a form hands {@link oauthClientFormResolver} as `useForm`'s `context`. */
export type OAuthClientFormContext = {
  /** The redirect URIs of the client being edited, which are not re-checked. */
  storedRedirectUris?: readonly string[];
  /**
   * The name of the client being edited. Left as it is, it is not held
   * against the name rule: a client saved before the rule, with a blank
   * name, can still have its other fields saved.
   */
  storedName?: string;
  /** Already-loaded OAuth clients, for catching duplicate names before save. */
  existingClients?: readonly { id: string; name: string }[];
  editingId?: string;
};
export const oauthCapabilities = [
  {
    scope: "mcp",
    label: "MCP Gateway",
    description: "Use tools through the gateways you select.",
    icon: Network,
  },
  {
    scope: "a2a",
    label: "A2A",
    description: "Call the agents you select.",
    icon: Workflow,
  },
  {
    scope: "llm:proxy",
    label: "LLM Proxy",
    description: "Send inference requests through provider keys.",
    icon: Bot,
  },
] as const;

export function OAuthClientScopePicker({
  value,
  onChange,
  disabled,
  error,
}: {
  disabled?: boolean;
  value: OAuthClientScope[];
  onChange: (value: OAuthClientScope[]) => void;
  /** Why the selection cannot be saved, shown under the choices. */
  error?: string;
}) {
  return (
    <fieldset
      className="space-y-2"
      aria-invalid={error ? true : undefined}
      aria-describedby={error ? "oauth-scope-error" : undefined}
    >
      <legend className="text-sm font-medium">What can it access?</legend>
      <p className="text-xs text-muted-foreground">
        Select every capability this application needs.
      </p>
      <div className="grid gap-2 sm:grid-cols-3">
        {oauthCapabilities.map(({ scope, label, description, icon: Icon }) => (
          <Label
            key={scope}
            htmlFor={`oauth-scope-${scope}`}
            className="flex cursor-pointer items-start gap-2 rounded-lg border p-3 font-normal has-[[data-state=checked]]:border-primary has-[[data-state=checked]]:bg-primary/5"
          >
            <Checkbox
              id={`oauth-scope-${scope}`}
              disabled={disabled}
              checked={value.includes(scope)}
              onCheckedChange={(checked) =>
                onChange(
                  checked
                    ? [...value, scope]
                    : value.filter((item) => item !== scope),
                )
              }
              className="mt-0.5"
            />
            <span className="space-y-1">
              <span className="flex items-center gap-1.5 font-medium">
                <Icon className="size-4" />
                <span>{label}</span>
              </span>
              <span className="block text-xs text-muted-foreground leading-relaxed">
                {description}
              </span>
            </span>
          </Label>
        ))}
      </div>
      {error && (
        <p id="oauth-scope-error" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </fieldset>
  );
}

export function OAuthClientAccessFields({
  form,
  gateways,
  remoteGateways = false,
  providerApiKeys,
  showServiceAccount = true,
  providerAccessSurface = "edit",
  storedRedirectUris,
}: {
  form: UseFormReturn<OAuthClientFormValues>;
  gateways: AgentSelectorAgent[];
  remoteGateways?: boolean;
  providerApiKeys: archestraApiTypes.GetLlmProviderApiKeysResponses["200"];
  showServiceAccount?: boolean;
  providerAccessSurface?: "create" | "edit";
  /** The redirect URIs of the client being edited, which are not re-checked. */
  storedRedirectUris?: readonly string[];
}) {
  const values = useWatch({
    control: form.control,
    compute: (current) => current,
  });
  const userMode = values.grantType === "authorization_code";
  const targets = gateways.filter(
    (agent) =>
      values.scopes.includes("mcp") ||
      (agent.agentType === "agent" && values.scopes.includes("a2a")),
  );
  // What the last save attempt refused, shown under the field it is about
  // until that field changes (see `oauthClientFormResolver`).
  const errors = form.formState.errors;
  return (
    <div className="space-y-5">
      {showServiceAccount && !userMode && (
        <OAuthServiceAccountField
          clientType={
            values.scopes.includes("mcp") || values.scopes.includes("a2a")
              ? "mcp"
              : "llm"
          }
          value={values.serviceAccountId ?? null}
          onChange={(serviceAccountId) =>
            form.setValue("serviceAccountId", serviceAccountId, {
              shouldDirty: true,
            })
          }
        />
      )}
      {userMode && (
        <RedirectUrisField
          storedUris={storedRedirectUris}
          value={values.redirectUrisText}
          error={errors.redirectUrisText?.message}
          onChange={(value) => {
            form.clearErrors("redirectUrisText");
            form.setValue("redirectUrisText", value, { shouldDirty: true });
          }}
        />
      )}
      {values.scopes.some((scope) => scope === "mcp" || scope === "a2a") && (
        <GatewayPicker
          label={
            userMode
              ? "Additional gateways and agents (optional)"
              : "Gateways and agents"
          }
          description={
            userMode
              ? "Users keep their own access. Selected targets are added for every user."
              : undefined
          }
          gateways={targets}
          remoteFilters={
            remoteGateways
              ? {
                  agentTypes: values.scopes.includes("mcp")
                    ? ["mcp_gateway", "agent"]
                    : ["agent"],
                }
              : undefined
          }
          value={values.allowedGatewayIds ?? []}
          error={errors.allowedGatewayIds?.message}
          onValueChange={(value) => {
            form.clearErrors("allowedGatewayIds");
            form.setValue("allowedGatewayIds", value, { shouldDirty: true });
          }}
        />
      )}
      <OAuthClientProviderAccessFields
        form={form}
        providerApiKeys={providerApiKeys}
        providerAccessSurface={providerAccessSurface}
      />
    </div>
  );
}

export function OAuthClientAdvancedFields({
  form,
  labelsRef,
}: {
  form: UseFormReturn<OAuthClientFormValues>;
  labelsRef: React.Ref<ProfileLabelsRef>;
}) {
  const values = useWatch({
    control: form.control,
    compute: (current) => current,
  });
  const userMode = values.grantType === "authorization_code";

  return (
    <div className="space-y-5">
      {!userMode && (
        <OAuthServiceAccountField
          clientType={
            values.scopes.includes("mcp") || values.scopes.includes("a2a")
              ? "mcp"
              : "llm"
          }
          value={values.serviceAccountId ?? null}
          onChange={(serviceAccountId) =>
            form.setValue("serviceAccountId", serviceAccountId, {
              shouldDirty: true,
            })
          }
        />
      )}
      {values.scopes.includes("llm:proxy") && (
        <section aria-label="Budget" className="space-y-4">
          <h3 className="font-medium text-sm">Budget</h3>
          {userMode && <UsersPayNotice />}
          <BudgetFields
            layout="plain"
            subject="client"
            idPrefix="oauth-client-budget"
            showBillingTeam={!userMode}
            billingTeamId={values.billingTeamId ?? null}
            onBillingTeamIdChange={(value) =>
              form.setValue("billingTeamId", value, { shouldDirty: true })
            }
            spendCap={values.spendCap ?? null}
            onSpendCapChange={(value) =>
              form.setValue("spendCap", value, { shouldDirty: true })
            }
          />
        </section>
      )}
      <AdvancedLabelsSection
        ref={labelsRef}
        attributionSource={
          values.scopes.includes("llm:proxy") && !userMode
            ? "credential"
            : undefined
        }
        labels={values.labels ?? []}
        onLabelsChange={(labels) =>
          form.setValue("labels", labels, { shouldDirty: true })
        }
      />
    </div>
  );
}

/**
 * The heading of the section {@link OAuthClientAdvancedFields} fills, named
 * after what that section holds for these values: a client that signs in for
 * its users has no service account, and only an LLM Proxy client has a budget.
 */
export function describeOauthClientAdvancedSection(
  values: Pick<OAuthClientFormValues, "grantType" | "scopes">,
): { title: string; description: string } {
  const userMode = values.grantType === "authorization_code";
  const llm = values.scopes.includes("llm:proxy");
  const parts = [
    ...(userMode
      ? []
      : [
          {
            name: "identity",
            holds: "the service account whose permissions the client uses",
          },
        ]),
    ...(llm
      ? [
          {
            name: "budget",
            holds: userMode
              ? "a cap on its LLM spend"
              : "what its LLM spend is charged to",
          },
        ]
      : []),
    { name: "labels", holds: "labels for filtering" },
  ];
  return {
    title: capitalize(joinWithAnd(parts.map((part) => part.name))),
    description: `Optional. ${capitalize(joinWithAnd(parts.map((part) => part.holds)))}.`,
  };
}

export function oauthClientFormBody(
  values: OAuthClientFormValues,
  gateways: AgentSelectorAgent[],
): archestraApiTypes.CreateOauthClientData["body"] {
  const allowed = new Set(
    gateways
      .filter(
        (agent) =>
          values.scopes.includes("mcp") ||
          (agent.agentType === "agent" && values.scopes.includes("a2a")),
      )
      .map((agent) => agent.id),
  );
  return {
    name: values.name.trim(),
    icon: values.icon ?? null,
    grantType: values.grantType,
    scopes: values.scopes,
    includeFutureProviders:
      values.grantType === "client_credentials" &&
      values.scopes.includes("llm:proxy") &&
      !!values.includeFutureProviders,
    allowedGatewayIds: (values.allowedGatewayIds ?? []).filter(
      (id) =>
        values.scopes.some((scope) => scope === "mcp" || scope === "a2a") &&
        (!gateways.some((agent) => agent.id === id) || allowed.has(id)),
    ),
    ...(values.grantType === "authorization_code"
      ? {
          redirectUris: parseRedirectUriLines(values.redirectUrisText).uris,
        }
      : {
          providerApiKeys: values.providerApiKeys,
          modelPoolIds: values.modelPoolIds,
          autoRouterIds: values.autoRouterIds,
          billingTeamId: values.billingTeamId,
          serviceAccountId: values.serviceAccountId,
        }),
    labels: values.labels,
    initialGrants: values.initialGrants,
    spendCap: values.spendCap,
  };
}

/** A new client's starting values: an LLM client or an MCP/A2A one. */
export function newOauthClientFormValues(params?: {
  clientType?: "mcp" | "llm";
  allowedGatewayIds?: string[];
  providerApiKeys?: OAuthClientFormValues["providerApiKeys"];
}): OAuthClientFormValues {
  return {
    name: "",
    icon: null,
    serviceAccountId: null,
    grantType: "client_credentials",
    scopes: params?.clientType === "llm" ? ["llm:proxy"] : ["mcp", "a2a"],
    providerApiKeys: params?.providerApiKeys ?? [],
    includeFutureProviders: false,
    allowedGatewayIds: params?.allowedGatewayIds ?? [],
    redirectUrisText: "",
    spendCap: null,
    billingTeamId: null,
    labels: [],
    initialGrants: [],
  };
}

/** An existing client as the edit form's values. */
export function oauthClientFormValuesFrom(
  client: archestraApiTypes.GetOauthClientResponses["200"],
): OAuthClientFormValues {
  return {
    serviceAccountId: client.serviceAccountId ?? null,
    name: client.name,
    icon: client.icon ?? null,
    includeFutureProviders: client.includeFutureProviders ?? false,
    grantType: client.grantType,
    scopes: client.scopes,
    allowedGatewayIds: client.allowedGatewayIds,
    providerApiKeys: client.providerApiKeys.map(
      ({ provider, providerApiKeyId }) => ({ provider, providerApiKeyId }),
    ),
    modelPoolIds: client.modelPoolIds,
    autoRouterIds: client.autoRouterIds,
    redirectUrisText: client.redirectUris.join("\n"),
    labels: client.labels,
    billingTeamId: client.billingTeam?.id ?? null,
    spendCap: client.spendCap
      ? {
          limitValue: client.spendCap.limitValue,
          cleanupInterval: client.spendCap.cleanupInterval,
        }
      : null,
  };
}

/**
 * The update body for an edited client. Fields that need their own
 * permission (the service account, billing, pools and routers) are sent only
 * when changed, so saving a rename does not require those permissions.
 */
export async function oauthClientUpdateBody(params: {
  values: OAuthClientFormValues;
  dirtyFields: Partial<Record<keyof OAuthClientFormValues, unknown>>;
  gateways?: AgentSelectorAgent[];
}): Promise<archestraApiTypes.UpdateOauthClientData["body"]> {
  const { initialGrants: _initial, ...body } = await resolveOauthClientFormBody(
    params.values,
    params.gateways,
  );
  const { dirtyFields } = params;
  if (!dirtyFields.serviceAccountId) delete body.serviceAccountId;
  if (!dirtyFields.spendCap) delete body.spendCap;
  if (!dirtyFields.billingTeamId) delete body.billingTeamId;
  if (!dirtyFields.modelPoolIds) delete body.modelPoolIds;
  if (!dirtyFields.autoRouterIds) delete body.autoRouterIds;
  return body;
}

/** Scope changes need only IDs to remove gateway targets from an A2A-only grant. */
export async function resolveOauthClientFormBody(
  values: OAuthClientFormValues,
  gateways?: AgentSelectorAgent[],
) {
  const body = oauthClientFormBody(values, gateways ?? []);
  if (
    gateways === undefined &&
    values.scopes.includes("a2a") &&
    !values.scopes.includes("mcp") &&
    body.allowedGatewayIds?.length
  ) {
    const gatewaysOnly = new Set(
      await fetchAgentOptionIds({ agentTypes: ["mcp_gateway"] }),
    );
    body.allowedGatewayIds = body.allowedGatewayIds.filter(
      (id) => !gatewaysOnly.has(id),
    );
  }
  return body;
}

export function useOauthClientScopeChange(
  form: UseFormReturn<OAuthClientFormValues>,
  gateways?: AgentSelectorAgent[],
) {
  const mutation = useMutation({
    mutationFn: (scopes: OAuthClientScope[]) =>
      resolveOauthClientFormBody({ ...form.getValues(), scopes }, gateways),
    onSuccess: (body) => {
      form.setValue("scopes", body.scopes, { shouldDirty: true });
      form.setValue("allowedGatewayIds", body.allowedGatewayIds ?? [], {
        shouldDirty: true,
      });
    },
  });
  return {
    change: (scopes: OAuthClientScope[]) => {
      // Which access fields are required follows the scopes, so what the last
      // save attempt said about them no longer holds.
      form.clearErrors(["scopes", "allowedGatewayIds", "providerApiKeys"]);
      mutation.mutate(scopes);
    },
    isPending: mutation.isPending,
  };
}

/**
 * The form's validation, for `useForm({ resolver })`. `form.trigger` and
 * `form.handleSubmit` then put each problem in `formState.errors` under its
 * field, where the field components show it, so a save button never has to be
 * greyed out to stop an incomplete form.
 */
export const oauthClientFormResolver: Resolver<
  OAuthClientFormValues,
  OAuthClientFormContext
> = (values, context) => {
  const problems = Object.entries(oauthClientFormProblems(values, context));
  if (problems.length === 0) return { values, errors: {} };
  return {
    values: {},
    errors: Object.fromEntries(
      problems.map(([field, message]) => [
        field,
        { type: "validate", message },
      ]),
    ),
  };
};

/**
 * After a save the form refused, moves focus to the first field marked as
 * the cause, which also scrolls it into view. A field that takes focus
 * itself is marked `aria-invalid`; a group of controls is marked
 * `data-invalid` and its first control takes the focus.
 */
export function useFocusFirstOauthClientProblem(
  form: UseFormReturn<OAuthClientFormValues>,
  containerRef: RefObject<HTMLElement | null>,
) {
  const attempts = form.formState.submitCount;
  const [stepAttempts, focusAfterStepValidation] = useReducer(
    (count: number) => count + 1,
    0,
  );
  useEffect(() => {
    if (!attempts && !stepAttempts) return;
    const candidates = Array.from(
      containerRef.current?.querySelectorAll<HTMLElement>(
        '[aria-invalid="true"], [data-invalid="true"]',
      ) ?? [],
    );
    const marked = candidates.find((el) => !el.closest("[hidden]"));
    if (!marked) return;
    const target = marked.matches(FOCUSABLE_SELECTOR)
      ? marked
      : marked.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
    target?.focus();
  }, [attempts, stepAttempts, containerRef]);
  return focusAfterStepValidation;
}

/**
 * Whether the form can be saved, for a form that has not adopted
 * {@link oauthClientFormResolver}. `stored` is what the client being edited
 * already has.
 */
export function oauthClientFormReady(
  values: OAuthClientFormValues,
  stored?: OAuthClientFormContext,
): boolean {
  return Object.keys(oauthClientFormProblems(values, stored)).length === 0;
}

function OAuthClientProviderAccessFields({
  form,
  providerApiKeys,
  providerAccessSurface = "edit",
}: {
  form: UseFormReturn<OAuthClientFormValues>;
  providerApiKeys: archestraApiTypes.GetLlmProviderApiKeysResponses["200"];
  providerAccessSurface?: "create" | "edit";
}) {
  const values = useWatch({
    control: form.control,
    compute: (current) => current,
  });
  const userMode = values.grantType === "authorization_code";
  const llm = values.scopes.includes("llm:proxy");
  const { data: capabilities } = useScopedCapabilities(!userMode && llm);
  const canSetModelPools = useCanSetModelPools();
  const canSetAutoRouters = useCanSetAutoRouters();
  const includeFutureProviders = values.includeFutureProviders ?? false;
  const providerKeysError = form.formState.errors.providerApiKeys?.message;
  const canIncludeFutureProviders =
    capabilities?.some(
      (grant) =>
        grant.resource === "llmProviderApiKey" &&
        grant.action === "use" &&
        grant.scope === "*",
    ) ?? false;

  if (!llm) return null;
  if (userMode) {
    return (
      <section aria-label="LLM provider access" className="space-y-2">
        <Label>LLM provider access</Label>
        <p className="text-sm text-muted-foreground">
          <span>Each signed-in user's own provider keys and limits apply.</span>
        </p>
      </section>
    );
  }

  return (
    <>
      <fieldset
        aria-label="LLM provider access"
        aria-describedby={
          providerKeysError ? "oauth-provider-keys-error" : undefined
        }
        className="space-y-2"
        data-invalid={providerKeysError ? true : undefined}
      >
        <ProviderAccessField
          surface={providerAccessSurface}
          credentialLabel="OAuth client"
          label="LLM provider access"
          apiKeysLabel="LLM API keys"
          canIncludeFutureProviders={
            canIncludeFutureProviders ||
            (providerAccessSurface === "edit" && includeFutureProviders)
          }
          includeFutureProviders={includeFutureProviders}
          onIncludeFutureProvidersChange={(value) => {
            form.clearErrors("providerApiKeys");
            form.setValue("includeFutureProviders", value, {
              shouldDirty: true,
            });
            if (value) {
              form.setValue("providerApiKeys", [], { shouldDirty: true });
            }
          }}
          current={
            <ProviderKeyList
              alwaysOpen
              label="LLM API keys"
              showLabel={!includeFutureProviders}
              allowBulkAdd={!includeFutureProviders}
              emptyLabel={
                includeFutureProviders
                  ? "Uses primary API keys — add a provider to choose a different key"
                  : "No providers selected — add one below"
              }
              value={values.providerApiKeys ?? []}
              onChange={(value) => {
                form.clearErrors("providerApiKeys");
                form.setValue("providerApiKeys", value, { shouldDirty: true });
              }}
              providerApiKeys={providerApiKeys as LlmProviderApiKeyResponse[]}
            />
          }
        />
        {providerKeysError && (
          <p
            id="oauth-provider-keys-error"
            className="text-sm text-destructive"
          >
            {providerKeysError}
          </p>
        )}
      </fieldset>
      {canSetModelPools && (
        <ModelPoolsField
          value={values.modelPoolIds ?? []}
          onChange={(value) =>
            form.setValue("modelPoolIds", value, { shouldDirty: true })
          }
        />
      )}
      {canSetAutoRouters && (
        <AutoRoutersField
          value={values.autoRouterIds ?? []}
          onChange={(value) =>
            form.setValue("autoRouterIds", value, { shouldDirty: true })
          }
        />
      )}
    </>
  );
}

/**
 * What stops the form from being saved: one sentence per field, shown under
 * that field. The API applies the same rules. `stored` is the name and the
 * redirect URIs of the client being edited: the API accepts those back as
 * they are, so only a new name or a new or changed line can stop the save.
 */
function oauthClientFormProblems(
  values: OAuthClientFormValues,
  stored?: OAuthClientFormContext,
): Partial<Record<OAuthClientProblemField, string>> {
  const storedRedirectUris = stored?.storedRedirectUris;
  const problems: Partial<Record<OAuthClientProblemField, string>> = {};
  const nameProblem = getResourceNameFieldProblem(values.name, {
    ...RESOURCE_NAME_RULES.oauthClient,
    storedName: stored?.storedName,
    rows: stored?.existingClients,
    editingId: stored?.editingId,
  });
  if (nameProblem) problems.name = nameProblem;
  if (!values.scopes.length) problems.scopes = "Select at least one capability";
  if (values.grantType === "authorization_code") {
    const { uris, problems: lines } = parseRedirectUriLines(
      values.redirectUrisText,
      { unchecked: storedRedirectUris },
    );
    // The field lists every refused line itself; one is enough to stop here.
    if (lines.length > 0)
      problems.redirectUrisText = `Line ${lines[0].line}: ${lines[0].message}`;
    else if (uris.length === 0)
      problems.redirectUrisText = "Add at least one redirect URI";
    return problems;
  }
  if (
    values.scopes.some((scope) => scope === "mcp" || scope === "a2a") &&
    !values.allowedGatewayIds?.length
  )
    problems.allowedGatewayIds = "Select at least one gateway or agent";
  if (
    values.scopes.includes("llm:proxy") &&
    !values.includeFutureProviders &&
    !values.providerApiKeys?.length
  )
    problems.providerApiKeys = "Add at least one LLM API key";
  return problems;
}

/** The fields a problem can be about, each shown by its own component. */
type OAuthClientProblemField =
  | "name"
  | "scopes"
  | "redirectUrisText"
  | "allowedGatewayIds"
  | "providerApiKeys";

/**
 * What can be given focus inside a group marked `data-invalid`. A negative
 * `tabindex` counts: the agent picker's field is one, and focus is moved here
 * by script, not by Tab.
 */
const FOCUSABLE_SELECTOR =
  "input:not([disabled]), textarea:not([disabled]), button:not([disabled]), [tabindex]";

/** "a", "a and b", "a, b and c". */
function joinWithAnd(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
