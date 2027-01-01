"use client";

import {
  type archestraApiTypes,
  DocsPage,
  findMcpRuntimeTier,
  getDefaultMcpImagePullPolicy,
  summarizeAgentRuntimeTier,
} from "@archestra/shared";
import {
  AlertTriangle,
  Ban,
  ChevronDown,
  Cloud,
  Fingerprint,
  Code,
  ExternalLink,
  Globe,
  IdCard,
  KeyRound,
  Laptop,
  Server,
  Sparkles,
  Trash2,
} from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useMemo, useState } from "react";
import type { useForm } from "react-hook-form";
import { type UseFormReturn } from "react-hook-form";
import { ProfileLabels } from "@/components/agent-labels";
import { BetaBadge } from "@/components/beta-badge";
import { ContainerDeploymentFields } from "@/components/container-deployment-fields";
import { DesktopMcpTargetField } from "@/components/desktop-mcp-target-field";
import { AddListItemButton, EmptyState } from "@/components/empty-state";
import {
  type EnterpriseManagedConfigInput,
  EnterpriseManagedCredentialFields,
} from "@/components/enterprise-managed-credential-fields";
import { EnvironmentSelector } from "@/components/environment-selector";
import { EnvironmentVariablesFormField } from "@/components/environment-variables-form-field";
import { ExternalDocsLink } from "@/components/external-docs-link";
import { HeaderDialog } from "@/components/header-dialog";
import { HeadersReadOnlyTable } from "@/components/headers-read-only-table";
import { IdentityFields } from "@/components/identity-fields";
import { IdentityProviderSelect } from "@/components/identity-provider-select";
import { InitialResourcePermissions } from "@/components/initial-resource-permissions";
import Link from "@/components/link";
import { ReinstallConfirmBar } from "@/components/reinstall-confirm-bar";
import {
  SettingsSection,
  SettingsSectionGroup,
} from "@/components/settings-section";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { FieldDescription } from "@/components/ui/field-description";
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  RadioGroup,
  RadioGroupItem,
  radioCardClass,
} from "@/components/ui/radio-group";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { SecretInput } from "@/components/ui/secret-input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { getFrontendDocsUrl } from "@/lib/docs/docs";
import dynamic from "@/lib/dynamic";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useK8sImagePullSecrets } from "@/lib/mcp/internal-mcp-catalog.query";
import { MCP_CONFIG_AUTOCOMPLETE } from "@/lib/mcp/mcp-form-autocomplete";
import { useOrchestrator } from "@/lib/mcp/use-orchestrator";
import { useMcpRuntimeTiers } from "@/lib/organization.query";
import { cn } from "@/lib/utils/tailwind";
import { CatalogInstructions } from "./catalog-instructions";
import {
  applyHeaderDraftToRow,
  headerDraftToRow,
  readHeaderRowAsDraft,
  readOtherHeaderNames,
} from "./header-draft-rows";
import { LocalMcpDisabledMessage } from "./local-mcp-disabled-message";
import { type McpCatalogFormValues } from "./mcp-catalog-form.types";
import { SettingsThatNeedKubernetes } from "./settings-that-need-kubernetes";
import {
  EMPTY_DESKTOP_CONFIG,
  useMcpCatalogForm,
} from "./use-mcp-catalog-form";

export const AwsIamAuthFields = dynamic(() =>
  // oxlint-disable-next-line no-restricted-imports -- dual-licensed at request time
  import("./aws-iam-auth-fields.ee").then((m) => ({
    default: m.AwsIamAuthFields,
  })),
);

export const WorkloadGrantAuthFields = dynamic(() =>
  // oxlint-disable-next-line no-restricted-imports -- dual-licensed at request time
  import("./workload-grant-auth-fields.ee").then((m) => ({
    default: m.WorkloadGrantAuthFields,
  })),
);

interface McpCatalogFormProps {
  mode: "create" | "edit";
  initialValues?: archestraApiTypes.GetInternalMcpCatalogResponses["200"][number];
  onSubmit: (
    values: McpCatalogFormValues,
    form: UseFormReturn<McpCatalogFormValues>,
  ) => void | Promise<void>;
  footer?:
    | React.ReactNode
    | ((opts: {
        isDirty: boolean;
        onReset: () => void;
        /**
         * True when stored config values violate the bound environment's
         * validation rule — the footer's Save button should disable on it.
         * Saving is also guarded internally, but disabling gives a visible cue.
         */
        hasBlockingErrors: boolean;
      }) => React.ReactNode);
  catalogButton?: React.ReactNode;
  /** Optional banner/notice rendered at the very top of the form body. */
  notice?: React.ReactNode;
  formValues?: McpCatalogFormValues;
  /** Called when form dirty state changes */
  onDirtyChange?: (isDirty: boolean) => void;
  /** Ref to imperatively trigger form submission */
  submitRef?: React.MutableRefObject<(() => Promise<void>) | null>;
  embedded?: boolean;
  /** Uses page spacing with a shared wizard footer outside the form body. */
  wizardPanel?: boolean;
  /**
   * Number of installed servers that would be affected by a cascade
   * reinstall. Drives the inline confirm bar copy in edit mode. Defaults
   * to 0 (no confirm bar — used for create mode and standalone previews).
   */
  affectedServerCount?: number;
  /**
   * The editor may describe this server but not change what it runs or where
   * it connects (a member who owns it). Only its name, icon, description and
   * labels are shown; the backend refuses the rest.
   */
  detailsOnly?: boolean;
  /**
   * Clone source whose stored secrets the new entry receives on save. Its
   * secret fields show as saved, the same as when editing it.
   */
  inheritSecretsFrom?: archestraApiTypes.GetInternalMcpCatalogResponses["200"][number];
}

