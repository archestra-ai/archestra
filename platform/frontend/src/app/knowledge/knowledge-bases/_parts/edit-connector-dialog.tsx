"use client";

import {
  type archestraApiTypes,
  getConnectorNamePlaceholder,
  type TextSearchLanguage,
} from "@archestra/shared";
import { AlertTriangle } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { type Path, useForm } from "react-hook-form";
import { AutoSyncPermissionsToggle } from "@/app/knowledge/_parts/auto-sync-permissions-toggle";
import {
  type ProfileLabel,
  ProfileLabels,
  type ProfileLabelsRef,
} from "@/components/agent-labels";
import { EnvironmentSelector } from "@/components/environment-selector";
import { ExternalDocsLink } from "@/components/external-docs-link";
import { ResourceAccessSection } from "@/components/resource-access-section";
import { TabbedDialogShell } from "@/components/tabbed-dialog-shell";
import { Button } from "@/components/ui/button";
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import {
  InlineNotice,
  InlineNoticeBody,
  InlineNoticeText,
} from "@/components/ui/inline-notice";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SecretInput, SecretTextarea } from "@/components/ui/secret-input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useFeature } from "@/lib/config/config.query";
import { useUpdateConnector } from "@/lib/knowledge/connector.query";
import {
  AdminApiKeyDescription,
  AutoSyncCredentialRequirement,
  autoSyncRequirementSlot,
  ConnectorAdvancedConfigFields,
  ConnectorInlineConfigFields,
  connectorNeedsEmail,
  connectorSupportsAdminApiKey,
  connectorSupportsAutoSync,
  getConnectorCredentialConfig,
  getConnectorDocsUrl,
  getConnectorTypeLabel,
  getConnectorUrlConfig,
  NotionAutoSyncPermissionsNote,
} from "./connector-dialog-config";
import { ConnectorTypeIcon } from "./connector-icons";
import { hasOnlyGithubRepositorySettingsErrors } from "./github-repository-settings-errors";
import { PerforcePermissionSyncFields } from "./perforce-config-fields";
import { PermissionSyncIntervalPicker } from "./permission-sync-interval-picker";
import { SchedulePicker } from "./schedule-picker";
import { TextSearchLanguagePicker } from "./text-search-language-picker";
import { transformConfigArrayFields } from "./transform-config-array-fields";

type ConnectorItem = Pick<
  archestraApiTypes.GetConnectorsResponses["200"]["data"][number],
  | "id"
  | "name"
  | "description"
  | "visibility"
  | "teamIds"
  | "syncPermissionsFromSource"
  | "connectorType"
  | "config"
  | "schedule"
  | "ftsLanguage"
  | "permissionSyncIntervalSeconds"
  | "enabled"
  | "environmentId"
> & {
  labels?: archestraApiTypes.GetConnectorsResponses["200"]["data"][number]["labels"];
  /** Set when the connector has stored credentials. */
  secretId?: string | null;
};

type EditConnectorFormValues = {
  name: string;
  description: string;
  enabled: boolean;
  config: Record<string, unknown>;
  email: string;
  apiToken: string;
  adminApiKey: string;
  schedule: string;
  ftsLanguage: TextSearchLanguage;
  permissionSyncIntervalSeconds: number;
  environmentId: string | null;
};

function editableConnectorConfig(connector: ConnectorItem) {
  if (connector.connectorType === "salesforce") {
    return {
      ...connector.config,
      authMethod:
        (connector.config as Record<string, unknown>).authMethod ??
        "soap_legacy",
    };
  }
  if (
    connector.connectorType === "mfiles" &&
    typeof (connector.config as Record<string, unknown>).authMethod !== "string"
  ) {
    // Connectors created before OAuth support used password-derived MFWS
    // tokens. Preserve that meaning when opening/saving the upgraded form.
    return { ...connector.config, authMethod: "mfiles_password_token" };
  }
  return connector.config;
}

