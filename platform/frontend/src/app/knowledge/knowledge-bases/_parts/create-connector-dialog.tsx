"use client";

import {
  type archestraApiTypes,
  DEFAULT_PERMISSION_SYNC_INTERVAL_SECONDS,
  DEFAULT_TEXT_SEARCH_LANGUAGE,
  getConnectorNamePlaceholder,
  type TextSearchLanguage,
} from "@archestra/shared";
import { ArrowLeft } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { type Path, useForm } from "react-hook-form";
import { AutoSyncPermissionsToggle } from "@/app/knowledge/_parts/auto-sync-permissions-toggle";
import {
  type ProfileLabel,
  ProfileLabels,
  type ProfileLabelsRef,
} from "@/components/agent-labels";
import { EnvironmentSelector } from "@/components/environment-selector";
import { ExternalDocsLink } from "@/components/external-docs-link";
import {
  type InitialPermissionGrant,
  InitialResourcePermissions,
} from "@/components/initial-resource-permissions";
import { SearchInput } from "@/components/search-input";
import { TabbedDialogShell } from "@/components/tabbed-dialog-shell";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { SecretInput, SecretTextarea } from "@/components/ui/secret-input";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useEnterpriseFeature, useFeature } from "@/lib/config/config.query";
import { useDefaultEnvironmentSeed } from "@/lib/hooks/use-default-environment-seed";
import { useKnowledgeConnectorCatalog } from "@/lib/integration-overrides";
import {
  useCreateConnector,
  useStartGoogleDriveOAuth,
} from "@/lib/knowledge/connector.query";
import {
  AdminApiKeyDescription,
  AutoSyncCredentialRequirement,
  autoSyncRequirementSlot,
  CONNECTOR_OPTIONS,
  ConnectorAdvancedConfigFields,
  ConnectorInlineConfigFields,
  type ConnectorType,
  connectorNeedsEmail,
  connectorSupportsAdminApiKey,
  connectorSupportsAutoSync,
  getConnectorCredentialConfig,
  getConnectorDocsUrl,
  getConnectorTypeLabel,
  getConnectorUrlConfig,
  getDefaultConnectorConfig,
  NotionAutoSyncPermissionsNote,
} from "./connector-dialog-config";
import { ConnectorTypeIcon } from "./connector-icons";
import { hasOnlyGithubRepositorySettingsErrors } from "./github-repository-settings-errors";
import { PerforcePermissionSyncFields } from "./perforce-config-fields";
import { PermissionSyncIntervalPicker } from "./permission-sync-interval-picker";
import { SchedulePicker } from "./schedule-picker";
import { TextSearchLanguagePicker } from "./text-search-language-picker";
import { transformConfigArrayFields } from "./transform-config-array-fields";

type CreateConnectorFormValues = {
  name: string;
  description: string;
  connectorType: ConnectorType;
  config: Record<string, unknown>;
  email: string;
  apiToken: string;
  adminApiKey: string;
  schedule: string;
  permissionSyncIntervalSeconds: number;
  ftsLanguage: TextSearchLanguage;
  environmentId: string | null;
};

