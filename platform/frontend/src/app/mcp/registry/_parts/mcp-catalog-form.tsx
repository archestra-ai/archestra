"use client";

import {
  type archestraApiTypes,
  DocsPage,
  findMcpRuntimeTier,
  getDefaultMcpImagePullPolicy,
  getRequiredOAuthAppCredentialState,
  isBuiltInCatalogId,
  summarizeAgentRuntimeTier,
} from "@archestra/shared";
import { zodResolver } from "@hookform/resolvers/zod";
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
import { useEffect, useMemo, useRef, useState } from "react";
import { type UseFormReturn, useFieldArray, useForm } from "react-hook-form";
import {
  type ProfileLabel,
  ProfileLabels,
  type ProfileLabelsRef,
} from "@/components/agent-labels";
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
import { HeaderDialog, type HeaderDraft } from "@/components/header-dialog";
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
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useIdentityProviders } from "@/lib/auth/identity-provider-read.query";
import { useEnterpriseFeature, useFeature } from "@/lib/config/config.query";
import { getFrontendDocsUrl } from "@/lib/docs/docs";
import dynamic from "@/lib/dynamic";
import { useEnvironments } from "@/lib/environment.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useDefaultEnvironmentSeed } from "@/lib/hooks/use-default-environment-seed";
import { useK8sImagePullSecrets } from "@/lib/mcp/internal-mcp-catalog.query";
import { MCP_CONFIG_AUTOCOMPLETE } from "@/lib/mcp/mcp-form-autocomplete";
import { useMcpDeploymentPermission } from "@/lib/mcp/use-mcp-deployment-permission";
import { useOrchestrator } from "@/lib/mcp/use-orchestrator";
import {
  useDefaultEnvironment,
  useMcpRuntimeTiers,
} from "@/lib/organization.query";
import { cn } from "@/lib/utils/tailwind";
import {
  type CascadeSnapshot,
  computeCascadeOutcome,
} from "./cascade-decision";
import { CatalogInstructions } from "./catalog-instructions";
import {
  compileValidationRegex,
  validateFieldAgainstRegex,
} from "./environment-validation-helpers";
import { LocalMcpDisabledMessage } from "./local-mcp-disabled-message";
import {
  formSchema,
  type McpCatalogFormValues,
} from "./mcp-catalog-form.types";
import {
  emptyOauthFormConfig,
  transformCatalogItemToFormValues,
  transformFormToApiData,
} from "./mcp-catalog-form.utils";
import { SettingsThatNeedKubernetes } from "./settings-that-need-kubernetes";

const AwsIamAuthFields = dynamic(() =>
  // oxlint-disable-next-line no-restricted-imports -- dual-licensed at request time
  import("./aws-iam-auth-fields.ee").then((m) => ({
    default: m.AwsIamAuthFields,
  })),
);