export function EditConnectorDialog({
  connector,
  open,
  onOpenChange,
}: {
  connector: ConnectorItem;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const updateConnector = useUpdateConnector();
  // Perforce permission sync needs the K8s orchestrator (in-cluster p4 pod).
  const orchestratorK8sRuntime = useFeature("orchestratorK8sRuntime") ?? false;
  const [autoSyncPermissions, setAutoSyncPermissions] = useState(
    connector.syncPermissionsFromSource,
  );
  const [labels, setLabels] = useState<ProfileLabel[]>(connector.labels ?? []);
  const labelsRef = useRef<ProfileLabelsRef>(null);
  const [activeSection, setActiveSection] = useState<"general" | "advanced">(
    "general",
  );
  // The permissions block keeps its edits in its own form. This dialog's
  // Save Changes is the only Save on screen, so it commits them too.
  const permissionsSave = useRef<(() => Promise<void>) | null>(null);
  const registerPermissionsSave = useCallback(
    (save: (() => Promise<void>) | null) => {
      permissionsSave.current = save;
    },
    [],
  );
  const [permissionsDirty, setPermissionsDirty] = useState(false);
  // Web Crawler basic auth is optional, so it can be removed outright.
  const [removeBasicAuth, setRemoveBasicAuth] = useState(false);

  const form = useForm<EditConnectorFormValues>({
    defaultValues: {
      name: connector.name,
      description: connector.description ?? "",
      enabled: connector.enabled,
      config: editableConnectorConfig(connector),
      email: "",
      apiToken: "",
      adminApiKey: "",
      schedule: connector.schedule,
      ftsLanguage: connector.ftsLanguage,
      permissionSyncIntervalSeconds: connector.permissionSyncIntervalSeconds,
      environmentId: connector.environmentId ?? null,
    },
  });

  useEffect(() => {
    if (open) {
      setActiveSection("general");
      setRemoveBasicAuth(false);
      setAutoSyncPermissions(connector.syncPermissionsFromSource);
      setLabels(connector.labels ?? []);
      form.reset({
        name: connector.name,
        description: connector.description ?? "",
        enabled: connector.enabled,
        config: editableConnectorConfig(connector),
        email: "",
        apiToken: "",
        adminApiKey: "",
        schedule: connector.schedule,
        ftsLanguage: connector.ftsLanguage,
        permissionSyncIntervalSeconds: connector.permissionSyncIntervalSeconds,
        environmentId: connector.environmentId ?? null,
      });
    }
  }, [open, connector, form]);

  const connectorType = connector.connectorType;
  // Uploads-backed connectors have no credentials, schedule or config to edit,
  // and the connectors list excludes them, so nothing can open this dialog for
  // one. Bailing keeps that guarantee enforced rather than assumed — every
  // config lookup below is keyed by a type this one has no entry for.
  if (connectorType === "file_upload") {
    return null;
  }

  const canRemoveBasicAuth =
    connectorType === "web_crawler" && Boolean(connector.secretId);
  const salesforceLegacyAvailable =
    connectorType === "salesforce" &&
    (connector.config as Record<string, unknown>).authMethod !==
      "oauth_client_credentials";
  const typeLabel = getConnectorTypeLabel(connectorType);
  const connectorDocsUrl = getConnectorDocsUrl(connectorType);

  const needsEmail = connectorNeedsEmail(connectorType);
  const isCloud = form.watch("config.isCloud") as boolean | undefined;
  const authMethod = form.watch("config.authMethod") as string | undefined;
  const salesforceMigrationRequired =
    salesforceLegacyAvailable && authMethod === "oauth_client_credentials";
  const authMode = form.watch("config.authMode") as string | undefined;
  // App-auth GitHub connectors inherit their host from the App config, so the
  // connector's own URL field is hidden to avoid a misleading second host
  const usesGithubApp =
    connectorType === "github" &&
    authMethod !== "pat" &&
    authMethod !== undefined;
  const urlConfig = usesGithubApp
    ? null
    : getConnectorUrlConfig(connectorType, authMethod);
  const emailRequired = needsEmail && isCloud !== false;
  // Only a permission-syncing connector reads the source's access control, so
  // the upstream-permission requirement is noise with the capability off.
  const autoSyncRequirement = autoSyncPermissions ? (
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
  } = getConnectorCredentialConfig({
    type: connectorType,
    emailRequired,
    mode: "edit",
    authMethod,
    authMode,
    autoSyncRequirementShown: Boolean(credentialRequirement),
    instanceUrl: connectorInstanceUrl,
  });

  // The update body still switches permission sync through `visibility`
  // (`auto-sync-permissions` turns it on). Its other values are the retired
  // sharing modes, so turning sync off falls back to the plainest of them.
  const nextVisibility = autoSyncPermissions
    ? ("auto-sync-permissions" as const)
    : connector.visibility === "auto-sync-permissions"
      ? ("org-wide" as const)
      : connector.visibility;

  const handleSubmit = async (values: EditConnectorFormValues) => {
    if (salesforceMigrationRequired && !values.apiToken?.trim()) {
      form.setError("apiToken", {
        message: "Enter a new OAuth consumer secret to migrate this connector",
      });
      return;
    }
    const finalLabels = labelsRef.current?.saveUnsavedLabel() ?? labels;
    // Any single credential field can be updated alone — the backend merges
    // the submitted fields over the stored secret, so pasting only the admin
    // API key (or correcting only the email) must not be dropped just because
    // the token field is left empty to keep the existing token.
    const hasCredentials =
      Boolean(values.email) ||
      Boolean(values.apiToken) ||
      Boolean(values.adminApiKey);
    await permissionsSave.current?.();
    const result = await updateConnector.mutateAsync({
      id: connector.id,
      body: {
        name: values.name,
        description: values.description || null,
        visibility: nextVisibility,
        // Nothing reads the legacy sharing columns any more, so leave whatever
        // the row already carries alone rather than rewriting it on every save.
        teamIds: nextVisibility === "team-scoped" ? connector.teamIds : [],
        enabled: values.enabled,
        config: transformConfigArrayFields(
          values.config,
        ) as archestraApiTypes.CreateConnectorData["body"]["config"],
        environmentId: values.environmentId,
        schedule: values.schedule,
        ftsLanguage: values.ftsLanguage,
        ...(autoSyncPermissions && {
          permissionSyncIntervalSeconds: values.permissionSyncIntervalSeconds,
        }),
        ...(hasCredentials && {
          credentials: {
            ...(values.email && { email: values.email }),
            ...(values.apiToken && { apiToken: values.apiToken }),
            ...(values.adminApiKey && { adminApiKey: values.adminApiKey }),
          },
        }),
        ...(canRemoveBasicAuth && removeBasicAuth && { credentials: null }),
        labels: finalLabels,
      },
    });
    if (result) {
      onOpenChange(false);
    }
  };

  return (
    <TabbedDialogShell
      open={open}
      onOpenChange={onOpenChange}
      title={`Edit ${typeLabel} Connector`}
      description="Update the settings for this connector."
      sidebarLabel={typeLabel}
      sidebarDescription="Knowledge Connector"
      sidebarIcon={
        <ConnectorTypeIcon type={connectorType} className="h-4 w-4" />
      }
      activeSection={activeSection}
      navItems={[
        { id: "general", label: "General" },
        { id: "advanced", label: "Advanced" },
      ]}
      isDirty={permissionsDirty}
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
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button type="submit" disabled={updateConnector.isPending}>
            {updateConnector.isPending ? "Saving..." : "Save Changes"}
          </Button>
        </>
      }
    >
      <div hidden={activeSection !== "general"} className="space-y-4">
        <FormField
          control={form.control}
          name="enabled"
          render={({ field }) => (
            <FormItem className="flex items-center justify-between rounded-lg border p-3">
              <div>
                <FormLabel className="text-sm font-medium">Enabled</FormLabel>
                <FormDescription className="text-xs">
                  When disabled, scheduled syncs will not run.
                </FormDescription>
              </div>
              <FormControl>
                <Switch
                  checked={field.value}
                  onCheckedChange={field.onChange}
                />
              </FormControl>
            </FormItem>
          )}
        />

        <FormField
          control={form.control}
          name="name"
          rules={{ required: "Name is required" }}
          render={({ field }) => (
            <FormItem>
              <FormLabel>Name</FormLabel>
              <FormControl>
                <Input
                  placeholder={getConnectorNamePlaceholder(connectorType)}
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
          enabled={autoSyncPermissions}
          onEnabledChange={setAutoSyncPermissions}
          supported={connectorSupportsAutoSync(
            connectorType,
            orchestratorK8sRuntime,
          )}
          permissionAction="update"
        />

        {autoSyncPermissions && connectorType === "notion" && (
          <NotionAutoSyncPermissionsNote />
        )}

        {autoSyncPermissions && connectorSupportsAdminApiKey(connectorType) && (
          <FormField
            control={form.control}
            name="adminApiKey"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Organization admin API key (optional)</FormLabel>
                <FormDescription>
                  <AdminApiKeyDescription type={connectorType} /> Leave empty to
                  keep the existing key.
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

        {autoSyncPermissions && connectorType === "perforce" && (
          <PerforcePermissionSyncFields
            form={form}
            mode="edit"
            adminCredentialDescription={permissionSyncRequirement}
          />
        )}

        <div className="border-t" />

        {salesforceLegacyAvailable && (
          <>
            <InlineNotice>
              <AlertTriangle />
              <InlineNoticeBody>
                <span className="font-medium">Migrate before Summer ’27</span>
                <InlineNoticeText>
                  Existing username/password connectors can continue while
                  Salesforce allows SOAP login. Salesforce retires it in Summer
                  ’27. New connectors require OAuth.
                </InlineNoticeText>
              </InlineNoticeBody>
            </InlineNotice>
            <FormField
              control={form.control}
              name="config.authMethod"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Authentication</FormLabel>
                  <Select
                    value={field.value as string}
                    onValueChange={(value) => {
                      form.setValue("apiToken", "");
                      form.setValue("email", "");
                      form.clearErrors([
                        "apiToken",
                        "email",
                        "config.clientId",
                      ]);
                      if (value === "soap_legacy") {
                        form.setValue("config.clientId", undefined);
                        if (!form.getValues("config.loginUrl"))
                          form.setValue(
                            "config.loginUrl",
                            (connector.config as Record<string, unknown>)
                              .loginUrl ?? "https://login.salesforce.com",
                          );
                      } else if (
                        [
                          "https://login.salesforce.com",
                          "https://test.salesforce.com",
                        ].includes(form.getValues("config.loginUrl") as string)
                      ) {
                        form.setValue("config.loginUrl", "");
                      }
                      field.onChange(value);
                    }}
                  >
                    <FormControl>
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                    </FormControl>
                    <SelectContent>
                      <SelectItem value="soap_legacy">
                        Username/password (legacy)
                      </SelectItem>
                      <SelectItem value="oauth_client_credentials">
                        OAuth client credentials (recommended)
                      </SelectItem>
                    </SelectContent>
                  </Select>
                  <FormDescription>
                    Switch to OAuth when your External Client App is ready.
                    Saving the migration requires new app credentials and cannot
                    be reversed.
                  </FormDescription>
                </FormItem>
              )}
            />
          </>
        )}

        {urlConfig && (
          <FormField
            control={form.control}
            name={urlConfig.fieldName as Path<EditConnectorFormValues>}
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
          mode="edit"
          emailRequired={emailRequired}
          autoSyncRequirement={connectorFieldsRequirement}
        />

        {Boolean(apiTokenLabel) && (
          <FormField
            control={form.control}
            name="apiToken"
            rules={{
              required: salesforceMigrationRequired
                ? "Enter a new OAuth consumer secret to migrate this connector"
                : false,
            }}
            render={({ field }) => (
              <FormItem>
                <FormLabel>{apiTokenLabel}</FormLabel>
                <FormDescription>
                  <span>
                    {salesforceMigrationRequired
                      ? "OAuth migration required. Enter the app’s My Domain URL, consumer key, and a new consumer secret. The stored password cannot be reused."
                      : "Leave empty to keep existing credentials unchanged."}
                  </span>{" "}
                  {apiTokenHelpText ? <span>{apiTokenHelpText}</span> : null}{" "}
                  {credentialRequirement}
                </FormDescription>
                <FormControl>
                  {apiTokenMultiline ? (
                    <SecretTextarea
                      placeholder={apiTokenPlaceholder}
                      rows={5}
                      {...field}
                    />
                  ) : (
                    <SecretInput
                      placeholder={
                        salesforceMigrationRequired
                          ? "Enter a new Salesforce OAuth consumer secret"
                          : apiTokenPlaceholder
                      }
                      {...field}
                    />
                  )}
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        )}
        {canRemoveBasicAuth && (
          <div className="flex items-center justify-between rounded-lg border p-3">
            <div className="space-y-0.5">
              <Label htmlFor="remove-basic-auth">
                Remove basic authentication
              </Label>
              <p className="text-sm text-muted-foreground">
                Delete the stored username and password. The crawler then
                fetches pages without credentials.
              </p>
            </div>
            <Switch
              id="remove-basic-auth"
              checked={removeBasicAuth}
              onCheckedChange={setRemoveBasicAuth}
            />
          </div>
        )}
        <ResourceAccessSection
          resource="knowledgeConnector"
          id={connector.id}
          labels={connector.labels}
          registerSave={registerPermissionsSave}
          onDirtyChange={setPermissionsDirty}
        />
      </div>
      <div hidden={activeSection !== "advanced"} className="space-y-4">
        <SchedulePicker
          form={form}
          name="schedule"
          connectorTypeLabel={typeLabel}
        />
        {autoSyncPermissions && (
          <PermissionSyncIntervalPicker
            form={form}
            name="permissionSyncIntervalSeconds"
            connectorTypeLabel={typeLabel}
          />
        )}
        <TextSearchLanguagePicker form={form} name="ftsLanguage" />
        <ConnectorAdvancedConfigFields
          connectorType={connectorType}
          form={form}
          mode="edit"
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