export function CreateConnectorDialog({
  knowledgeBaseId,
  open,
  onOpenChange,
  onBack,
}: {
  knowledgeBaseId?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onBack?: () => void;
}) {
  const searchRef = useRef<HTMLInputElement>(null);
  const createConnector = useCreateConnector();
  const startGoogleDriveOAuth = useStartGoogleDriveOAuth();
  const [step, setStep] = useState<"select" | "configure">("select");
  const [selectedType, setSelectedType] = useState<ConnectorType | null>(null);
  const [syncPermissionsFromSource, setSyncPermissionsFromSource] =
    useState(false);
  const [initialGrants, setInitialGrants] = useState<InitialPermissionGrant[]>(
    [],
  );
  const [labels, setLabels] = useState<ProfileLabel[]>([]);
  const labelsRef = useRef<ProfileLabelsRef>(null);
  const [activeSection, setActiveSection] = useState<"general" | "advanced">(
    "general",
  );
  const [search, setSearch] = useState("");

  // M-Files is in beta: deployments that haven't opted in never see the type.
  const mfilesEnabled = useFeature("kbMfilesConnectorEnabled") ?? false;
  // Perforce permission sync needs the K8s orchestrator (in-cluster p4 pod).
  const orchestratorK8sRuntime = useFeature("orchestratorK8sRuntime") ?? false;
  const connectorCatalog = useKnowledgeConnectorCatalog();

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  // Permission sync is the preferred mode: whenever
  // the chosen type supports it, and this user may turn it on, a NEW
  // connector defaults to it (any type in the allowlist, current or future).
  // The user can still switch it off.
  const knowledgeBaseEnterprise = useEnterpriseFeature("knowledgeBase");
  const { data: hasAutoSyncCreate } = useHasPermissions({
    knowledgeSource: ["create"],
  });
  const defaultSyncPermissionsFor = (type: ConnectorType): boolean =>
    Boolean(
      knowledgeBaseEnterprise &&
      hasAutoSyncCreate &&
      connectorSupportsAutoSync(type, orchestratorK8sRuntime),
    );
  // SPDX-SnippetEnd
  // Connector types the organization's admins turned off are never offered —
  // the create API refuses them too.
  const filteredConnectorOptions = CONNECTOR_OPTIONS.filter(
    (option) =>
      (option.type !== "mfiles" || mfilesEnabled) &&
      !connectorCatalog.isHidden(option.type) &&
      getConnectorTypeLabel(option.type)
        .toLowerCase()
        .includes(search.toLowerCase()),
  );

  const form = useForm<CreateConnectorFormValues>({
    defaultValues: {
      name: "",
      description: "",
      connectorType: "jira",
      config: { type: "jira", isCloud: true },
      email: "",
      apiToken: "",
      adminApiKey: "",
      schedule: "0 */6 * * *",
      permissionSyncIntervalSeconds: DEFAULT_PERMISSION_SYNC_INTERVAL_SECONDS,
      ftsLanguage: DEFAULT_TEXT_SEARCH_LANGUAGE,
      environmentId: null,
    },
  });

  const connectorType = form.watch("connectorType");
  // A brand-new connector starts in the org's configured landing environment
  // for knowledge connectors.
  useDefaultEnvironmentSeed({
    resource: "knowledgeSource",
    enabled: open,
    apply: (environmentId) => form.setValue("environmentId", environmentId),
  });

  const handleSelectType = (type: ConnectorType) => {
    setActiveSection("general");
    setSelectedType(type);
    form.setValue("connectorType", type);
    form.setValue("config", getDefaultConnectorConfig(type));
    // Picking a type re-establishes that type's default (which also clears
    // a permission-sync selection a new type can't support).
    setSyncPermissionsFromSource(defaultSyncPermissionsFor(type));
    setStep("configure");
  };

  const handleBack = () => {
    setStep("select");
  };

  const handleBackToChooser = () => {
    form.reset();
    setStep("select");
    setSelectedType(null);
    setLabels([]);
    onBack?.();
  };

  const handleSubmit = async (values: CreateConnectorFormValues) => {
    const finalLabels = labelsRef.current?.saveUnsavedLabel() ?? labels;
    const config = transformConfigArrayFields(values.config);
    // App-auth GitHub connectors carry their credentials in a github_app_configs
    // row referenced by the config, so no inline credentials are sent
    const usesGithubApp =
      values.connectorType === "github" &&
      ["github_app", "credential"].includes(
        (values.config as { authMethod?: string }).authMethod ?? "",
      );
    // Individual Google Drive: the credential comes back from Google after the
    // connector exists, so nothing is sent with the create.
    const awaitsGoogleDriveOAuth =
      values.connectorType === "gdrive" &&
      (values.config as { authMode?: string }).authMode === "oauth";
    const requiresCredentials =
      values.connectorType !== "web_crawler" && !awaitsGoogleDriveOAuth;
    const result = await createConnector.mutateAsync({
      name: values.name,
      description: values.description || null,
      syncPermissionsFromSource,
      initialGrants: initialGrants.map(({ subject, actions }) => ({
        subject,
        actions,
      })),
      connectorType: values.connectorType,
      config: config as archestraApiTypes.CreateConnectorData["body"]["config"],
      environmentId: values.environmentId,
      ...(usesGithubApp || !requiresCredentials
        ? {}
        : {
            credentials: {
              ...(values.email && { email: values.email }),
              apiToken: values.apiToken,
              ...(values.adminApiKey && { adminApiKey: values.adminApiKey }),
            },
          }),
      // Web Crawler basic auth is optional: send it only when a username is set.
      ...(values.connectorType === "web_crawler" &&
        values.email && {
          credentials: { email: values.email, apiToken: values.apiToken },
        }),
      schedule: values.schedule,
      ftsLanguage: values.ftsLanguage,
      ...(syncPermissionsFromSource && {
        permissionSyncIntervalSeconds: values.permissionSyncIntervalSeconds,
      }),
      ...(knowledgeBaseId && { knowledgeBaseIds: [knowledgeBaseId] }),
      labels: finalLabels,
    });
    if (result) {
      form.reset();
      setStep("select");
      setSelectedType(null);
      setSyncPermissionsFromSource(false);
      setInitialGrants([]);
      setLabels([]);
      onOpenChange(false);

      // Hand straight over to Google rather than leaving behind a connector
      // that cannot sync until someone finds the Connect button on its page.
      // Google returns to the connector itself, where the first sync is
      // already running and the connected account is on screen.
      if (awaitsGoogleDriveOAuth) {
        startGoogleDriveOAuth.mutate({
          connectorId: result.id,
          returnTo: `${window.location.origin}/knowledge/connectors/${result.id}`,
        });
      }
    }
  };

  const handleClose = (isOpen: boolean) => {
    if (!isOpen) {
      form.reset();
      setStep("select");
      setSelectedType(null);
      setLabels([]);
      setSyncPermissionsFromSource(false);
      setInitialGrants([]);
    }
    onOpenChange(isOpen);
  };

  const isCloud = form.watch("config.isCloud") as boolean | undefined;
  const authMethod = form.watch("config.authMethod") as string | undefined;
  const authMode = form.watch("config.authMode") as string | undefined;
  // App-auth GitHub connectors inherit their host from the App config, so the
  // connector's own URL field is hidden to avoid a misleading second host
  const usesGithubApp =
    connectorType === "github" &&
    authMethod !== "pat" &&
    authMethod !== undefined;
  const urlConfig = usesGithubApp ? null : getConnectorUrlConfig(connectorType);
  const needsEmail = connectorNeedsEmail(connectorType);
  const emailRequired = needsEmail && isCloud !== false;
  const connectorDocsUrl = selectedType
    ? getConnectorDocsUrl(selectedType)
    : null;
  // Only permission sync mirrors the source's access control, so the
  // upstream-permission requirement is noise otherwise.
  const autoSyncRequirement = syncPermissionsFromSource ? (
    <AutoSyncCredentialRequirement type={connectorType} />
  ) : undefined;
  // Sources whose credential is minted inside the customer's own workspace
  // link to that workspace, taken from the URL field above.
  const connectorInstanceUrl = form.watch(
    connectorType === "zendesk" ? "config.zendeskUrl" : "config.outlineUrl",
  ) as string | undefined;
  const requirementSlot = autoSyncRequirementSlot({
    type: connectorType,
    authMethod,
    authMode,
  });
  const credentialRequirement =
    requirementSlot === "credential" ? autoSyncRequirement : undefined;
  const connectorFieldsRequirement =
    requirementSlot === "connector-fields" ? autoSyncRequirement : undefined;
  const permissionSyncRequirement =
    requirementSlot === "permission-sync-fields"
      ? autoSyncRequirement
      : undefined;
  const {
    apiTokenHelpText,
    apiTokenLabel,
    apiTokenMultiline,
    apiTokenPlaceholder,
    apiTokenRequiredMessage,
  } = getConnectorCredentialConfig({
    type: connectorType,
    emailRequired,
    mode: "create",
    authMethod,
    authMode,
    autoSyncRequirementShown: Boolean(credentialRequirement),
    instanceUrl: connectorInstanceUrl,
  });

  useLayoutEffect(() => {
    if (open && step === "select") {
      // Wait for dialog animations to complete
      requestAnimationFrame(() => {
        searchRef.current?.focus();
      });
    }
  }, [open, step]);

  if (step === "select")
    return (
      <Dialog open={open} onOpenChange={handleClose}>
        <DialogContent className="max-w-2xl max-h-[85vh] flex flex-col overflow-hidden">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              {onBack && (
                <Button
                  variant="ghost"
                  size="icon-xs"
                  onClick={handleBackToChooser}
                  aria-label="Go back"
                >
                  <ArrowLeft className="h-4 w-4" />
                </Button>
              )}
              <span>Add Connector</span>
            </DialogTitle>
            <DialogDescription>
              Select a Connector type to get started.
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="pt-4">
            <SearchInput
              ref={searchRef}
              value={search}
              onSearchChange={setSearch}
              syncQueryParams={false}
              debounceMs={300}
              inputClassName="w-full bg-background/50 backdrop-blur-sm border-border/50 focus:border-primary/50 transition-colors pl-9"
            />
            <div className="grid grid-cols-2 gap-3 pt-4">
              {filteredConnectorOptions.length ? (
                filteredConnectorOptions.map((option) => (
                  <UnstyledButton
                    key={option.type}
                    type="button"
                    onClick={() => handleSelectType(option.type)}
                    className="flex cursor-pointer flex-col items-center gap-3 rounded-lg border p-5 text-center transition-colors hover:bg-muted/50"
                  >
                    <div className="flex h-12 w-12 items-center justify-center rounded-lg bg-muted">
                      <ConnectorTypeIcon
                        type={option.type}
                        className="h-7 w-7"
                      />
                    </div>
                    <div>
                      <div className="font-medium">
                        {getConnectorTypeLabel(option.type)}
                      </div>
                      <div className="mt-1 text-xs text-muted-foreground">
                        {option.description}
                      </div>
                    </div>
                  </UnstyledButton>
                ))
              ) : (
                <div className="col-span-2 flex flex-col items-center gap-2 rounded-lg border border-muted/50 p-5 text-center text-sm text-muted-foreground">
                  No connectors match your filters. Try adjusting your search.
                </div>
              )}
            </div>
          </DialogBody>
        </DialogContent>
      </Dialog>
    );

  return (
    <TabbedDialogShell
      open={open}
      onOpenChange={handleClose}
      title={`Configure ${getConnectorTypeLabel(connectorType)} Connector`}
      description="Enter the connection details for your connector."
      sidebarLabel={getConnectorTypeLabel(connectorType)}
      sidebarDescription="Knowledge Connector"
      sidebarIcon={
        <ConnectorTypeIcon type={connectorType} className="h-4 w-4" />
      }
      activeSection={activeSection}
      navItems={[
        { id: "general", label: "General" },
        { id: "advanced", label: "Advanced" },
      ]}
      onActiveSectionChange={setActiveSection}
      onSubmit={form.handleSubmit(handleSubmit, (errors) =>
        setActiveSection(
          connectorType === "github" &&
            hasOnlyGithubRepositorySettingsErrors(errors)
            ? "advanced"
            : "general",
        ),
      )}
      wrapForm={(children) => <Form {...form}>{children}</Form>}
      headerExtra={
        <ExternalDocsLink
          href={connectorDocsUrl}
          className="shrink-0 text-sm text-muted-foreground"
        >
          Learn more
        </ExternalDocsLink>
      }
      footer={
        <>
          <Button type="button" variant="outline" onClick={handleBack}>
            Back
          </Button>
          <Button type="submit" disabled={createConnector.isPending}>
            {createConnector.isPending ? "Creating..." : "Create Connector"}
          </Button>
        </>
      }
    >
      <div hidden={activeSection !== "general"} className="space-y-4">
        <FormField
          control={form.control}
          name="name"
          rules={{ required: "Name is required" }}
          render={({ field }) => (
            <FormItem>
              <FormLabel>Name</FormLabel>
              <FormControl>
                <Input
                  placeholder={
                    selectedType
                      ? getConnectorNamePlaceholder(selectedType)
                      : ""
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
          name="description"
          render={({ field }) => (
            <FormItem>
              <FormLabel>
                Description{" "}
                <span className="text-muted-foreground font-normal">
                  (optional)
                </span>
              </FormLabel>
              <FormControl>
                <Input
                  placeholder="A short description of this connector"
                  {...field}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />

        <FormField
          control={form.control}
          name="environmentId"
          render={({ field }) => (
            <EnvironmentSelector
              value={field.value ?? null}
              onChange={field.onChange}
              resource="knowledgeSource"
              helpText="The environment this connector belongs to, controlling which gateways and agents can use its knowledge."
            />
          )}
        />

        <AutoSyncPermissionsToggle
          enabled={syncPermissionsFromSource}
          onEnabledChange={(enabled) => setSyncPermissionsFromSource(enabled)}
          supported={connectorSupportsAutoSync(
            connectorType,
            orchestratorK8sRuntime,
          )}
          permissionAction="create"
        />

        {syncPermissionsFromSource && connectorType === "notion" && (
          <NotionAutoSyncPermissionsNote />
        )}

        {syncPermissionsFromSource &&
          connectorSupportsAdminApiKey(connectorType) && (
            <FormField
              control={form.control}
              name="adminApiKey"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Organization admin API key (optional)</FormLabel>
                  <FormDescription>
                    <AdminApiKeyDescription type={connectorType} />
                  </FormDescription>
                  <FormControl>
                    <SecretInput
                      placeholder="Atlassian organization admin API key"
                      {...field}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
          )}

        {syncPermissionsFromSource && connectorType === "perforce" && (
          <PerforcePermissionSyncFields
            form={form}
            mode="create"
            adminCredentialDescription={permissionSyncRequirement}
          />
        )}

        <div className="border-t" />

        {urlConfig && (
          <FormField
            control={form.control}
            name={urlConfig.fieldName as Path<CreateConnectorFormValues>}
            rules={{ required: `${urlConfig.label} is required` }}
            render={({ field }) => (
              <FormItem>
                <FormLabel>{urlConfig.label}</FormLabel>
                <FormDescription>{urlConfig.description}</FormDescription>
                <FormControl>
                  <Input
                    placeholder={urlConfig.placeholder}
                    {...field}
                    value={(field.value as string) ?? ""}
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        )}

        <ConnectorInlineConfigFields
          connectorType={connectorType}
          form={form}
          mode="create"
          emailRequired={emailRequired}
          autoSyncRequirement={connectorFieldsRequirement}
        />

        {Boolean(apiTokenLabel) && (
          <FormField
            control={form.control}
            name="apiToken"
            rules={{ required: apiTokenRequiredMessage }}
            render={({ field }) => (
              <FormItem>
                <FormLabel>{apiTokenLabel}</FormLabel>
                {(apiTokenHelpText || credentialRequirement) && (
                  <FormDescription>
                    {apiTokenHelpText ? <span>{apiTokenHelpText}</span> : null}{" "}
                    {credentialRequirement}
                  </FormDescription>
                )}
                <FormControl>
                  {apiTokenMultiline ? (
                    <SecretTextarea
                      placeholder={apiTokenPlaceholder}
                      rows={5}
                      {...field}
                    />
                  ) : (
                    <SecretInput placeholder={apiTokenPlaceholder} {...field} />
                  )}
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        )}
        <InitialResourcePermissions
          resource="knowledgeConnector"
          grants={initialGrants}
          onChange={setInitialGrants}
        />
      </div>
      <div hidden={activeSection !== "advanced"} className="space-y-4">
        <SchedulePicker
          form={form}
          name="schedule"
          connectorTypeLabel={getConnectorTypeLabel(connectorType)}
        />
        {syncPermissionsFromSource && (
          <PermissionSyncIntervalPicker
            form={form}
            name="permissionSyncIntervalSeconds"
            connectorTypeLabel={getConnectorTypeLabel(connectorType)}
          />
        )}
        <TextSearchLanguagePicker form={form} name="ftsLanguage" />
        <ConnectorAdvancedConfigFields
          connectorType={connectorType}
          form={form}
          mode="create"
        />
        <ProfileLabels
          ref={labelsRef}
          labels={labels}
          onLabelsChange={setLabels}
        />
      </div>
    </TabbedDialogShell>
  );
}