const WorkloadGrantAuthFields = dynamic(() =>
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
  const savedSecretsSource = initialValues ?? inheritSecretsFrom;
  // Pre-existing secret env-var keys, used to render a `••••••••` placeholder.
  const storedSecretKeys = useMemo(() => {
    if (
      savedSecretsSource?.serverType !== "local" ||
      !savedSecretsSource.localConfig
    ) {
      return new Set<string>();
    }
    return new Set(
      (savedSecretsSource.localConfig.environment ?? [])
        .filter((env) => env.type === "secret")
        .map((env) => env.key),
    );
  }, [savedSecretsSource]);

  // Get MCP server base image from backend features endpoint
  const mcpServerBaseImage = useFeature("mcpServerBaseImage") ?? "";

  const isLocalMcpEnabled = useFeature("localMcpServers");
  const isEnterpriseCoreEnabled = useEnterpriseFeature("core");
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
  const { data: canUpdateAdvancedSettings } = useMcpDeploymentPermission(
    initialValues?.id,
  );
  const { data: canReadIdentityProviders } = useHasPermissions({
    identityProvider: ["read"],
  });
  const { data: identityProviders = [] } = useIdentityProviders({
    enabled: isEnterpriseCoreEnabled && !!canReadIdentityProviders,
  });
  const oidcIdentityProviders = useMemo(
    () => identityProviders.filter((provider) => provider.oidcConfig != null),
    [identityProviders],
  );
  const hasOidcIdentityProviders = oidcIdentityProviders.length > 0;
  const defaultIdentityProviderId =
    oidcIdentityProviders.length === 1 ? oidcIdentityProviders[0]?.id : null;

  const hasSavedClientSecret = Boolean(
    savedSecretsSource?.clientSecretId ||
    savedSecretsSource?.oauthConfig?.client_secret?.trim(),
  );
  const schema = useMemo(
    () =>
      formSchema.superRefine((values, ctx) => {
        if (detailsOnly || values.authMethod !== "oauth") return;

        const { missingClientId, missingClientSecret } =
          getRequiredOAuthAppCredentialState({
            serverType: values.serverType,
            oauthConfig: values.oauthConfig,
            hasSavedSecret: hasSavedClientSecret,
          });
        if (missingClientId) {
          ctx.addIssue({
            code: "custom",
            path: ["oauthConfig", "client_id"],
            message: "Enter the Client ID.",
          });
        }
        if (missingClientSecret) {
          ctx.addIssue({
            code: "custom",
            path: ["oauthConfig", "client_secret"],
            message: "Enter the Client Secret.",
          });
        }
      }),
    [detailsOnly, hasSavedClientSecret],
  );
  const form = useForm<McpCatalogFormValues>({
    // oxlint-disable-next-line typescript/no-explicit-any -- Version mismatch between @hookform/resolvers and Zod
    resolver: zodResolver(schema as any),
    defaultValues: withCreationAccess(
      initialValues
        ? transformCatalogItemToFormValues(initialValues)
        : (formValues ?? {
            name: "",
            description: "",
            icon: null,
            serverType: "remote",
            multitenant: false,
            serverUrl: "",
            authMethod: "none",
            includeBearerPrefix: true,
            authHeaderName: "",
            additionalHeaders: [],
            enterpriseManagedConfig: null,
            oauthConfig: emptyOauthFormConfig(),
            localConfig: {
              command: "",
              arguments: "",
              environment: [],
              envFrom: [],
              dockerImage: "",
              transportType: "streamable-http",
              httpPort: "",
              httpPath: "/mcp",
              serviceAccount: "",
              imagePullSecrets: [],
            },
            desktopConfig: EMPTY_DESKTOP_CONFIG,
            scope: "personal",
            teams: [],
            environmentId: null,
            sharedEnvironmentIds: [],
          }),
      mode,
    ),
  });

  // Expose imperative submit to parent
  useEffect(() => {
    if (submitRef) {
      submitRef.current = form.handleSubmit((values) =>
        onSubmit(values, form),
      ) as () => Promise<void>;
    }
    return () => {
      if (submitRef) submitRef.current = null;
    };
  }, [submitRef, form, onSubmit]);

  const authMethod = form.watch("authMethod");
  const { isSubmitted } = form.formState;
  useEffect(() => {
    // Recompute errors against the active auth method after a failed submit.
    // Keep validation errors on shared fields and restore errors if the user
    // returns to an invalid draft.
    if (isSubmitted) {
      void form.trigger([
        "oauthConfig",
        "authHeaderName",
        "enterpriseManagedConfig",
        "additionalHeaders",
        "localConfig.transportType",
      ]);
    }
  }, [authMethod, form, isSubmitted]);

  const instructions = form.watch("instructions");
  const currentServerType = form.watch("serverType");

  // Secrets set on the server directly that have no value, typed or saved:
  // e.g. a clone that did not get the source's saved secrets.
  const watchedEnvironment = form.watch("localConfig.environment");
  const secretKeysWithoutValue = (
    currentServerType === "local" ? (watchedEnvironment ?? []) : []
  )
    .filter(
      (env) =>
        env.type === "secret" &&
        !env.promptOnInstallation &&
        !env.credentialId &&
        !env.value?.trim() &&
        env.key.trim() &&
        !storedSecretKeys.has(env.key),
    )
    .map((env) => env.key);

  const requiresOAuthClientCredentials =
    authMethod === "oauth" &&
    getRequiredOAuthAppCredentialState({
      serverType: currentServerType,
      oauthConfig: {
        requires_client_credentials: form.watch(
          "oauthConfig.requires_client_credentials",
        ),
      },
    }).required;
  // A desktop MCP server runs on each user's own computer: none of the
  // connection, deployment or authentication sections apply to it.
  const isDesktopMcp = currentServerType === "desktop_mcp";
  // Only a self-hosted or remote server can be shared with more environments.
  const sharesWithEnvironments =
    currentServerType === "local" || currentServerType === "remote";
  const currentTransportType = form.watch("localConfig.transportType");
  const isMultitenant = Boolean(form.watch("multitenant"));
  const isTenancyLocked = Boolean(initialValues);
  const selectedIdentityProviderId = form.watch(
    "enterpriseManagedConfig.identityProviderId",
  );

  const handleAuthMethodChange = (
    nextAuthMethod: McpCatalogFormValues["authMethod"],
  ) => {
    const previousAuthMethod = form.getValues("authMethod");
    if (nextAuthMethod === previousAuthMethod) return;
    form.setValue("authMethod", nextAuthMethod, { shouldDirty: true });
    if (nextAuthMethod === "aws_iam" && !form.getValues("awsIamConfig")) {
      form.setValue(
        "awsIamConfig",
        { roleArn: "", region: "", service: "bedrock-agentcore" },
        { shouldDirty: true },
      );
    }

    if (nextAuthMethod === "none" || nextAuthMethod === "auth_header") {
      form.setValue("requiresAuth", nextAuthMethod === "auth_header", {
        shouldDirty: true,
      });
    }

    if (
      (previousAuthMethod === "auth_header" || nextAuthMethod === "none") &&
      nextAuthMethod !== "auth_header"
    ) {
      const existingHeaders = form.getValues("additionalHeaders") ?? [];
      const filtered = existingHeaders.filter(
        (header) =>
          !header.includeBearerPrefix &&
          !(header.promptOnInstallation && header.sourceAuthFieldName),
      );
      if (filtered.length !== existingHeaders.length) {
        form.setValue("additionalHeaders", filtered, { shouldDirty: true });
      }
    }

    if (
      nextAuthMethod === "oauth" ||
      nextAuthMethod === "oauth_client_credentials"
    ) {
      form.setValue(
        "oauthConfig.grantType",
        nextAuthMethod === "oauth"
          ? "authorization_code"
          : "client_credentials",
        { shouldDirty: true },
      );
    }

    if (nextAuthMethod === "enterprise_managed") {
      form.setValue(
        "enterpriseManagedConfig",
        {
          ...(form.getValues("enterpriseManagedConfig") ?? {}),
          identityProviderId:
            form.getValues("enterpriseManagedConfig.identityProviderId") ??
            defaultIdentityProviderId ??
            undefined,
          assertionMode: "exchange",
        },
        { shouldDirty: true },
      );
      return;
    }

    if (nextAuthMethod === "idp_jwt") {
      form.setValue(
        "enterpriseManagedConfig",
        {
          identityProviderId:
            form.getValues("enterpriseManagedConfig.identityProviderId") ??
            defaultIdentityProviderId ??
            undefined,
          assertionMode: "passthrough",
          requestedCredentialType: "bearer_token",
          tokenInjectionMode: "authorization_bearer",
        },
        { shouldDirty: true },
      );
      return;
    }

    if (nextAuthMethod === "auth_header") {
      const existingHeaders = form.getValues("additionalHeaders") ?? [];
      const hasAuthHeader = existingHeaders.some(
        (header) => header.includeBearerPrefix,
      );
      if (!hasAuthHeader) {
        // Bearer-token credential — always sensitive. The Add Header
        // dialog forces this choice on manual additions, but the
        // token-auth flow seeds the row programmatically and so must
        // own the default itself.
        form.setValue("managesAuthFields", true, { shouldDirty: true });
        appendAdditionalHeader({
          fieldName: undefined,
          sourceAuthFieldName: "authorization",
          headerName: "Authorization",
          promptOnInstallation: true,
          required: true,
          value: "",
          description: "",
          includeBearerPrefix: true,
          sensitive: true,
        });
      }
    }

    form.setValue("enterpriseManagedConfig", null, { shouldDirty: true });
  };

  useEffect(() => {
    if (
      (!isEnterpriseCoreEnabled || !hasOidcIdentityProviders) &&
      (authMethod === "enterprise_managed" || authMethod === "idp_jwt")
    ) {
      form.setValue("authMethod", "none", { shouldDirty: true });
      form.setValue("enterpriseManagedConfig", null, { shouldDirty: true });
    }
  }, [authMethod, form, hasOidcIdentityProviders, isEnterpriseCoreEnabled]);

  const handleMultitenantChange = (nextMultitenant: boolean) => {
    form.setValue("multitenant", nextMultitenant, { shouldDirty: true });

    if (!nextMultitenant) {
      handleAuthMethodChange("none");
      return;
    }

    const envVars = form.getValues("localConfig.environment") ?? [];
    const next = envVars.map((envVar) =>
      envVar.promptOnInstallation
        ? { ...envVar, promptOnInstallation: false, required: false }
        : envVar,
    );
    if (next.some((envVar, i) => envVar !== envVars[i])) {
      form.setValue("localConfig.environment", next, { shouldDirty: true });
    }
  };

  useEffect(() => {
    if (
      defaultIdentityProviderId &&
      (authMethod === "enterprise_managed" || authMethod === "idp_jwt") &&
      !selectedIdentityProviderId
    ) {
      form.setValue(
        "enterpriseManagedConfig.identityProviderId",
        defaultIdentityProviderId,
        { shouldDirty: true },
      );
    }
  }, [authMethod, defaultIdentityProviderId, form, selectedIdentityProviderId]);

  // Baseline `additionalHeaders` derived from `initialValues.userConfig`.
  // Used by `isHeadersDirty`'s schema-evolution check — RHF's
  // `dirtyFields.additionalHeaders` only tells us SOMETHING in the
  // array changed; we need the actual prev shape to classify what kind
  // of change (forward-compatible vs breaking).
  const initialAdditionalHeaders = useMemo(
    () => deriveAdditionalHeaders(initialValues?.userConfig),
    [initialValues?.userConfig],
  );

  // Labels state (managed separately from react-hook-form)
  const initialLabelsFromProps = useMemo(
    () =>
      initialValues?.labels?.map((l) => ({ key: l.key, value: l.value })) ?? [],
    [initialValues?.labels],
  );
  const [labels, setLabels] = useState<ProfileLabel[]>(initialLabelsFromProps);
  // Baseline for dirty comparison; updated after save to mirror form.reset behavior
  const [labelsBaseline, setLabelsBaseline] = useState<ProfileLabel[]>(
    initialLabelsFromProps,
  );
  const labelsRef = useRef<ProfileLabelsRef>(null);

  // Report dirty state to parent (includes label changes)
  const { isDirty: isFormDirty, dirtyFields } = form.formState;

  // Granular dirty flags used to show contextual reinstall hints in edit mode.
  // Editing any of these on a deployed catalog item invalidates existing install
  // credentials or redeploys the pod — admins must reinstall + re-enter creds.
  //
  // CAVEAT — react-hook-form's `dirtyFields` representation: for ARRAYS
  // (additionalHeaders, localConfig.environment), it allocates an entry per
  // array index with every leaf as a boolean. A form initialized with
  // `additionalHeaders: [{...}]` (e.g., one header derived from userConfig)
  // produces `dirtyFields.additionalHeaders = [{...all leaves false}]` —
  // a NON-EMPTY ARRAY that is `Boolean(...)`-truthy even though nothing
  // was actually edited. `isReallyDirty` walks the tree and only returns
  // true when SOME leaf is actually true.
  const isNameDirty = mode === "edit" && isReallyDirty(dirtyFields.name);
  // Built-in items (the browser-preview Playwright server) are system-managed
  // and app-backed catalogs' names are owned by the Apps API: the backend
  // silently strips `name` from their PUTs, so an editable field would be a
  // lie — lock it instead.
  const isAppBacked = initialValues?.serverType === "app";
  const isNameLocked =
    mode === "edit" &&
    initialValues !== undefined &&
    (isBuiltInCatalogId(initialValues.id) || isAppBacked);
  const isServerUrlDirty =
    mode === "edit" && isReallyDirty(dirtyFields.serverUrl);
  const isAuthDirty =
    mode === "edit" &&
    (isReallyDirty(dirtyFields.authMethod) ||
      isReallyDirty(dirtyFields.authHeaderName) ||
      isReallyDirty(dirtyFields.includeBearerPrefix) ||
      isReallyDirty(dirtyFields.oauthConfig) ||
      isReallyDirty(dirtyFields.enterpriseManagedConfig) ||
      isReallyDirty(dirtyFields.awsIamConfig) ||
      isReallyDirty(dirtyFields.workloadGrantConfig));
  // Env-var dirtiness alone isn't enough to require reinstall — adding an
  // OPTIONAL prompted env var leaves existing installs valid (they just
  // don't fill the new var). Mirror the backend's `promptedEnvVarsChanged`
  // schema-evolution rules in `backend/src/services/mcp-reinstall.ts` so
  // the bar's prediction matches what the backend will actually do.
  const isEnvDirty =
    mode === "edit" &&
    isReallyDirty(dirtyFields.localConfig?.environment) &&
    envChangeRequiresReinstall(
      initialValues?.localConfig?.environment,
      form.watch("localConfig.environment"),
    );
  // Same shape as `isEnvDirty` — `additionalHeaders` array dirty is too
  // coarse on its own (adding an OPTIONAL per-install header is forward-
  // compatible — existing installs that don't fill it stay valid).
  // Mirror of backend's userConfig schema-evolution semantics, see
  // `additionalHeadersChangeRequiresReinstall` below.
  const isHeadersDirty =
    mode === "edit" &&
    isReallyDirty(dirtyFields.additionalHeaders) &&
    additionalHeadersChangeRequiresReinstall(
      initialAdditionalHeaders,
      form.watch("additionalHeaders"),
    );
  // Per-field deployment dirty flags. Each of these maps to a field in the
  // backend's `localExecutionConfigChanged` heuristic
  // (backend/src/services/mcp-reinstall.ts).
  const localConfigDirty = dirtyFields.localConfig as
    | Record<string, unknown>
    | undefined;
  const deploymentField = (key: string) =>
    mode === "edit" && isReallyDirty(localConfigDirty?.[key]);
  const isCommandDirty = deploymentField("command");
  const isArgumentsDirty = deploymentField("arguments");
  const isDockerImageDirty = deploymentField("dockerImage");
  const isTransportTypeDirty = deploymentField("transportType");
  const isHttpPortDirty = deploymentField("httpPort");
  const isHttpPathDirty = deploymentField("httpPath");
  const isImagePullPolicyDirty = deploymentField("imagePullPolicy");
  const isResourcesDirty = deploymentField("runtimeTier");

  // The per-field `is*Dirty` flags below drive `ReinstallHint` badges
  // next to individual inputs. The form-level cascade decision lives in
  // `computeCascadeOutcome` (cascade-decision.ts).
  const areLabelsChanged = useMemo(() => {
    if (labels.length !== labelsBaseline.length) return true;
    return labels.some(
      (l, i) =>
        l.key !== labelsBaseline[i].key || l.value !== labelsBaseline[i].value,
    );
  }, [labels, labelsBaseline]);
  const isDirty = isFormDirty || areLabelsChanged;
  useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);

  const { data: environmentList } = useEnvironments();
  const environments = environmentList?.environments;
  const defaultEnvironment = useDefaultEnvironment();
  // Validate static config values (env vars + headers) against the rule of the
  // environment this item is bound to (or the org default when unbound), so a
  // forbidden value is flagged inline and can't be saved. Passed to both
  // EnvironmentVariablesFormField instances below.
  const watchedEnvironmentId = form.watch("environmentId");
  // A brand-new catalog item starts in the org's configured landing environment
  // for MCP servers; editing an existing one keeps whatever it is bound to.
  useDefaultEnvironmentSeed({
    resource: "mcpRegistry",
    enabled: !initialValues,
    apply: (environmentId) => form.setValue("environmentId", environmentId),
  });
  const boundEnvironment = watchedEnvironmentId
    ? environments?.find((e) => e.id === watchedEnvironmentId)
    : null;
  const boundEnvironmentName =
    boundEnvironment?.name ?? defaultEnvironment.name;
  const boundValidationRegex = compileValidationRegex(
    boundEnvironment
      ? boundEnvironment.validationRegex
      : defaultEnvironment.validationRegex,
  );
  const validateConfigValue = boundValidationRegex
    ? (value: string): string | null =>
        validateFieldAgainstRegex({
          value,
          regex: boundValidationRegex,
          valueType: "string",
          environmentName: boundEnvironmentName,
        })
    : undefined;
  // Already-stored static values that violate the bound environment's rule —
  // e.g. after switching the item to a stricter environment. The add/edit
  // dialogs block typing a bad value, but a value entered under a laxer
  // environment only surfaces here, where it blocks Save until fixed.
  //
  // Only scan the fields actually live for the current server type: env vars
  // for local, headers for remote, neither for desktop MCP. A local server
  // submits no headers and a remote one submits no localConfig.environment,
  // so scanning the inactive (and hidden) set would block Save on a field the
  // user can't even see.
  const watchedEnvVars = form.watch("localConfig.environment");
  const watchedHeaders = form.watch("additionalHeaders");
  const envRuleViolations: string[] = [];
  if (validateConfigValue) {
    if (currentServerType === "local") {
      for (const envVar of watchedEnvVars ?? []) {
        if (
          envVar.type === "plain_text" &&
          !envVar.promptOnInstallation &&
          envVar.value &&
          validateConfigValue(envVar.value)
        ) {
          envRuleViolations.push(envVar.key);
        }
      }
    } else if (!isDesktopMcp) {
      for (const header of watchedHeaders ?? []) {
        if (
          !header.promptOnInstallation &&
          !header.sensitive &&
          header.value &&
          validateConfigValue(header.value)
        ) {
          envRuleViolations.push(header.headerName);
        }
      }
    }
  }
  // Stored values the environment rejects are for whoever may change the
  // configuration; they never block someone editing the details alone.
  const hasEnvRuleViolations = !detailsOnly && envRuleViolations.length > 0;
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

  // Use field array for environment variables
  const { fields, append, remove } = useFieldArray({
    control: form.control,
    name: "localConfig.environment",
  });

  // Use field array for envFrom (existing K8s Secrets/ConfigMaps)
  const {
    fields: envFromFields,
    append: appendEnvFrom,
    remove: removeEnvFrom,
  } = useFieldArray({
    control: form.control,
    name: "localConfig.envFrom",
  });

  // Use field array for imagePullSecrets
  const {
    fields: imagePullSecretFields,
    append: appendImagePullSecret,
    remove: removeImagePullSecret,
    update: updateImagePullSecret,
  } = useFieldArray({
    control: form.control,
    name: "localConfig.imagePullSecrets",
  });

  const existingSecretsOnDocker = isDocker
    ? imagePullSecretFields.filter(({ source }) => source === "existing").length
    : 0;

  const {
    fields: additionalHeaderFields,
    append: appendAdditionalHeader,
    remove: removeAdditionalHeader,
  } = useFieldArray({
    control: form.control,
    name: "additionalHeaders",
  });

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

  // Reset form when formValues change (catalog pre-fill in create mode)
  useEffect(() => {
    if (formValues && !initialValues) {
      form.reset(withCreationAccess(formValues, mode));
      setLabels(
        formValues.labels?.map((l) => ({ key: l.key, value: l.value })) ?? [],
      );
    }
  }, [formValues, initialValues, form, mode]);

  // Reset form when initial values change (for edit mode)
  useEffect(() => {
    if (initialValues) {
      const transformedValues = transformCatalogItemToFormValues(initialValues);
      form.reset(withCreationAccess(transformedValues, mode));
      // Reset labels state
      const resetLabels =
        initialValues.labels?.map((l) => ({ key: l.key, value: l.value })) ??
        [];
      setLabels(resetLabels);
      setLabelsBaseline(resetLabels);
      // Note: teamId cannot be derived from path, so we leave it null (user can reselect if needed)
    }
  }, [mode, initialValues, form]);

  // The bar's mode is captured at submit-time so the bar stays consistent
  // even if the form state drifts during the confirm step. `null` means
  // no bar.
  const [pendingSubmit, setPendingSubmit] = useState<{
    values: McpCatalogFormValues;
    mode: "manual" | "auto" | "rename";
    renamed: boolean;
  } | null>(null);
  // `form.formState.isSubmitting` clears the moment `handleSubmit`
  // returns (which we do early to show the bar), so it can't drive the
  // bar's spinner — track the bar→save phase ourselves.
  const [isConfirming, setIsConfirming] = useState(false);
  // A synchronous in-flight latch. The Save button's `disabled` reflects the
  // mutation's `isPending`, but that is React state and only takes effect on
  // the next render — a fast double-click fires two submits before it flips.
  // Two concurrent saves race the team-assignment delete-then-reinsert and the
  // loser hits a unique-constraint violation. This latch drops the second call.
  const submitInFlightRef = useRef(false);

  const performSubmit = async (values: McpCatalogFormValues) => {
    if (submitInFlightRef.current) return;
    submitInFlightRef.current = true;
    try {
      // Save any unsaved label before submitting
      const updatedLabels = labelsRef.current?.saveUnsavedLabel() || labels;
      const submittedValues = { ...values, labels: updatedLabels };
      await onSubmit(submittedValues, form);
      // Reset baselines to what was just submitted so isDirty becomes false.
      // initialValues from the parent may not change reference after save
      // (TanStack Query structural sharing), and secret values are stored
      // separately so the catalog item itself may round-trip unchanged.
      form.reset(submittedValues, { keepValues: true });
      setLabelsBaseline(updatedLabels);
    } finally {
      submitInFlightRef.current = false;
    }
  };

  const handleSubmit = async (values: McpCatalogFormValues) => {
    // Stored values may violate the bound environment's rule (e.g. after an
    // environment switch). The Save button is disabled in that state, but guard
    // here too so an Enter-key submit can't bypass it.
    if (hasEnvRuleViolations) return;
    // Cascade-confirm decision delegated to a pure function so it can be
    // matrix-tested without rendering, and so frontend + backend share
    // the same decision tree shape. See `cascade-decision.ts`.
    if (mode === "edit") {
      const submitted = transformFormToApiData(values);
      const decision = computeCascadeOutcome(
        (initialValues ?? {}) as CascadeSnapshot,
        // A details-only editor sends the details alone, so the rest of the
        // stored config is what the server keeps: only a rename can matter.
        (detailsOnly
          ? {
              ...initialValues,
              name: submitted.name,
              description: submitted.description,
              icon: submitted.icon,
            }
          : submitted) as CascadeSnapshot,
        { affectedServerCount },
      );
      if (decision.mode !== "skip") {
        setPendingSubmit({
          values,
          mode: decision.mode,
          renamed: decision.renamed,
        });
        return;
      }
    }
    await performSubmit(values);
  };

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
            onConfirm={async () => {
              // Keep `pendingSubmit` set during the await so the bar
              // stays visible (spinner + disabled buttons) until the
              // mutation completes.
              setIsConfirming(true);
              try {
                await performSubmit(pendingSubmit.values);
              } finally {
                setIsConfirming(false);
                setPendingSubmit(null);
              }
            }}
          />
        ) : typeof footer === "function" ? (
          footer({
            isDirty,
            onReset: () => {
              form.reset();
              setLabels(labelsBaseline);
            },
            hasBlockingErrors: hasEnvRuleViolations,
          })
        ) : (
          footer
        )}
      </form>
    </Form>
  );
}

