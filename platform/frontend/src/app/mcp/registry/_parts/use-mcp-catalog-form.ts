"use client";

import {
  type archestraApiTypes,
  getRequiredOAuthAppCredentialState,
  isBuiltInCatalogId,
} from "@archestra/shared";
import { zodResolver } from "@hookform/resolvers/zod";
import { useEffect, useMemo, useRef, useState } from "react";
import { type UseFormReturn, useFieldArray, useForm } from "react-hook-form";
import type { ProfileLabel, ProfileLabelsRef } from "@/components/agent-labels";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useIdentityProviders } from "@/lib/auth/identity-provider-read.query";
import { useEnterpriseFeature, useFeature } from "@/lib/config/config.query";
import { useEnvironments } from "@/lib/environment.query";
import { useDefaultEnvironmentSeed } from "@/lib/hooks/use-default-environment-seed";
import { useMcpDeploymentPermission } from "@/lib/mcp/use-mcp-deployment-permission";
import { useDefaultEnvironment } from "@/lib/organization.query";
import {
  type CascadeSnapshot,
  computeCascadeOutcome,
} from "./cascade-decision";
import {
  compileValidationRegex,
  validateFieldAgainstRegex,
} from "./environment-validation-helpers";
import {
  formSchema,
  type McpCatalogFormValues,
} from "./mcp-catalog-form.types";
import {
  emptyOauthFormConfig,
  transformCatalogItemToFormValues,
  transformFormToApiData,
} from "./mcp-catalog-form.utils";

type CatalogItem =
  archestraApiTypes.GetInternalMcpCatalogResponses["200"][number];

export type McpCatalogFormState = ReturnType<typeof useMcpCatalogForm>;

/**
 * Everything the MCP server form knows, without how it looks: the values and
 * their rules, what changed and what that restarts, and the save, which stops
 * to ask first when installed servers would be affected. The form page
 * (`McpCatalogForm`) and the server's own page draw it their own way.
 */
export function useMcpCatalogForm({
  mode,
  initialValues,
  onSubmit,
  formValues,
  onDirtyChange,
  submitRef,
  affectedServerCount = 0,
  detailsOnly = false,
  inheritSecretsFrom,
}: {
  mode: "create" | "edit";
  initialValues?: CatalogItem;
  /** Return `false` when nothing was saved, to keep the edits as unsaved. */
  onSubmit: (
    values: McpCatalogFormValues,
    form: UseFormReturn<McpCatalogFormValues>,
  ) => unknown;
  formValues?: McpCatalogFormValues;
  onDirtyChange?: (isDirty: boolean) => void;
  submitRef?: React.MutableRefObject<(() => Promise<void>) | null>;
  affectedServerCount?: number;
  detailsOnly?: boolean;
  inheritSecretsFrom?: CatalogItem;
}) {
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
      // A server saved without OAuth has no config: start from the same
      // defaults as a new one, the callback URL among them.
      if (!form.getValues("oauthConfig")?.redirect_uris) {
        form.setValue(
          "oauthConfig",
          { ...emptyOauthFormConfig(), ...form.getValues("oauthConfig") },
          { shouldDirty: true },
        );
      }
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

  const {
    fields: additionalHeaderFields,
    append: appendAdditionalHeader,
    remove: removeAdditionalHeader,
  } = useFieldArray({
    control: form.control,
    name: "additionalHeaders",
  });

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
      if ((await onSubmit(submittedValues, form)) === false) return;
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
  /** Goes ahead with the save that `pendingSubmit` is asking about. */
  const confirmPendingSubmit = async () => {
    if (!pendingSubmit) return;
    // Keep `pendingSubmit` set during the await so the question stays up
    // (spinner + disabled buttons) until the mutation completes.
    setIsConfirming(true);
    try {
      await performSubmit(pendingSubmit.values);
    } finally {
      setIsConfirming(false);
      setPendingSubmit(null);
    }
  };

  /** Puts every saved value back. */
  const discard = () => {
    form.reset();
    setLabels(labelsBaseline);
  };

  return {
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
    areLabelsChanged,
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
  };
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

// ===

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

export const EMPTY_DESKTOP_CONFIG: NonNullable<
  McpCatalogFormValues["desktopConfig"]
> = { kind: "command", value: "" };