export function McpCatalogForm({
  mode,
  initialValues,
  onSubmit,
  footer,
  catalogButton,
  notice,
  formValues,
  onDirtyChange,
  submitRef,
  embedded = false,
  wizardPanel = false,
  affectedServerCount = 0,
  detailsOnly = false,
  inheritSecretsFrom,
}: McpCatalogFormProps) {
  const {
    form,
    handleAuthMethodChange,
    handleMultitenantChange,
    storedSecretKeys,
    mcpServerBaseImage,
    isLocalMcpEnabled,
    isEnterpriseCoreEnabled,
    canUpdateAdvancedSettings,
    oidcIdentityProviders,
    hasOidcIdentityProviders,
    hasSavedClientSecret,
    authMethod,
    currentServerType,
    instructions,
    secretKeysWithoutValue,
    requiresOAuthClientCredentials,
    isDesktopMcp,
    sharesWithEnvironments,
    currentTransportType,
    isMultitenant,
    isTenancyLocked,
    labels,
    setLabels,
    labelsRef,
    isAppBacked,
    isNameLocked,
    isNameDirty,
    isServerUrlDirty,
    isAuthDirty,
    isEnvDirty,
    isHeadersDirty,
    isCommandDirty,
    isArgumentsDirty,
    isDockerImageDirty,
    isTransportTypeDirty,
    isHttpPortDirty,
    isHttpPathDirty,
    isImagePullPolicyDirty,
    isResourcesDirty,
    isDirty,
    watchedEnvironmentId,
    boundEnvironmentName,
    validateConfigValue,
    envRuleViolations,
    hasEnvRuleViolations,
    fields,
    append,
    remove,
    envFromFields,
    appendEnvFrom,
    removeEnvFrom,
    imagePullSecretFields,
    appendImagePullSecret,
    removeImagePullSecret,
    updateImagePullSecret,
    additionalHeaderFields,
    appendAdditionalHeader,
    removeAdditionalHeader,
    pendingSubmit,
    setPendingSubmit,
    isConfirming,
    handleSubmit,
    confirmPendingSubmit,
    discard,
  } = useMcpCatalogForm({
    mode,
    initialValues,
    onSubmit,
    formValues,
    onDirtyChange,
    submitRef,
    affectedServerCount,
    detailsOnly,
    inheritSecretsFrom,
  });
  const appName = useAppName();
  const mcpAuthDocsUrl = getFrontendDocsUrl(
    DocsPage.McpAuthentication,
    "upstream-mcp-server-authentication",
  );
  const mcpAuthTokenExchangeDocsUrl = getFrontendDocsUrl(
    DocsPage.McpIdpTokenExchange,
  );
  const mcpAuthJwksDocsUrl = getFrontendDocsUrl(
    DocsPage.McpAuthentication,
    "upstream-identity-provider-jwt-jwks",
  );
  const [advancedOpen, setAdvancedOpen] = useState(false);
  useEffect(() => {
    if (hasEnvRuleViolations) setAdvancedOpen(true);
  }, [hasEnvRuleViolations]);
  // A desktop MCP server runs on the user's computer, not in an environment.
  const advancedSummary =
    detailsOnly || isDesktopMcp ? "Labels" : "Environment and labels";
  // The configuration stays in the form, so its values and checks are what
  // they always were; a details-only editor just does not see it.
  const configurationSectionClass = detailsOnly ? "hidden" : undefined;
  const addHeaderButton = (
    <AddListItemButton
      label="Add Header"
      onClick={() => setHeaderDialog({ mode: "add" })}
    />
  );
  const { isDocker } = useOrchestrator();
  const addImagePullSecretButton = (
    <AddListItemButton
      label={isDocker ? "Add login" : "Add Secret"}
      onClick={() =>
        appendImagePullSecret(
          isDocker
            ? { source: "credentials", server: "", username: "", email: "" }
            : { source: "existing", name: "" },
        )
      }
    />
  );
  const enterpriseAuthDisabledReason: ReactNode | null =
    !isEnterpriseCoreEnabled
      ? "Available with the Enterprise Core license."
      : null;
  const enterpriseAuthDisabledBadge: ReactNode | null =
    isEnterpriseCoreEnabled && !hasOidcIdentityProviders ? (
      <Link
        href="/settings/identity-providers"
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex items-center"
        onClick={(event) => event.stopPropagation()}
      >
        <Badge
          size="xs"
          variant="secondary"
          className="tracking-wide hover:bg-secondary/80"
        >
          OIDC not configured
          <ExternalLink className="ml-1 h-3 w-3" />
        </Badge>
      </Link>
    ) : null;
  const enterpriseAuthDisabled =
    enterpriseAuthDisabledReason != null || enterpriseAuthDisabledBadge != null;

  const existingSecretsOnDocker = isDocker
    ? imagePullSecretFields.filter(({ source }) => source === "existing").length
    : 0;

  const [headerDialog, setHeaderDialog] = useState<
    { mode: "add" } | { mode: "edit"; index: number } | null
  >(null);

  // Fetch available k8s docker-registry secrets for the "existing" dropdown
  const { data: k8sSecrets = [] } = useK8sImagePullSecrets();
  const imagePullSecretItems = useMemo(
    () =>
      k8sSecrets.map((secret) => {
        const registryLabel = formatRegistryServers(secret.registryServers);
        const primaryLabel = registryLabel || secret.name;
        const secondaryLabel = registryLabel ? secret.name : undefined;

        return {
          value: secret.name,
          label: primaryLabel,
          searchText: [secret.name, ...secret.registryServers].join(" "),
          content: (
            <span className="block min-w-0">
              <span className="block truncate font-medium">{primaryLabel}</span>
              {secondaryLabel ? (
                <span className="block truncate text-xs text-muted-foreground">
                  {secondaryLabel}
                </span>
              ) : null}
            </span>
          ),
          selectedContent: (
            <span className="block min-w-0">
              <span className="block truncate">{primaryLabel}</span>
              {secondaryLabel ? (
                <span className="block truncate text-xs text-muted-foreground">
                  {secondaryLabel}
                </span>
              ) : null}
            </span>
          ),
        };
      }),
    [k8sSecrets],
  );

  return (
    <Form {...form}>
      <form
        onSubmit={form.handleSubmit(handleSubmit)}
        className={`flex min-h-0 flex-1 flex-col ${wizardPanel ? "gap-4" : ""}`}
        autoComplete={MCP_CONFIG_AUTOCOMPLETE}
        data-1p-ignore="true"
      >
        {/* Lock fields while the confirm bar is up AND during the save
            itself — keeps the snapshot the bar describes in sync with
            what the user sees on screen, and prevents silent data loss
            when a mid-bar edit gets dropped on confirm (the save uses
            `pendingSubmit.values`, the snapshot taken at first-save
            time, not the current form state). Matches the same pattern
            in `preset-editor-dialog.tsx`.

            `disabled` covers native form controls (input/select/button)
            but not the custom `<div role="button">` rows in the env-var
            and header tables (they CAN'T be real <button>s because they
            contain a nested delete <button>, and button-in-button is
            invalid HTML — see comments in those table components).
            `inert` blocks click + focus + keyboard for the entire
            subtree, catching the row-as-div case. The `opacity-60`
            class gives the user-visible "this is locked" signal that
            `inert` alone doesn't provide. */}
        <fieldset
          disabled={pendingSubmit !== null || isConfirming}
          inert={pendingSubmit !== null || isConfirming}
          className={`m-0 flex min-h-0 min-w-0 flex-1 flex-col border-0 p-0 transition-opacity ${pendingSubmit !== null || isConfirming ? "opacity-60" : ""}`}
        >
          <div
            className={`min-h-0 flex-1 overflow-y-auto overflow-x-hidden space-y-6 ${wizardPanel ? "-mx-1 px-1 pb-8" : embedded ? "px-6 pt-6 pb-0" : "px-6 py-6"}`}
          >
            {notice}
            {instructions ? (
              <CatalogInstructions markdown={instructions} />
            ) : null}
            {catalogButton}

            {hasEnvRuleViolations && (
              <InlineNotice>
                <AlertTriangle aria-hidden="true" />
                <span className="font-medium">
                  {envRuleViolations.length} value
                  {envRuleViolations.length === 1 ? null : <span>s</span>} not
                  allowed in “{boundEnvironmentName}”
                </span>
                <InlineNoticeText>
                  Edit or remove{" "}
                  {envRuleViolations.length === 1 ? "it" : "them"}, or choose
                  another environment, before saving:{" "}
                  <span className="font-mono">
                    {envRuleViolations.join(", ")}
                  </span>
                </InlineNoticeText>
              </InlineNotice>
            )}

            {secretKeysWithoutValue.length > 0 && (
              <InlineNotice>
                <AlertTriangle aria-hidden="true" />
                <span className="font-medium">
                  No value for{" "}
                  <span className="font-mono">
                    {secretKeysWithoutValue.join(", ")}
                  </span>
                </span>
                <InlineNoticeText>
                  The server starts without{" "}
                  {secretKeysWithoutValue.length === 1 ? "it" : "them"}. Enter a
                  value under Environment variables, or ask for it at
                  installation.
                </InlineNoticeText>
              </InlineNotice>
            )}

            <SettingsSectionGroup stacked>
              <SettingsSection>
                <FormField
                  control={form.control}
                  name="name"
                  render={({ field }) => (
                    <FormItem>
                      <IdentityFields
                        icon={form.watch("icon") ?? null}
                        onIconChange={(icon) =>
                          form.setValue("icon", icon, { shouldDirty: true })
                        }
                        fallbackType="server"
                        showLogos
                        label={
                          <>
                            <FormLabel>
                              Name <span className="text-destructive">*</span>
                              <ReinstallHint
                                show={isNameDirty}
                                label="renames tools"
                              />
                            </FormLabel>
                            {isNameLocked && (
                              <FormDescription>
                                {isAppBacked
                                  ? "This server is backed by an app — rename it from the app's settings."
                                  : "This is a built-in server — its name is system-managed and cannot be changed."}
                              </FormDescription>
                            )}
                          </>
                        }
                      >
                        <FormControl>
                          <Input
                            placeholder="e.g., GitHub MCP Server"
                            disabled={isNameLocked}
                            {...field}
                          />
                        </FormControl>
                        <FormMessage />
                      </IdentityFields>
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="description"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Description</FormLabel>
                      <FormControl>
                        <Textarea
                          placeholder="Describe what this MCP server does..."
                          className="min-h-20"
                          {...field}
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </SettingsSection>

              {/* Who can use it: its own full-width block under the details,
                  as on the agent form. */}
              {mode === "create" && (
                <SettingsSection>
                  <FormField
                    control={form.control}
                    name="initialGrants"
                    render={({ field }) => (
                      <InitialResourcePermissions
                        standalone
                        resource="mcpRegistry"
                        grants={field.value ?? []}
                        onChange={field.onChange}
                      />
                    )}
                  />
                </SettingsSection>
              )}

              <SettingsSection
                className={configurationSectionClass}
                title={
                  currentServerType === "local" ? "Deployment" : "Connection"
                }
                description={
                  currentServerType === "local"
                    ? "The container that runs this server, and how the gateway talks to it."
                    : isDesktopMcp
                      ? "The gateway reaches this server through the MCP bridge on each user's device."
                      : "Where the gateway reaches this server."
                }
              >
                {mode === "create" && (
                  <HostingChoice
                    value={currentServerType}
                    localEnabled={isLocalMcpEnabled === true}
                    onChange={(value) => form.setValue("serverType", value)}
                  />
                )}
                {isDesktopMcp && <DesktopMcpFields form={form} />}
                {currentServerType === "remote" && (
                  <FormField
                    control={form.control}
                    name="serverUrl"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>
                          Server URL <span className="text-destructive">*</span>
                          <ReinstallHint show={isServerUrlDirty} />
                        </FormLabel>
                        <FormControl>
                          <Input
                            placeholder="https://api.example.com/mcp"
                            className="font-mono"
                            autoComplete={MCP_CONFIG_AUTOCOMPLETE}
                            {...field}
                          />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                )}
                {currentServerType === "local" && (
                  <>
                    <ContainerDeploymentFields
                      ids={{
                        image: "mcp-deployment-image",
                        command: "mcp-deployment-command",
                        arguments: "mcp-deployment-arguments",
                      }}
                      value={{
                        image: form.watch("localConfig.dockerImage") ?? "",
                        command: form.watch("localConfig.command") ?? "",
                        arguments: form.watch("localConfig.arguments") ?? "",
                      }}
                      onChange={(next) => {
                        const current = form.getValues("localConfig");
                        if (next.image !== current?.dockerImage) {
                          form.setValue("localConfig.dockerImage", next.image, {
                            shouldDirty: true,
                            shouldValidate: true,
                          });
                        }
                        if (next.command !== current?.command) {
                          form.setValue("localConfig.command", next.command, {
                            shouldDirty: true,
                            shouldValidate: true,
                          });
                        }
                        if (next.arguments !== current?.arguments) {
                          form.setValue(
                            "localConfig.arguments",
                            next.arguments,
                            {
                              shouldDirty: true,
                              shouldValidate: true,
                            },
                          );
                        }
                      }}
                      image={{
                        placeholder: mcpServerBaseImage,
                        optional: true,
                        labelAddon: <ReinstallHint show={isDockerImageDirty} />,
                      }}
                      command={{
                        placeholder: "node",
                        labelAddon: <ReinstallHint show={isCommandDirty} />,
                        description: (
                          <>
                            The executable to run. Optional when a container
                            image is set; its default <code>CMD</code> is used.
                          </>
                        ),
                      }}
                      arguments={{
                        placeholder: "/path/to/server.js\n--verbose",
                        labelAddon: <ReinstallHint show={isArgumentsDirty} />,
                      }}
                      errors={{
                        image:
                          form.formState.errors.localConfig?.dockerImage
                            ?.message,
                        command:
                          form.formState.errors.localConfig?.command?.message,
                        arguments:
                          form.formState.errors.localConfig?.arguments?.message,
                      }}
                      autoComplete={MCP_CONFIG_AUTOCOMPLETE}
                    />
                    <div className="grid gap-4 sm:grid-cols-2">
                      <div className="space-y-2">
                        <Label>Transport</Label>
                        <FormField
                          control={form.control}
                          name="localConfig.transportType"
                          render={({ field }) => (
                            <FormItem>
                              <ReinstallHint show={isTransportTypeDirty} />
                              <FormControl>
                                <Select
                                  onValueChange={field.onChange}
                                  // New servers default to streamable-http
                                  // explicitly; an unset value on an existing
                                  // server runs as stdio.
                                  value={field.value || "stdio"}
                                >
                                  <SelectTrigger
                                    aria-label="Transport Type"
                                    className="w-full"
                                  >
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectContent>
                                    <SelectItem value="streamable-http">
                                      Streamable HTTP (default)
                                    </SelectItem>
                                    <SelectItem value="stdio">stdio</SelectItem>
                                  </SelectContent>
                                </Select>
                              </FormControl>
                              <FormMessage />
                            </FormItem>
                          )}
                        />
                        <FieldDescription>
                          How the gateway talks to the container.
                        </FieldDescription>
                      </div>
                      <div className="space-y-2">
                        <Label>Tenancy</Label>
                        <Select
                          value={isMultitenant ? "multi" : "single"}
                          onValueChange={(value) =>
                            handleMultitenantChange(value === "multi")
                          }
                          disabled={isTenancyLocked}
                        >
                          <SelectTrigger
                            aria-label="Tenancy"
                            className="w-full"
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="single">
                              Single-tenant
                            </SelectItem>
                            <SelectItem value="multi">Multi-tenant</SelectItem>
                          </SelectContent>
                        </Select>
                        <FieldDescription>
                          {isTenancyLocked
                            ? "Fixed once the server is created."
                            : isMultitenant
                              ? "One shared deployment; the gateway adds caller identity."
                              : "A dedicated deployment per installation."}
                        </FieldDescription>
                      </div>
                    </div>
                    <div className="grid gap-4 sm:grid-cols-2">
                      <FormField
                        control={form.control}
                        name="localConfig.imagePullPolicy"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>
                              Image pull policy
                              <ReinstallHint show={isImagePullPolicyDirty} />
                            </FormLabel>
                            <FormControl>
                              <Select
                                onValueChange={field.onChange}
                                // Unset follows the image: `:latest` and
                                // untagged images pull on every rollout.
                                value={
                                  field.value ||
                                  getDefaultMcpImagePullPolicy(
                                    form.watch("localConfig.dockerImage") ||
                                      mcpServerBaseImage,
                                  )
                                }
                              >
                                <SelectTrigger
                                  aria-label="Image pull policy"
                                  className="w-full"
                                >
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  <SelectItem value="Always">Always</SelectItem>
                                  <SelectItem value="IfNotPresent">
                                    IfNotPresent
                                  </SelectItem>
                                  <SelectItem value="Never">Never</SelectItem>
                                </SelectContent>
                              </Select>
                            </FormControl>
                            <FieldDescription>
                              Always picks up a new image behind the same tag on
                              restart.{" "}
                              {isDocker
                                ? "IfNotPresent reuses the host's copy, so servers start while the registry is down."
                                : "IfNotPresent reuses the node's copy, so pods start while the registry is down."}
                            </FieldDescription>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                    </div>
                    {form.watch("localConfig.transportType") ===
                      "streamable-http" && (
                      <div className="grid gap-4 sm:grid-cols-2">
                        <FormField
                          control={form.control}
                          name="localConfig.httpPort"
                          render={({ field }) => (
                            <FormItem>
                              <FormLabel>
                                HTTP Port (optional)
                                <ReinstallHint show={isHttpPortDirty} />
                              </FormLabel>
                              <FormControl>
                                <Input
                                  type="number"
                                  placeholder="8080"
                                  className="font-mono"
                                  {...field}
                                />
                              </FormControl>
                              <FormMessage />
                            </FormItem>
                          )}
                        />
                        <FormField
                          control={form.control}
                          name="localConfig.httpPath"
                          render={({ field }) => (
                            <FormItem>
                              <FormLabel>
                                HTTP Path (optional)
                                <ReinstallHint show={isHttpPathDirty} />
                              </FormLabel>
                              <FormControl>
                                <Input
                                  placeholder="/mcp"
                                  className="font-mono"
                                  {...field}
                                />
                              </FormControl>
                              <FormMessage />
                            </FormItem>
                          )}
                        />
                      </div>
                    )}
                  </>
                )}
              </SettingsSection>

              {currentServerType === "local" && isDocker && !detailsOnly && (
                <SettingsThatNeedKubernetes
                  form={form}
                  hasUnsavedEdits={isDirty}
                  catalogId={initialValues?.id}
                  hasDeploymentYaml={Boolean(initialValues?.deploymentSpecYaml)}
                />
              )}

              {currentServerType === "local" && canUpdateAdvancedSettings && (
                <SettingsSection
                  className={configurationSectionClass}
                  title={
                    <>
                      Resources
                      <ReinstallHint show={isResourcesDirty} />
                    </>
                  }
                  description={
                    initialValues?.deploymentSpecYaml
                      ? isDocker
                        ? "The custom deployment YAML sets the resources. Remove it to choose them here."
                        : "Resources are configured in the custom Kubernetes deployment YAML."
                      : "Choose an MCP runtime tier managed in Settings > MCP. Changes apply when the server is installed or reinstalled."
                  }
                >
                  {!initialValues?.deploymentSpecYaml && (
                    <McpRuntimeTierField form={form} />
                  )}
                </SettingsSection>
              )}

              {currentServerType === "local" && (
                <SettingsSection
                  className={configurationSectionClass}
                  title={
                    <>
                      Environment variables
                      <ReinstallHint show={isEnvDirty} />
                    </>
                  }
                  description="Values and secrets passed to the container."
                >
                  <EnvironmentVariablesFormField
                    showLabel={false}
                    showDescription={false}
                    fields={fields}
                    append={append}
                    remove={remove}
                    fieldNamePrefix="localConfig.environment"
                    form={form}
                    validateValue={validateConfigValue}
                    secretKeysWithStoredValue={storedSecretKeys}
                    disablePromptOnInstallation={isMultitenant}
                    disablePromptOnInstallationReason="Multi-tenant servers share one deployment, so env vars are set once at deploy time and cannot be prompted per install."
                    envFrom={
                      canUpdateAdvancedSettings && !isDocker
                        ? {
                            fields: envFromFields,
                            append: appendEnvFrom,
                            remove: removeEnvFrom,
                            watch: form.watch,
                            setValue: form.setValue,
                            register: form.register,
                            fieldNamePrefix: "localConfig.envFrom",
                          }
                        : undefined
                    }
                  />
                </SettingsSection>
              )}

              {currentServerType === "local" && (
                <SettingsSection
                  className={configurationSectionClass}
                  title={isDocker ? "Registry logins" : "Image pull secrets"}
                  description={
                    <>
                      Credentials for private container registries.{" "}
                      {!isDocker && (
                        <ExternalDocsLink
                          href="https://kubernetes.io/docs/tasks/configure-pod-container/pull-image-private-registry/"
                          className="underline underline-offset-2"
                          showIcon={false}
                        >
                          Learn more
                        </ExternalDocsLink>
                      )}
                    </>
                  }
                >
                  {imagePullSecretFields.length === existingSecretsOnDocker ? (
                    <EmptyState
                      variant="inline"
                      title={
                        isDocker
                          ? "No registry logins yet."
                          : "No image pull secrets yet."
                      }
                      action={addImagePullSecretButton}
                    />
                  ) : (
                    <div className="space-y-3">
                      {imagePullSecretFields.map((field, index) => {
                        const watchField = (key: string) =>
                          form.watch(
                            // oxlint-disable-next-line typescript/no-explicit-any -- discriminated union paths need cast
                            `localConfig.imagePullSecrets.${index}.${key}` as any,
                          ) ?? "";
                        const setField = (key: string, value: string) =>
                          form.setValue(
                            // oxlint-disable-next-line typescript/no-explicit-any -- discriminated union paths need cast
                            `localConfig.imagePullSecrets.${index}.${key}` as any,
                            value,
                          );
                        const source = watchField("source");
                        // Listed above, with everything else to remove.
                        if (isDocker && source === "existing") return null;

                        return (
                          <div
                            key={field.id}
                            className="border rounded-lg p-3 space-y-3"
                          >
                            <div className="flex items-center justify-between gap-2">
                              {isDocker ? (
                                <span className="text-sm">Registry login</span>
                              ) : (
                                <Select
                                  value={source}
                                  onValueChange={(val) => {
                                    if (val === "existing") {
                                      updateImagePullSecret(index, {
                                        source: "existing",
                                        name: "",
                                      });
                                    } else {
                                      updateImagePullSecret(index, {
                                        source: "credentials",
                                        server: "",
                                        username: "",
                                        email: "",
                                      });
                                    }
                                  }}
                                >
                                  <SelectTrigger className="w-[200px]">
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectContent>
                                    <SelectItem value="existing">
                                      Existing Secret
                                    </SelectItem>
                                    <SelectItem value="credentials">
                                      Registry Credentials
                                    </SelectItem>
                                  </SelectContent>
                                </Select>
                              )}
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                onClick={() => removeImagePullSecret(index)}
                                aria-label={
                                  isDocker
                                    ? "Remove registry login"
                                    : "Remove image pull secret"
                                }
                              >
                                <Trash2 className="h-4 w-4 text-muted-foreground hover:text-destructive" />
                              </Button>
                            </div>

                            {source === "existing" ? (
                              <SearchableSelect
                                value={watchField("name")}
                                onValueChange={(val) => setField("name", val)}
                                items={imagePullSecretItems}
                                placeholder="Select a secret..."
                                searchPlaceholder="Search secrets..."
                                allowCustom
                                multiline
                                className="w-full"
                                contentClassName="w-[min(var(--radix-popover-trigger-width),calc(100vw-2rem))]"
                                emptyMessage="No image pull secrets found."
                              />
                            ) : (
                              <div className="grid grid-cols-2 gap-3">
                                <div className="space-y-1">
                                  <Label className="text-xs">Server</Label>
                                  <Input
                                    placeholder="e.g. quay.io"
                                    aria-label="Server"
                                    className="font-mono"
                                    autoComplete={MCP_CONFIG_AUTOCOMPLETE}
                                    value={watchField("server")}
                                    onChange={(e) =>
                                      setField("server", e.target.value)
                                    }
                                  />
                                </div>
                                <div className="space-y-1">
                                  <Label className="text-xs">Username</Label>
                                  <Input
                                    placeholder="username"
                                    aria-label="Username"
                                    autoComplete={MCP_CONFIG_AUTOCOMPLETE}
                                    value={watchField("username")}
                                    onChange={(e) =>
                                      setField("username", e.target.value)
                                    }
                                  />
                                </div>
                                <div className="space-y-1">
                                  <Label className="text-xs">Password</Label>
                                  <SecretInput
                                    placeholder={
                                      mode === "edit" && !watchField("password")
                                        ? "Saved — leave blank to keep"
                                        : "password"
                                    }
                                    value={watchField("password") ?? ""}
                                    onChange={(e) =>
                                      setField("password", e.target.value)
                                    }
                                  />
                                </div>
                                <div className="space-y-1">
                                  <Label className="text-xs">
                                    Email (optional)
                                  </Label>
                                  <Input
                                    placeholder="email@example.com"
                                    aria-label="Email"
                                    autoComplete={MCP_CONFIG_AUTOCOMPLETE}
                                    value={watchField("email")}
                                    onChange={(e) =>
                                      setField("email", e.target.value)
                                    }
                                  />
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                      {addImagePullSecretButton}
                    </div>
                  )}
                </SettingsSection>
              )}

              {(currentServerType === "remote" ||
                (currentServerType === "local" && isMultitenant)) && (
                <SettingsSection
                  className={configurationSectionClass}
                  title={
                    <>
                      Authentication
                      <ReinstallHint show={isAuthDirty} />
                    </>
                  }
                  description={
                    <>
                      How the gateway proves the caller&apos;s identity to this
                      server.
                      {mcpAuthDocsUrl ? (
                        <>
                          {" "}
                          <ExternalDocsLink
                            href={mcpAuthDocsUrl}
                            className="underline"
                            showIcon={false}
                          >
                            Learn more
                          </ExternalDocsLink>
                        </>
                      ) : null}
                    </>
                  }
                >
                  <FormField
                    control={form.control}
                    name="authMethod"
                    render={({ field }) => {
                      const authCards: Array<{
                        value: McpCatalogFormValues["authMethod"];
                        title: string;
                        description: string;
                        icon: ReactNode;
                        badge?: {
                          label: string;
                          variant?: "default" | "secondary";
                        };
                        customBadge?: ReactNode;
                        available: boolean;
                        disabledReason?: ReactNode | null;
                      }> = [
                        {
                          value: "none",
                          title: "None",
                          description:
                            currentServerType === "remote"
                              ? "No auth — server is public or single-tenant"
                              : "No auth — credentials passed via env vars",
                          icon: <Ban className="h-4 w-4" />,
                          available: true,
                        },
                        {
                          value: "auth_header",
                          title: "Token header",
                          description: "Prompt the user for a token at install",
                          icon: <KeyRound className="h-4 w-4" />,
                          badge: { label: "Common", variant: "secondary" },
                          available:
                            currentServerType === "remote" ||
                            (currentServerType === "local" &&
                              currentTransportType === "streamable-http"),
                        },
                        {
                          value: "oauth",
                          title: "OAuth 2.1",
                          description: "Auto-discovered from the server URL",
                          icon: <Sparkles className="h-4 w-4" />,
                          badge: { label: "Recommended" },
                          available:
                            currentServerType === "remote" ||
                            currentServerType === "local",
                        },
                        {
                          value: "oauth_client_credentials",
                          title: "OAuth 2.0 client credentials",
                          description: "Server-to-server, no user interaction",
                          icon: <Code className="h-4 w-4" />,
                          available: currentServerType === "remote",
                        },
                        {
                          value: "enterprise_managed",
                          title: "IdP token exchange",
                          description:
                            "Trade caller's IdP token for an upstream one",
                          icon: <IdCard className="h-4 w-4" />,
                          customBadge: enterpriseAuthDisabledBadge,
                          available: !enterpriseAuthDisabled,
                          disabledReason: enterpriseAuthDisabledReason,
                        },
                        {
                          value: "idp_jwt",
                          title: "IdP signed JWT",
                          description: "Sign a JWT with a configured IdP key",
                          icon: <IdCard className="h-4 w-4" />,
                          customBadge: enterpriseAuthDisabledBadge,
                          available: !enterpriseAuthDisabled,
                          disabledReason: enterpriseAuthDisabledReason,
                        },
                        {
                          value: "aws_iam",
                          title: "AWS IAM (SigV4)",
                          description:
                            "Each agent assumes an IAM role to call AWS",
                          icon: <Cloud className="h-4 w-4" />,
                          available:
                            currentServerType === "remote" &&
                            isEnterpriseCoreEnabled,
                          disabledReason:
                            currentServerType === "remote"
                              ? enterpriseAuthDisabledReason
                              : null,
                        },
                        {
                          value: "workload_grant",
                          title: "Workload Authorization Grant",
                          description:
                            "Each agent signs in with a grant naming it",
                          icon: <Fingerprint className="h-4 w-4" />,
                          available:
                            currentServerType === "remote" &&
                            isEnterpriseCoreEnabled,
                          disabledReason:
                            currentServerType === "remote"
                              ? enterpriseAuthDisabledReason
                              : null,
                        },
                        {
                          value: "bearer",
                          title: "Access token header (legacy)",
                          description:
                            "Legacy mode — kept for backwards compat",
                          icon: <KeyRound className="h-4 w-4" />,
                          available: authMethod === "bearer",
                        },
                      ];

                      const visibleCards = authCards.filter(
                        (card) =>
                          card.available ||
                          card.disabledReason != null ||
                          card.customBadge != null,
                      );

                      return (
                        <FormItem>
                          <FormControl>
                            <div className="space-y-4">
                              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                                {visibleCards.map((card) => (
                                  <AuthMethodCard
                                    key={card.value}
                                    title={card.title}
                                    description={card.description}
                                    icon={card.icon}
                                    badge={card.badge}
                                    customBadge={card.customBadge}
                                    selected={field.value === card.value}
                                    disabled={!card.available}
                                    disabledReason={card.disabledReason}
                                    onSelect={() =>
                                      handleAuthMethodChange(card.value)
                                    }
                                  />
                                ))}
                              </div>

                              {authMethod === "oauth" && (
                                <div className="space-y-4 border-t pt-5">
                                  {currentServerType === "local" && (
                                    <FormField
                                      control={form.control}
                                      name="oauthConfig.oauthServerUrl"
                                      render={({ field }) => (
                                        <FormItem>
                                          <FormLabel>
                                            OAuth Server URL{" "}
                                            <span className="text-destructive">
                                              *
                                            </span>
                                          </FormLabel>
                                          <FormDescription>
                                            Base URL used for OAuth discovery.
                                            Use the issuer or auth server base
                                            URL here, not the token endpoint.
                                            This is separate from the MCP server
                                            itself.
                                          </FormDescription>
                                          <FormControl>
                                            <Input
                                              placeholder="https://auth.example.com"
                                              className="font-mono"
                                              {...field}
                                            />
                                          </FormControl>
                                          <FormMessage />
                                        </FormItem>
                                      )}
                                    />
                                  )}
                                  <FormField
                                    control={form.control}
                                    name="oauthConfig.client_id"
                                    render={({ field }) => (
                                      <FormItem>
                                        <FormLabel>
                                          Client ID
                                          {requiresOAuthClientCredentials && (
                                            <span className="text-destructive">
                                              {" "}
                                              *
                                            </span>
                                          )}
                                        </FormLabel>
                                        <FormDescription>
                                          <span>
                                            {requiresOAuthClientCredentials
                                              ? "Use the Client ID from the OAuth app you registered."
                                              : "Leave empty if the server supports dynamic client registration or Client ID Metadata Documents"}
                                          </span>
                                        </FormDescription>
                                        <FormControl>
                                          <Input
                                            placeholder={
                                              requiresOAuthClientCredentials
                                                ? "your-client-id"
                                                : "your-client-id (optional for dynamic registration)"
                                            }
                                            className="font-mono"
                                            {...field}
                                          />
                                        </FormControl>
                                        <FormMessage />
                                      </FormItem>
                                    )}
                                  />
                                  {
                                    <FormField
                                      control={form.control}
                                      name="oauthConfig.client_secret"
                                      render={({ field }) => (
                                        <FormItem>
                                          <FormLabel>
                                            Client Secret
                                            {requiresOAuthClientCredentials && (
                                              <span className="text-destructive">
                                                {" "}
                                                *
                                              </span>
                                            )}
                                          </FormLabel>
                                          {hasSavedClientSecret && (
                                            <FormDescription>
                                              A value is already stored. Leave
                                              blank to keep it, or enter a new
                                              value to replace.
                                            </FormDescription>
                                          )}
                                          <FormControl>
                                            <SecretInput
                                              placeholder={
                                                hasSavedClientSecret
                                                  ? "••••••••"
                                                  : requiresOAuthClientCredentials
                                                    ? "your-client-secret"
                                                    : "your-client-secret (optional)"
                                              }
                                              className="font-mono"
                                              {...field}
                                            />
                                          </FormControl>
                                          <FormMessage />
                                        </FormItem>
                                      )}
                                    />
                                  }
                                  <FormField
                                    control={form.control}
                                    name="oauthConfig.redirect_uris"
                                    render={({ field }) => (
                                      <FormItem>
                                        <FormLabel>
                                          MCP OAuth callback URIs{" "}
                                          <span className="text-destructive">
                                            *
                                          </span>
                                        </FormLabel>
                                        <FormDescription>
                                          Use {appName}'s MCP install callback,
                                          usually{" "}
                                          <code>
                                            {typeof window !== "undefined"
                                              ? `${window.location.origin}/oauth-callback`
                                              : "https://app.example.com/oauth-callback"}
                                          </code>
                                          . Do not use the SSO callback URL
                                          under{" "}
                                          <code>/api/auth/sso/callback</code>.
                                        </FormDescription>
                                        <FormControl>
                                          <Input
                                            placeholder="https://localhost:3000/oauth-callback, https://app.example.com/oauth-callback"
                                            className="font-mono"
                                            {...field}
                                          />
                                        </FormControl>
                                        <FormMessage />
                                      </FormItem>
                                    )}
                                  />
                                  <FormField
                                    control={form.control}
                                    name="oauthConfig.scopes"
                                    render={({ field }) => (
                                      <FormItem>
                                        <FormLabel>Scopes</FormLabel>
                                        <FormDescription>
                                          Comma-separated list of OAuth scopes,
                                          sent as-is instead of the ones the
                                          server advertises. Leave blank to
                                          request the scopes the server
                                          publishes in its metadata, or none at
                                          all if it publishes none.
                                        </FormDescription>
                                        <FormControl>
                                          <Input
                                            placeholder="read, write"
                                            className="font-mono"
                                            {...field}
                                          />
                                        </FormControl>
                                        <FormMessage />
                                      </FormItem>
                                    )}
                                  />
                                  <OAuthOverrides
                                    hasErrors={Boolean(
                                      form.formState.errors.oauthConfig
                                        ?.authServerUrl ||
                                      form.formState.errors.oauthConfig
                                        ?.authorizationEndpoint ||
                                      form.formState.errors.oauthConfig
                                        ?.tokenEndpoint ||
                                      form.formState.errors.oauthConfig
                                        ?.wellKnownUrl ||
                                      form.formState.errors.oauthConfig
                                        ?.resource,
                                    )}
                                    hasValues={Boolean(
                                      form.watch("oauthConfig.authServerUrl") ||
                                      form.watch(
                                        "oauthConfig.authorizationEndpoint",
                                      ) ||
                                      form.watch("oauthConfig.tokenEndpoint") ||
                                      form.watch("oauthConfig.wellKnownUrl") ||
                                      form.watch("oauthConfig.resource"),
                                    )}
                                  >
                                    <FormField
                                      control={form.control}
                                      name="oauthConfig.authServerUrl"
                                      render={({ field }) => (
                                        <FormItem>
                                          <FormLabel>
                                            Authorization Server URL
                                          </FormLabel>
                                          <FormDescription>
                                            Optional override for discovery when
                                            the MCP server URL is not the OAuth
                                            issuer.
                                          </FormDescription>
                                          <FormControl>
                                            <Input
                                              placeholder="https://auth.example.com"
                                              className="font-mono"
                                              {...field}
                                            />
                                          </FormControl>
                                          <FormMessage />
                                        </FormItem>
                                      )}
                                    />
                                    <FormField
                                      control={form.control}
                                      name="oauthConfig.authorizationEndpoint"
                                      render={({ field }) => (
                                        <FormItem>
                                          <FormLabel>
                                            Authorization Endpoint
                                          </FormLabel>
                                          <FormDescription>
                                            Optional direct authorization
                                            endpoint override. When set, it
                                            overrides discovery. Set together
                                            with Token Endpoint.
                                          </FormDescription>
                                          <FormControl>
                                            <Input
                                              placeholder="https://auth.example.com/oauth/authorize"
                                              className="font-mono"
                                              {...field}
                                            />
                                          </FormControl>
                                          <FormMessage />
                                        </FormItem>
                                      )}
                                    />
                                    <FormField
                                      control={form.control}
                                      name="oauthConfig.tokenEndpoint"
                                      render={({ field }) => (
                                        <FormItem>
                                          <FormLabel>Token Endpoint</FormLabel>
                                          <FormDescription>
                                            Optional direct token endpoint
                                            override. When set, it overrides
                                            discovery. Set together with
                                            Authorization Endpoint.
                                          </FormDescription>
                                          <FormControl>
                                            <Input
                                              placeholder="https://auth.example.com/oauth/token"
                                              className="font-mono"
                                              {...field}
                                            />
                                          </FormControl>
                                          <FormMessage />
                                        </FormItem>
                                      )}
                                    />
                                    <FormField
                                      control={form.control}
                                      name="oauthConfig.wellKnownUrl"
                                      render={({ field }) => (
                                        <FormItem>
                                          <FormLabel>
                                            Well-Known Metadata URL
                                          </FormLabel>
                                          <FormDescription>
                                            Optional direct metadata endpoint
                                            override when provider discovery is
                                            non-standard.
                                          </FormDescription>
                                          <FormControl>
                                            <Input
                                              placeholder="https://auth.example.com/.well-known/openid-configuration"
                                              className="font-mono"
                                              {...field}
                                            />
                                          </FormControl>
                                          <FormMessage />
                                        </FormItem>
                                      )}
                                    />
                                    <FormField
                                      control={form.control}
                                      name="oauthConfig.resource"
                                      render={({ field }) => (
                                        <FormItem>
                                          <FormLabel>
                                            Protected Resource
                                          </FormLabel>
                                          <FormDescription>
                                            Optional OAuth resource/audience
                                            sent in the authorization request
                                            and token exchange. Leave blank to
                                            omit the OAuth resource parameter.
                                          </FormDescription>
                                          <FormControl>
                                            <Input
                                              placeholder="https://api.example.com or api://client-id"
                                              className="font-mono"
                                              {...field}
                                            />
                                          </FormControl>
                                          <FormMessage />
                                        </FormItem>
                                      )}
                                    />
                                    <FormField
                                      control={form.control}
                                      name="oauthConfig.additional_scopes"
                                      render={({ field }) => (
                                        <FormItem>
                                          <FormLabel>
                                            Additional scopes
                                          </FormLabel>
                                          <FormDescription>
                                            Appended on top of the requested
                                            scopes, when there are any.
                                            offline_access is added by default
                                            so the provider returns a refresh
                                            token; clear it for providers that
                                            reject it (e.g. Google). A request
                                            that asks for no scopes stays empty
                                            rather than asking for these alone.
                                          </FormDescription>
                                          <FormControl>
                                            <Input
                                              placeholder="offline_access"
                                              className="font-mono"
                                              {...field}
                                            />
                                          </FormControl>
                                          <FormMessage />
                                        </FormItem>
                                      )}
                                    />
                                    <FormField
                                      control={form.control}
                                      name="oauthConfig.supports_resource_metadata"
                                      render={({ field }) => (
                                        <FormItem className="flex flex-row items-start space-x-2 space-y-0">
                                          <FormControl>
                                            <Checkbox
                                              checked={field.value}
                                              onCheckedChange={field.onChange}
                                              className="mt-1"
                                            />
                                          </FormControl>
                                          <div className="space-y-1 leading-none">
                                            <FormLabel className="font-normal cursor-pointer">
                                              Supports OAuth Resource Metadata
                                            </FormLabel>
                                            <FormDescription>
                                              Enable if the server publishes
                                              OAuth metadata at
                                              /.well-known/oauth-authorization-server
                                              for automatic endpoint discovery
                                            </FormDescription>
                                          </div>
                                        </FormItem>
                                      )}
                                    />
                                  </OAuthOverrides>
                                </div>
                              )}
                              {authMethod === "bearer" && (
                                <div className="space-y-4 border-t pt-5">
                                  <div>
                                    <p className="text-sm text-muted-foreground">
                                      Users will be prompted to provide their
                                      access token when installing this server.
                                    </p>
                                  </div>

                                  <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_auto] md:items-end">
                                    <FormField
                                      control={form.control}
                                      name="authHeaderName"
                                      render={({ field }) => (
                                        <FormItem>
                                          <FormLabel>
                                            Auth Header Name
                                          </FormLabel>
                                          <FormDescription className="text-xs">
                                            Defaults to{" "}
                                            <code>Authorization</code>. Set a
                                            custom header such as{" "}
                                            <code>x-api-key</code> when the
                                            upstream server expects the token
                                            outside the standard authorization
                                            header.
                                          </FormDescription>
                                          <FormControl>
                                            <Input
                                              placeholder="Authorization"
                                              autoComplete={
                                                MCP_CONFIG_AUTOCOMPLETE
                                              }
                                              {...field}
                                            />
                                          </FormControl>
                                          <FormMessage />
                                        </FormItem>
                                      )}
                                    />

                                    <FormField
                                      control={form.control}
                                      name="includeBearerPrefix"
                                      render={({ field }) => (
                                        <FormItem className="flex items-center gap-2 rounded-md border px-3 py-2 md:mb-0">
                                          <FormControl>
                                            <Checkbox
                                              checked={field.value}
                                              onCheckedChange={(checked) =>
                                                field.onChange(Boolean(checked))
                                              }
                                              id="include-bearer-prefix"
                                            />
                                          </FormControl>
                                          <FormLabel
                                            htmlFor="include-bearer-prefix"
                                            className="cursor-pointer font-normal"
                                          >
                                            Include Bearer Prefix
                                          </FormLabel>
                                        </FormItem>
                                      )}
                                    />
                                  </div>
                                </div>
                              )}
                              {authMethod === "aws_iam" && (
                                <AwsIamAuthFields form={form} />
                              )}
                              {authMethod === "workload_grant" && (
                                <WorkloadGrantAuthFields form={form} />
                              )}

                              {authMethod === "oauth_client_credentials" && (
                                <div className="space-y-4 border-t pt-5">
                                  <div>
                                    <p className="text-sm text-muted-foreground">
                                      Installations will prompt for a shared
                                      client ID, client secret, and audience.{" "}
                                      {appName} will exchange them for a
                                      short-lived bearer token at runtime and
                                      refresh it automatically.
                                    </p>
                                  </div>

                                  <FormField
                                    control={form.control}
                                    name="oauthConfig.authServerUrl"
                                    render={({ field }) => (
                                      <FormItem>
                                        <FormLabel>
                                          Authorization Server URL
                                        </FormLabel>
                                        <FormDescription>
                                          Optional discovery base URL when the
                                          token endpoint is derived from an auth
                                          server instead of entered directly.
                                        </FormDescription>
                                        <FormControl>
                                          <Input
                                            placeholder="https://auth.example.com"
                                            className="font-mono"
                                            {...field}
                                          />
                                        </FormControl>
                                        <FormMessage />
                                      </FormItem>
                                    )}
                                  />

                                  <FormField
                                    control={form.control}
                                    name="oauthConfig.wellKnownUrl"
                                    render={({ field }) => (
                                      <FormItem>
                                        <FormLabel>
                                          Well-Known Metadata URL
                                        </FormLabel>
                                        <FormDescription>
                                          Optional direct metadata endpoint
                                          override when discovery is
                                          non-standard.
                                        </FormDescription>
                                        <FormControl>
                                          <Input
                                            placeholder="https://auth.example.com/.well-known/openid-configuration"
                                            className="font-mono"
                                            {...field}
                                          />
                                        </FormControl>
                                        <FormMessage />
                                      </FormItem>
                                    )}
                                  />

                                  <FormField
                                    control={form.control}
                                    name="oauthConfig.tokenEndpoint"
                                    render={({ field }) => (
                                      <FormItem>
                                        <FormLabel>Token Endpoint</FormLabel>
                                        <FormDescription>
                                          Endpoint used to exchange the stored
                                          client credentials for a short-lived
                                          bearer token.
                                        </FormDescription>
                                        <FormControl>
                                          <Input
                                            placeholder="https://auth.example.com/oauth/token"
                                            className="font-mono"
                                            {...field}
                                          />
                                        </FormControl>
                                        <FormMessage />
                                      </FormItem>
                                    )}
                                  />

                                  <FormField
                                    control={form.control}
                                    name="oauthConfig.audience"
                                    render={({ field }) => (
                                      <FormItem>
                                        <FormLabel>Default Audience</FormLabel>
                                        <FormDescription>
                                          Optional default audience shown during
                                          installation. Teams can override it
                                          per shared connection.
                                        </FormDescription>
                                        <FormControl>
                                          <Input
                                            placeholder="https://api.example.com"
                                            className="font-mono"
                                            {...field}
                                          />
                                        </FormControl>
                                        <FormMessage />
                                      </FormItem>
                                    )}
                                  />

                                  <FormField
                                    control={form.control}
                                    name="oauthConfig.scopes"
                                    render={({ field }) => (
                                      <FormItem>
                                        <FormLabel>Scopes</FormLabel>
                                        <FormDescription>
                                          Optional comma-separated OAuth scopes
                                          to include in the client credentials
                                          token request.
                                        </FormDescription>
                                        <FormControl>
                                          <Input
                                            placeholder="read, write"
                                            className="font-mono"
                                            {...field}
                                          />
                                        </FormControl>
                                        <FormMessage />
                                      </FormItem>
                                    )}
                                  />
                                </div>
                              )}
                              {authMethod === "enterprise_managed" && (
                                <div className="space-y-4 border-t pt-5">
                                  <div>
                                    <p className="text-sm text-muted-foreground">
                                      Exchange the signed-in user&apos;s
                                      identity-provider token for a downstream
                                      credential for this MCP server.{" "}
                                      <ExternalDocsLink
                                        href={mcpAuthTokenExchangeDocsUrl}
                                        className="underline underline-offset-4"
                                      >
                                        Learn more
                                      </ExternalDocsLink>
                                    </p>
                                    <p className="mt-2 text-sm text-muted-foreground">
                                      {`${appName} will exchange that token at tool-call time. Use the fields below to choose what credential to request and how it should be sent to the upstream MCP server. Installations inherit these defaults automatically.`}
                                    </p>
                                  </div>

                                  <EnterpriseIdentityProviderField
                                    control={form.control}
                                    identityProviders={oidcIdentityProviders}
                                  />

                                  <FormField
                                    control={form.control}
                                    name="enterpriseManagedConfig"
                                    render={({ field }) => (
                                      <FormItem>
                                        <FormControl>
                                          <EnterpriseManagedCredentialFields
                                            value={
                                              (field.value as
                                                | EnterpriseManagedConfigInput
                                                | null
                                                | undefined) ?? null
                                            }
                                            onChange={field.onChange}
                                          />
                                        </FormControl>
                                        <FormMessage />
                                      </FormItem>
                                    )}
                                  />
                                </div>
                              )}
                              {authMethod === "idp_jwt" && (
                                <div className="space-y-4 border-t pt-5">
                                  <div>
                                    <p className="text-sm text-muted-foreground">
                                      {`${appName} will pass through the caller's IdP JWT to the upstream MCP server. In the current configuration this is sent as an Authorization: Bearer header. Use this when the upstream server validates the same JWT against the IdP's JWKS endpoint directly.`}{" "}
                                      <ExternalDocsLink
                                        href={mcpAuthJwksDocsUrl}
                                        className="underline underline-offset-4"
                                      >
                                        Learn more
                                      </ExternalDocsLink>
                                    </p>
                                  </div>

                                  <EnterpriseIdentityProviderField
                                    control={form.control}
                                    identityProviders={oidcIdentityProviders}
                                  />
                                </div>
                              )}
                            </div>
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      );
                    }}
                  />
                </SettingsSection>
              )}

              {(currentServerType === "remote" ||
                (currentServerType === "local" &&
                  currentTransportType === "streamable-http")) && (
                <SettingsSection
                  className={configurationSectionClass}
                  title={
                    <>
                      Headers
                      <ReinstallHint show={isHeadersDirty} />
                    </>
                  }
                  description="Extra values sent with every request to this server."
                >
                  {additionalHeaderFields.length === 0 ? (
                    <EmptyState
                      variant="inline"
                      title="No headers yet."
                      action={addHeaderButton}
                    />
                  ) : (
                    <div className="space-y-3">
                      <HeadersReadOnlyTable
                        form={form}
                        fields={additionalHeaderFields}
                        fieldNamePrefix="additionalHeaders"
                        onEdit={(index) =>
                          setHeaderDialog({ mode: "edit", index })
                        }
                        onDelete={(index) => removeAdditionalHeader(index)}
                      />
                      {addHeaderButton}
                    </div>
                  )}
                  <HeaderDialog
                    open={headerDialog !== null}
                    mode={headerDialog?.mode === "edit" ? "edit" : "add"}
                    initial={
                      headerDialog?.mode === "edit"
                        ? readHeaderRowAsDraft(form, headerDialog.index)
                        : null
                    }
                    existingHeaderNames={readOtherHeaderNames(
                      form,
                      additionalHeaderFields.length,
                      headerDialog?.mode === "edit" ? headerDialog.index : null,
                    )}
                    validateValue={validateConfigValue}
                    onClose={() => setHeaderDialog(null)}
                    onConfirm={(draft) => {
                      if (headerDialog?.mode === "add") {
                        appendAdditionalHeader(headerDraftToRow(draft));
                      } else if (headerDialog?.mode === "edit") {
                        applyHeaderDraftToRow(form, headerDialog.index, draft);
                      }
                      setHeaderDialog(null);
                    }}
                  />
                </SettingsSection>
              )}

              <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
                <CollapsibleTrigger asChild>
                  <UnstyledButton
                    type="button"
                    className="group flex w-full items-center gap-3 py-6 text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
                  >
                    <span className="min-w-0 flex-1 space-y-1.5">
                      <span className="block text-base font-semibold leading-none">
                        Advanced
                      </span>
                      <span className="block truncate text-sm text-muted-foreground">
                        {advancedSummary}
                      </span>
                    </span>
                    <ChevronDown
                      aria-hidden="true"
                      className="size-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180"
                    />
                  </UnstyledButton>
                </CollapsibleTrigger>
                <CollapsibleContent>
                  <SettingsSectionGroup className="border-t pt-8">
                    <SettingsSection
                      className={
                        isDesktopMcp ? "hidden" : configurationSectionClass
                      }
                      title="Environment"
                      description="Where this server runs and which resources it can reach."
                    >
                      <FormField
                        control={form.control}
                        name="environmentId"
                        render={({ field }) => (
                          <EnvironmentSelector
                            showLabel={false}
                            value={field.value ?? null}
                            onChange={(environmentId) => {
                              field.onChange(environmentId);
                              // The server's own environment is never one it
                              // is shared with.
                              form.setValue(
                                "sharedEnvironmentIds",
                                (
                                  form.getValues("sharedEnvironmentIds") ?? []
                                ).filter((id) => id !== environmentId),
                                { shouldDirty: true },
                              );
                            }}
                            resource="mcpRegistry"
                          />
                        )}
                      />
                      {sharesWithEnvironments ? (
                        <FormField
                          control={form.control}
                          name="sharedEnvironmentIds"
                          render={({ field }) => (
                            <EnvironmentSelector
                              mode="multiple"
                              className="mt-6"
                              label="Also available in"
                              helpText="Agents, MCP gateways and apps in these environments can use this server's tools too. A self-hosted server runs a copy in each of them, under that environment's rules."
                              placeholder="Its own environment only"
                              value={field.value ?? []}
                              onChange={field.onChange}
                              excludedValues={
                                watchedEnvironmentId
                                  ? [watchedEnvironmentId]
                                  : []
                              }
                              resource="mcpRegistry"
                              hideWhenOnlyDefault
                            />
                          )}
                        />
                      ) : null}
                    </SettingsSection>
                    <SettingsSection
                      title="Labels"
                      description="Key-value labels to organize and filter servers."
                    >
                      <ProfileLabels
                        ref={labelsRef}
                        labels={labels}
                        onLabelsChange={setLabels}
                        showLabel={false}
                        showDescription={false}
                      />
                    </SettingsSection>
                  </SettingsSectionGroup>
                </CollapsibleContent>
              </Collapsible>
            </SettingsSectionGroup>
          </div>
        </fieldset>

        {pendingSubmit !== null ? (
          <ReinstallConfirmBar
            // Mode was captured at submit-time by `computeCascadeOutcome`;
            // we honor that decision even if dirty state shifts while
            // the bar is up (e.g., user tweaks labels mid-confirm).
            mode={pendingSubmit.mode}
            layout={wizardPanel ? "page" : "dialog"}
            renamed={pendingSubmit.renamed}
            newName={pendingSubmit.values.name}
            isMultitenant={isMultitenant}
            affectedServerCount={affectedServerCount}
            isSubmitting={isConfirming}
            onCancel={() => setPendingSubmit(null)}
            onConfirm={confirmPendingSubmit}
          />
        ) : typeof footer === "function" ? (
          footer({
            isDirty,
            onReset: discard,
            hasBlockingErrors: hasEnvRuleViolations,
          })
        ) : (
          footer
        )}
      </form>
    </Form>
  );
}

function ReinstallHint({
  show,
  label = "requires reinstall",
}: {
  show: boolean;
  label?: string;
}) {
  if (!show) return null;
  return (
    <Badge variant="outline" className="ml-2 font-normal">
      {label}
    </Badge>
  );
}

function EnterpriseIdentityProviderField(params: {
  control: ReturnType<typeof useForm<McpCatalogFormValues>>["control"];
  identityProviders: Array<{
    id: string;
    providerId: string;
    issuer: string;
  }>;
}) {
  return (
    <FormField
      control={params.control}
      name="enterpriseManagedConfig.identityProviderId"
      render={({ field }) => (
        <FormItem>
          <FormLabel>
            Identity Provider <span className="text-destructive">*</span>
          </FormLabel>
          <FormDescription>
            Choose the same identity provider the MCP Gateway uses for this
            caller. This is required when the tool uses Resolve at call time or
            Identity Provider Token Exchange.
          </FormDescription>
          <FormControl>
            <IdentityProviderSelect
              identityProviders={params.identityProviders}
              value={field.value || null}
              onChange={(next) => field.onChange(next ?? "")}
              placeholder="Select an OIDC identity provider"
            />
          </FormControl>
          <FormMessage />
        </FormItem>
      )}
    />
  );
}

function AuthMethodCard(params: {
  title: string;
  description: string;
  icon: ReactNode;
  badge?: { label: string; variant?: "default" | "secondary" };
  customBadge?: ReactNode;
  selected: boolean;
  disabled?: boolean;
  disabledReason?: ReactNode | null;
  onSelect: () => void;
}) {
  const isDisabled = Boolean(params.disabled);
  return (
    <UnstyledButton
      type="button"
      aria-pressed={params.selected}
      aria-disabled={isDisabled}
      onClick={isDisabled ? undefined : params.onSelect}
      className={cn(
        "w-full cursor-pointer rounded-lg p-4 text-left",
        radioCardClass({ checked: params.selected, disabled: isDisabled }),
      )}
    >
      <div className="flex items-start gap-3">
        <div
          className={[
            "flex h-7 w-7 shrink-0 items-center justify-center rounded-md",
            params.selected
              ? "bg-primary text-primary-foreground"
              : "bg-muted text-muted-foreground",
          ].join(" ")}
        >
          {params.icon}
        </div>
        <div className="flex-1 min-w-0 space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-sm">{params.title}</span>
            {params.customBadge ??
              (params.badge && (
                <Badge
                  size="xs"
                  variant={params.badge.variant ?? "default"}
                  className="tracking-wide"
                >
                  {params.badge.label}
                </Badge>
              ))}
          </div>
          <p className="text-xs text-muted-foreground">{params.description}</p>
          {isDisabled && params.disabledReason ? (
            <div className="text-xs text-muted-foreground">
              {params.disabledReason}
            </div>
          ) : null}
        </div>
      </div>
    </UnstyledButton>
  );
}

export function formatRegistryServers(registryServers: string[]): string {
  if (registryServers.length === 0) {
    return "";
  }

  const [firstRegistry, ...remainingRegistries] = registryServers;
  if (remainingRegistries.length === 0) {
    return firstRegistry;
  }

  return `${firstRegistry} +${remainingRegistries.length} more`;
}

/**
 * What a desktop MCP server tells each computer: the command that starts it or
 * the URL where it listens. The value may stay empty: the item is then saved,
 * and cannot be added to a computer until it has one.
 */
function DesktopMcpFields({
  form,
}: {
  form: UseFormReturn<McpCatalogFormValues>;
}) {
  // A draft imported for another hosting has no desktop config yet.
  const config = form.watch("desktopConfig") ?? EMPTY_DESKTOP_CONFIG;
  const setConfig = (next: Partial<typeof config>) =>
    form.setValue(
      "desktopConfig",
      { ...config, ...next },
      { shouldDirty: true, shouldValidate: form.formState.isSubmitted },
    );
  return (
    <DesktopMcpTargetField
      idPrefix="desktop-mcp-target"
      kind={config.kind}
      value={config.value}
      onValueChange={(value) => setConfig({ value })}
      error={form.formState.errors.desktopConfig?.value?.message}
      autoComplete={MCP_CONFIG_AUTOCOMPLETE}
    />
  );
}

/**
 * Remote, self-hosted or desktop: the choice that decides every section below
 * it, so it gets a full-width control rather than a small dropdown.
 */
function HostingChoice({
  value,
  localEnabled,
  onChange,
}: {
  value: McpCatalogFormValues["serverType"];
  localEnabled: boolean;
  onChange: (value: McpCatalogFormValues["serverType"]) => void;
}) {
  const { isDocker } = useOrchestrator();
  const options = [
    {
      value: "remote" as const,
      title: "Remote",
      description: "Connect to a server running elsewhere.",
      icon: Globe,
      disabled: false,
      beta: false,
    },
    {
      value: "local" as const,
      title: "Self-hosted",
      description: localEnabled ? (
        isDocker ? (
          "Run it in a Docker container."
        ) : (
          "Run it in your Kubernetes cluster."
        )
      ) : (
        <LocalMcpDisabledMessage />
      ),
      icon: Server,
      disabled: !localEnabled,
      beta: false,
    },
    {
      value: "desktop_mcp" as const,
      title: "Desktop",
      description: "Runs an MCP server installed on a user's device.",
      icon: Laptop,
      disabled: false,
      beta: true,
    },
  ];
  return (
    <div className="space-y-2">
      <Label id="server-hosting-label">Hosting</Label>
      <RadioGroup
        aria-labelledby="server-hosting-label"
        value={value}
        onValueChange={(next) =>
          onChange(next as McpCatalogFormValues["serverType"])
        }
        className={cn(
          "grid gap-3",
          options.length === 3 ? "sm:grid-cols-3" : "sm:grid-cols-2",
        )}
      >
        {options.map((option) => {
          const Icon = option.icon;
          return (
            <Label
              key={option.value}
              htmlFor={`server-hosting-${option.value}`}
              className={cn(
                "flex cursor-pointer items-start gap-3 rounded-lg px-4 py-3 font-normal",
                radioCardClass({ checked: value === option.value }),
              )}
            >
              <RadioGroupItem
                id={`server-hosting-${option.value}`}
                value={option.value}
                disabled={option.disabled}
                className="sr-only"
              />
              <Icon
                aria-hidden="true"
                className="mt-0.5 size-4 shrink-0 text-muted-foreground"
              />
              <span className="min-w-0 space-y-0.5">
                <span className="flex items-center gap-2 text-sm font-medium">
                  <span>{option.title}</span>
                  {option.beta && <BetaBadge />}
                </span>
                <span className="block text-xs text-muted-foreground">
                  {option.description}
                </span>
              </span>
            </Label>
          );
        })}
      </RadioGroup>
    </div>
  );
}

/**
 * Discovery and endpoint overrides for OAuth: needed only for providers that
 * do not publish standard metadata, so they stay closed unless one is set or
 * failing validation.
 */
function OAuthOverrides({
  hasErrors,
  hasValues,
  children,
}: {
  hasErrors: boolean;
  hasValues: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(hasValues);
  useEffect(() => {
    if (hasErrors) setOpen(true);
  }, [hasErrors]);
  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="rounded-md border"
    >
      <CollapsibleTrigger asChild>
        <UnstyledButton
          type="button"
          className="group flex w-full items-center gap-3 rounded-md px-4 py-3 text-left outline-none transition-colors hover:bg-muted/50 focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-medium">
              Discovery overrides
            </span>
            <span className="block text-xs text-muted-foreground">
              {hasValues
                ? "Custom endpoints set."
                : "Discovered from the server. Override only for non-standard providers."}
            </span>
          </span>
          <ChevronDown
            aria-hidden="true"
            className="size-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180"
          />
        </UnstyledButton>
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-4 border-t px-4 py-4">
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}

function McpRuntimeTierField({
  form,
}: {
  form: UseFormReturn<McpCatalogFormValues>;
}) {
  const { data: resolved } = useMcpRuntimeTiers();
  const tiers = resolved?.tiers ?? [];
  return (
    <FormField
      control={form.control}
      name="localConfig.runtimeTier"
      render={({ field }) => (
        <FormItem>
          <FormLabel>Runtime tier</FormLabel>
          <Select
            value={
              !resolved
                ? ""
                : field.value
                  ? `tier:${findMcpRuntimeTier(tiers, field.value)?.name ?? field.value}`
                  : "default"
            }
            disabled={!resolved}
            onValueChange={(tier) =>
              field.onChange(tier === "default" ? undefined : tier.slice(5))
            }
          >
            <FormControl>
              <SelectTrigger className="w-full">
                <SelectValue placeholder="Loading tiers…" />
              </SelectTrigger>
            </FormControl>
            <SelectContent>
              <SelectItem value="default">Deployment defaults</SelectItem>
              {resolved &&
                field.value &&
                !findMcpRuntimeTier(tiers, field.value) && (
                  <SelectItem value={`tier:${field.value}`}>
                    {field.value} (unavailable)
                  </SelectItem>
                )}
              {tiers.map((tier) => (
                <SelectItem key={tier.name} value={`tier:${tier.name}`}>
                  {tier.name}:{" "}
                  {summarizeAgentRuntimeTier({ ...tier, workspaceGiB: null })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <FormDescription>
            Manage MCP runtime tiers in Settings → MCP.
          </FormDescription>
          <FormMessage />
        </FormItem>
      )}
    />
  );
}