/**
 * Recursively check whether a `react-hook-form` dirtyFields branch
 * actually has any dirty leaf. Necessary because RHF's dirty-tracking
 * for arrays allocates an entry per index with per-leaf booleans even
 * when nothing changed — so a `Boolean(dirtyFields.someArray)` check
 * misfires on every form that has any non-empty array (e.g.,
 * additionalHeaders, localConfig.environment).
 */
function isReallyDirty(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (value === true) return true;
  if (Array.isArray(value)) return value.some(isReallyDirty);
  if (typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some(isReallyDirty);
  }
  return Boolean(value);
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

type PromptedEnvVarInfo = {
  required: boolean;
  type: string;
  mounted: boolean;
};

/**
 * Mirror of `promptedEnvVarsChanged` in
 * `backend/src/services/mcp-reinstall.ts`. Returns true only when an env
 * array change actually invalidates existing installs:
 *
 *   - Added OPTIONAL prompted var → existing installs stay valid (false)
 *   - Added REQUIRED prompted var → existing installs missing required → true
 *   - Removed prompted var        → stored value for removed var → true
 *   - Type change                 → storage moved (e.g. plain ↔ secret) → true
 *   - required false → true       → existing installs invalid → true
 *   - required true → false       → existing installs still valid → false
 *
 * For NON-prompted env vars (the catalog-template ones whose values ARE
 * part of the catalog), any change to value, key, type, or membership is
 * a real catalog-spec change that the pod needs to pick up → true.
 *
 * Keep the two implementations in sync — they're the user-visible warning
 * and the authoritative gate respectively. Mismatch is a silent UX bug.
 */
function envChangeRequiresReinstall(prev: unknown, next: unknown): boolean {
  const prevArr = Array.isArray(prev) ? (prev as RawEnvVar[]) : [];
  const nextArr = Array.isArray(next) ? (next as RawEnvVar[]) : [];

  // Non-prompted vars: catalog-template, full value comparison.
  const prevNonPrompted = nonPromptedSnapshot(prevArr);
  const nextNonPrompted = nonPromptedSnapshot(nextArr);
  if (JSON.stringify(prevNonPrompted) !== JSON.stringify(nextNonPrompted)) {
    return true;
  }

  // Prompted vars: schema-evolution rules (see comment above).
  const prevMap = promptedMap(prevArr);
  const nextMap = promptedMap(nextArr);
  for (const [key, prevVal] of prevMap) {
    const nextVal = nextMap.get(key);
    if (!nextVal) return true;
    if (nextVal.type !== prevVal.type) return true;
    if (!prevVal.required && nextVal.required) return true;
    // Runtime layout change: `mounted` flips the pod spec between env
    // var injection and a mounted secret file at `/secrets/<key>`.
    // Mirror of backend `promptedEnvVarsRuntimeChanged` — without
    // this, the badge stays hidden while the cascade bar still
    // fires on save.
    if (prevVal.mounted !== nextVal.mounted) return true;
  }
  for (const [key, nextVal] of nextMap) {
    if (prevMap.has(key)) continue;
    if (nextVal.required) return true;
  }
  return false;
}

type RawEnvVar = {
  key?: string;
  type?: string;
  value?: unknown;
  required?: boolean;
  promptOnInstallation?: boolean;
  sensitive?: boolean;
  mounted?: boolean;
};

function promptedMap(arr: RawEnvVar[]): Map<string, PromptedEnvVarInfo> {
  const m = new Map<string, PromptedEnvVarInfo>();
  for (const v of arr) {
    if (!v?.key || !v.promptOnInstallation) continue;
    m.set(v.key, {
      required: Boolean(v.required),
      type: String(v.type ?? ""),
      mounted: Boolean(v.mounted),
    });
  }
  return m;
}

function nonPromptedSnapshot(arr: RawEnvVar[]): RawEnvVar[] {
  // Sorted by key so a reorder isn't read as a change.
  return arr
    .filter((v) => v && !v.promptOnInstallation && v.key)
    .map((v) => ({
      key: v.key,
      type: v.type,
      value: v.value,
      required: Boolean(v.required),
      sensitive: Boolean(v.sensitive),
    }))
    .sort((a, b) => (a.key ?? "").localeCompare(b.key ?? ""));
}

type AdditionalHeader = {
  fieldName?: string;
  headerName?: string;
  required?: boolean;
  sensitive?: boolean;
  value?: unknown;
  description?: string;
  includeBearerPrefix?: boolean;
  promptOnInstallation?: boolean;
};

/**
 * Reconstruct the form's `additionalHeaders` shape from a catalog's
 * `userConfig`. Mirrors the equivalent transform in
 * `mcp-catalog-form.utils.ts → transformCatalogItemToFormValues`. Used
 * to produce a stable baseline for `additionalHeadersChangeRequiresReinstall`.
 */
function deriveAdditionalHeaders(userConfig: unknown): AdditionalHeader[] {
  if (!userConfig || typeof userConfig !== "object") return [];
  const out: AdditionalHeader[] = [];
  for (const [fieldName, raw] of Object.entries(
    userConfig as Record<string, unknown>,
  )) {
    if (fieldName === "access_token" || fieldName === "raw_access_token") {
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    const cfg = raw as Record<string, unknown>;
    if (typeof cfg.headerName !== "string") continue;
    out.push({
      fieldName,
      headerName: cfg.headerName,
      required: Boolean(cfg.required),
      sensitive: Boolean(cfg.sensitive),
      value: typeof cfg.default === "string" ? cfg.default : undefined,
      description: typeof cfg.description === "string" ? cfg.description : "",
      includeBearerPrefix: cfg.valuePrefix === "Bearer ",
      promptOnInstallation:
        cfg.promptOnInstallation === undefined
          ? true
          : Boolean(cfg.promptOnInstallation),
    });
  }
  return out;
}

/**
 * Mirror of backend `userConfigChangedBreakingly`, scoped to header-
 * mapped userConfig fields (the form's `additionalHeaders` projection).
 * Returns true only when the change invalidates existing installs:
 *
 *   - Added OPTIONAL header  → existing installs stay valid (false)
 *   - Added REQUIRED header  → existing installs are missing it → true
 *   - Removed header         → stored value for removed field → true
 *   - required false → true  → installs that didn't fill it → true
 *   - required true → false  → installs still valid → false
 *   - headerName change      → routing changes → true
 *   - sensitive flag flip    → storage bucket moved → true
 *   - STATIC header `value`  → that's the actual runtime header sent on
 *     the wire (form writes it into `userConfig[field].default` when
 *     promptOnInstallation is false). Change there → installs would
 *     keep sending the old value → true
 *
 * Deliberately ignored:
 *   - `value` on prompted headers (becomes `default` in userConfig) —
 *     just a placeholder shown at install time, doesn't affect what's
 *     actually sent
 *   - `includeBearerPrefix` (becomes `valuePrefix: "Bearer "`) — cosmetic
 *     wire-format detail; doesn't move storage
 *   - `description`, `title` — pure metadata
 *
 * Keep in sync with `backend/src/services/mcp-reinstall.ts` — a
 * mismatch silently disagrees with the cascade bar's behaviour and
 * shows the user a misleading per-field hint badge.
 */
function additionalHeadersChangeRequiresReinstall(
  prev: AdditionalHeader[],
  next: unknown,
): boolean {
  const nextArr = Array.isArray(next) ? (next as AdditionalHeader[]) : [];
  const prevMap = new Map(
    prev.filter((h) => h.fieldName).map((h) => [h.fieldName as string, h]),
  );
  const nextMap = new Map(
    nextArr.filter((h) => h.fieldName).map((h) => [h.fieldName as string, h]),
  );
  for (const [key, p] of prevMap) {
    const n = nextMap.get(key);
    if (!n) return true; // Removed
    if (!p.required && Boolean(n.required)) return true; // Became required
    if ((p.headerName ?? "") !== (n.headerName ?? "")) return true; // Routing
    if (Boolean(p.sensitive) !== Boolean(n.sensitive)) return true; // Storage
    // Static header value rotation. `value` only matters at runtime
    // when the header is fully static (no install prompt) — for prompted
    // headers it's just a placeholder.
    const wasStatic = !p.promptOnInstallation;
    const isStatic = !n.promptOnInstallation;
    if (wasStatic && isStatic && (p.value ?? "") !== (n.value ?? "")) {
      return true;
    }
  }
  for (const [key, n] of nextMap) {
    if (prevMap.has(key)) continue;
    if (n.required) return true; // Added required
  }
  return false;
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

function readHeaderRowAsDraft(
  form: UseFormReturn<McpCatalogFormValues>,
  index: number,
): HeaderDraft {
  const row = form.getValues(`additionalHeaders.${index}`);
  const promptOnInstallation = Boolean(row?.promptOnInstallation);
  return {
    headerName: row?.headerName ?? "",
    scope: promptOnInstallation ? "installation" : "static",
    required: Boolean(row?.required),
    value: row?.value ?? "",
    description: row?.description ?? "",
    includeBearerPrefix: Boolean(row?.includeBearerPrefix),
    sensitive: Boolean(row?.sensitive),
  };
}

function readOtherHeaderNames(
  form: UseFormReturn<McpCatalogFormValues>,
  length: number,
  excludeIndex: number | null,
): string[] {
  const out: string[] = [];
  for (let i = 0; i < length; i++) {
    if (i === excludeIndex) continue;
    const name = form.getValues(`additionalHeaders.${i}.headerName`);
    if (name?.trim()) out.push(name.trim());
  }
  return out;
}

function headerDraftToRow(draft: HeaderDraft) {
  return {
    fieldName: undefined,
    headerName: draft.headerName,
    promptOnInstallation: draft.scope === "installation",
    required: draft.scope === "installation" ? draft.required : false,
    value: draft.scope === "static" ? draft.value : "",
    description: draft.description,
    includeBearerPrefix: draft.includeBearerPrefix,
    // Static fields can't be sensitive (server rejects the combination);
    // force false even if the draft somehow carries it (defense in depth).
    sensitive: draft.scope === "static" ? false : draft.sensitive,
  };
}

function applyHeaderDraftToRow(
  form: UseFormReturn<McpCatalogFormValues>,
  index: number,
  draft: HeaderDraft,
) {
  const set = (name: string, value: unknown) =>
    form.setValue(
      // oxlint-disable-next-line typescript/no-explicit-any -- dynamic field path
      `additionalHeaders.${index}.${name}` as any,
      value,
      { shouldDirty: true },
    );
  set("headerName", draft.headerName);
  set("promptOnInstallation", draft.scope === "installation");
  set("required", draft.scope === "installation" ? draft.required : false);
  set("value", draft.scope === "static" ? draft.value : "");
  set("description", draft.description);
  set("includeBearerPrefix", draft.includeBearerPrefix);
  set("sensitive", draft.scope === "static" ? false : draft.sensitive);
}

function formatRegistryServers(registryServers: string[]): string {
  if (registryServers.length === 0) {
    return "";
  }

  const [firstRegistry, ...remainingRegistries] = registryServers;
  if (remainingRegistries.length === 0) {
    return firstRegistry;
  }

  return `${firstRegistry} +${remainingRegistries.length} more`;
}

function withCreationAccess(
  values: McpCatalogFormValues,
  mode: "create" | "edit",
): McpCatalogFormValues {
  // A copied configuration must not silently copy its old visibility. New
  // sharing is explicit in the Permissions fields and saved atomically.
  return mode === "create"
    ? {
        ...values,
        scope: "personal",
        teams: [],
        initialGrants: values.initialGrants ?? [],
      }
    : values;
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

const EMPTY_DESKTOP_CONFIG: NonNullable<McpCatalogFormValues["desktopConfig"]> =
  { kind: "command", value: "" };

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
