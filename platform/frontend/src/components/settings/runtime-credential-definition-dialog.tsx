"use client";

import {
  CREDENTIAL_ALLOWED_HOST_PATTERN,
  defaultCredentialGrants,
} from "@archestra/shared";
import { zodResolver } from "@hookform/resolvers/zod";
import { ArrowLeft } from "lucide-react";
import { type ReactNode, useCallback, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { AdvancedLabelsSection } from "@/components/advanced-labels-section";
import { AgentIconPicker } from "@/components/agent-icon-picker";
import type { ProfileLabelsRef } from "@/components/agent-labels";
import type { InitialPermissionGrant } from "@/components/initial-resource-permissions";
import { ResourceAccessSection } from "@/components/resource-access-section";
import { RuntimeCredentialIcon } from "@/components/runtime-credential-icon";
import { StandardFormDialog } from "@/components/standard-dialog";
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
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { usePermissionRecipients } from "@/lib/resource-permissions.query";
import {
  type RuntimeCredentialDefinition,
  useCreateRuntimeCredential,
  useRuntimeCredentials,
  useUpdateRuntimeCredential,
} from "@/lib/runtime-credentials.query";

export function RuntimeCredentialDefinitionDialog({
  definition,
  onClose,
  initialKind,
  initialScope,
  initialValues,
  setupNotice,
  hideProvidedBy = false,
  personal = false,
  onCreated,
  backLabel,
  size = "medium",
}: {
  definition: RuntimeCredentialDefinition | null;
  onClose: () => void;
  initialKind?: "secret" | "github_app" | "github_app_user";
  initialScope?: "personal" | "organization";
  initialValues?: { name: string; description: string; icon: string | null };
  setupNotice?: ReactNode;
  hideProvidedBy?: boolean;
  /**
   * Personal Settings: a new credential takes a personal value and is shared
   * with nobody, so there is no "Provided by" choice and no Permissions
   * section on create.
   */
  personal?: boolean;
  onCreated?: (id: string) => void;
  backLabel?: string;
  size?: "small" | "medium";
}) {
  const create = useCreateRuntimeCredential();
  const {
    data: credentials = [],
    isError: credentialsFailed,
    refetch: refetchCredentials,
  } = useRuntimeCredentials();
  const githubApps = credentials.filter(
    (entry) =>
      entry.kind === "github_app" &&
      entry.allowOrganization &&
      entry.githubUrl === "https://api.github.com" &&
      entry.githubClientId &&
      entry.organizationConfigured,
  );
  const update = useUpdateRuntimeCredential();
  // Editing is a grant on this one credential, not a role action.
  const { data: canUpdate } = useHasPermissions(
    { credential: ["update"] },
    definition?.id ?? "",
  );
  // The Permissions section keeps its edits in its own form. For someone who may
  // edit the credential, the dialog's Save is the only Save and commits both.
  const permissionsSave = useRef<(() => Promise<void>) | null>(null);
  const registerPermissionsSave = useCallback(
    (save: (() => Promise<void>) | null) => {
      permissionsSave.current = save;
    },
    [],
  );
  const [permissionsDirty, setPermissionsDirty] = useState(false);
  // A new credential has no policy yet, so its starting grants travel with it.
  // Until its creator edits them they are the default for its ownership.
  const [chosenGrants, setChosenGrants] = useState<
    InitialPermissionGrant[] | null
  >(null);
  // Only someone who may share a credential with everyone starts there. The
  // server offers Everyone as a recipient exactly to them.
  const recipients = usePermissionRecipients({
    resource: "credential",
    query: "",
    enabled: !definition && !personal,
  });
  const offersEveryone = recipients.data?.some(
    (recipient) => recipient.subject.type === "organization",
  );
  const labelsRef = useRef<ProfileLabelsRef>(null);
  const form = useForm<DefinitionFormValues>({
    resolver: zodResolver(DefinitionFormSchema),
    defaultValues: {
      labels: (definition?.labels ?? []).map(({ key, value }) => ({
        key,
        value,
      })),
      name: definition?.name ?? initialValues?.name ?? "",
      kind: definition?.kind ?? initialKind ?? "secret",
      githubUrl: definition?.githubUrl ?? "https://api.github.com",
      appId: definition?.appId ?? "",
      installationId: definition?.installationId ?? "",
      githubClientId: definition?.githubClientId ?? "",
      githubAppCredentialKey: definition?.githubAppCredentialKey ?? "",
      allowedHosts: (definition?.allowedHosts ?? []).join("\n"),
      description: definition?.description ?? initialValues?.description ?? "",
      icon: definition?.icon ?? initialValues?.icon ?? null,
      scope: definition?.allowOrganization
        ? "organization"
        : personal
          ? "personal"
          : (initialScope ?? "personal"),
    },
  });
  // A Personal Settings one starts with nobody: an empty list, since omitting
  // it would apply the server's default audience.
  const startingGrants =
    chosenGrants ??
    (personal
      ? []
      : defaultCredentialGrants({
          allowOrganization: form.watch("scope") === "organization",
        }).map((grant) => ({
          ...grant,
          name: "Everyone in the organization",
        })));
  const initialGrants =
    offersEveryone === false
      ? startingGrants.filter((grant) => grant.subject.type !== "organization")
      : startingGrants;
  const pending = create.isPending || update.isPending;

  const save = async (values: DefinitionFormValues) => {
    const labels = labelsRef.current?.saveUnsavedLabel() ?? values.labels;
    if (definition) {
      await permissionsSave.current?.();
      update.mutate(
        {
          key: definition.key,
          name: definition.name,
          body: {
            name: values.name.trim(),
            githubUrl: values.kind === "github_app" ? values.githubUrl : null,
            appId: values.kind === "github_app" ? values.appId : null,
            installationId:
              values.kind === "github_app" ? values.installationId : null,
            githubClientId:
              values.kind === "github_app"
                ? values.githubClientId || null
                : null,
            githubAppCredentialKey:
              values.kind === "github_app_user"
                ? values.githubAppCredentialKey
                : null,
            allowedHosts: allowedHostsOf(values),
            description: values.description.trim(),
            icon: values.icon,
            labels,
          },
        },
        { onSuccess: onClose },
      );
      return;
    }

    create.mutate(
      {
        key: slugifyCredentialKey(values.name),
        kind: values.kind,
        githubUrl: values.kind === "github_app" ? values.githubUrl : null,
        appId: values.kind === "github_app" ? values.appId : null,
        installationId:
          values.kind === "github_app" ? values.installationId : null,
        githubClientId:
          values.kind === "github_app" ? values.githubClientId || null : null,
        githubAppCredentialKey:
          values.kind === "github_app_user"
            ? values.githubAppCredentialKey
            : null,
        name: values.name.trim(),
        allowedHosts: allowedHostsOf(values),
        description: values.description.trim(),
        icon: values.icon,
        allowPersonal: values.scope === "personal",
        allowOrganization: values.scope === "organization",
        labels,
        initialGrants: initialGrants.map(({ subject, actions }) => ({
          subject,
          actions,
        })),
      },
      {
        onSuccess: (created) => {
          if (created?.id && onCreated) onCreated(created.id);
          else onClose();
        },
      },
    );
  };

  const fields = (
    <>
      {setupNotice}
      <FormField
        control={form.control}
        name="name"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Name</FormLabel>
            <FormDescription>
              Use a name people will recognize when selecting this credential.
            </FormDescription>
            <div className="flex items-center gap-3">
              <FormField
                control={form.control}
                name="icon"
                render={({ field: iconField }) => (
                  <AgentIconPicker
                    value={iconField.value}
                    onChange={iconField.onChange}
                    showLogos
                    className="size-9 rounded-md"
                  />
                )}
              />
              <FormControl>
                <Input
                  {...field}
                  autoFocus={!definition}
                  placeholder="GitLab access token"
                />
              </FormControl>
            </div>
            <FormMessage />
          </FormItem>
        )}
      />

      <FormField
        control={form.control}
        name="description"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Description</FormLabel>
            <FormDescription>
              Tell people what access the credential needs.
            </FormDescription>
            <FormControl>
              <Textarea
                {...field}
                placeholder="Repository access for delegated coding tasks"
                rows={2}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />

      <FormField
        control={form.control}
        name="kind"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Credential type</FormLabel>
            {field.value === "ssh_key" && (
              <FormDescription>
                For git and ssh. Agents and MCP servers sign in with the key but
                never see it; the variable holds its public key.
              </FormDescription>
            )}
            {field.value === "github_app" && initialKind !== "github_app" && (
              <FormDescription>
                Add the App details, then connect its private key after saving.
              </FormDescription>
            )}
            <Select
              value={field.value}
              onValueChange={(value) => {
                field.onChange(value);
                if (value === "github_app_user")
                  form.setValue("scope", "personal", { shouldDirty: true });
                if (value === "github_app")
                  form.setValue("scope", "organization", {
                    shouldDirty: true,
                  });
              }}
              disabled={Boolean(definition)}
            >
              <FormControl>
                <SelectTrigger className="w-full">
                  <span className="flex items-center gap-2">
                    {field.value && (
                      <RuntimeCredentialIcon
                        icon={
                          field.value === "github_app"
                            ? "logo:github"
                            : field.value === "gitlab_token"
                              ? "logo:gitlab"
                              : null
                        }
                        className="size-4 text-muted-foreground"
                      />
                    )}
                    <SelectValue placeholder="Select credential type" />
                  </span>
                </SelectTrigger>
              </FormControl>
              <SelectContent position="popper">
                <SelectItem
                  value="secret"
                  icon={
                    <RuntimeCredentialIcon icon={null} className="size-4" />
                  }
                >
                  Custom secret
                </SelectItem>
                <SelectItem
                  value="ssh_key"
                  icon={
                    <RuntimeCredentialIcon icon={null} className="size-4" />
                  }
                >
                  SSH key
                </SelectItem>
                {!personal && (
                  <SelectItem
                    value="github_app"
                    icon={
                      <RuntimeCredentialIcon
                        icon="logo:github"
                        className="size-4"
                      />
                    }
                  >
                    GitHub App
                  </SelectItem>
                )}
                <SelectItem
                  value="github_app_user"
                  disabled={githubApps.length === 0}
                  description="Requires a connected organization GitHub App with an OAuth client ID."
                  icon={
                    <RuntimeCredentialIcon
                      icon="logo:github"
                      className="size-4"
                    />
                  }
                >
                  GitHub user credential
                </SelectItem>
                {field.value === "gitlab_token" ? (
                  <SelectItem
                    value="gitlab_token"
                    icon={
                      <RuntimeCredentialIcon
                        icon="logo:gitlab"
                        className="size-4"
                      />
                    }
                  >
                    GitLab token
                  </SelectItem>
                ) : null}
              </SelectContent>
            </Select>
            {!definition &&
              initialKind !== "github_app" &&
              credentialsFailed && (
                <InlineNotice
                  variant="error"
                  action={
                    <Button
                      type="button"
                      variant="link"
                      size="sm"
                      className="h-auto p-0 text-xs"
                      onClick={() => refetchCredentials()}
                    >
                      Retry
                    </Button>
                  }
                >
                  <InlineNoticeText>
                    Couldn&apos;t check GitHub Apps.
                  </InlineNoticeText>
                </InlineNotice>
              )}
            <FormMessage />
          </FormItem>
        )}
      />
      {form.watch("kind") === "github_app" && (
        <div
          className={
            size === "medium" ? "grid gap-4 sm:grid-cols-2" : "space-y-4"
          }
        >
          {(
            ["githubUrl", "appId", "installationId", "githubClientId"] as const
          ).map((name) => (
            <FormField
              key={name}
              control={form.control}
              name={name}
              render={({ field }) => (
                <FormItem>
                  <FormLabel>
                    {name === "githubUrl"
                      ? "GitHub API URL"
                      : name === "appId"
                        ? "App ID"
                        : name === "installationId"
                          ? "Installation ID"
                          : "OAuth client ID (optional)"}
                  </FormLabel>
                  <FormControl>
                    <Input {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
          ))}
        </div>
      )}
      {form.watch("kind") === "github_app_user" && (
        <FormField
          control={form.control}
          name="githubAppCredentialKey"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Organization GitHub App</FormLabel>
              <FormDescription>
                Each user authorizes this App once. Their connection is shared
                across agents and harnesses.
              </FormDescription>
              <Select value={field.value} onValueChange={field.onChange}>
                <FormControl>
                  <SelectTrigger className="w-full">
                    <SelectValue placeholder="Select an App" />
                  </SelectTrigger>
                </FormControl>
                <SelectContent>
                  {githubApps.map((entry) => (
                    <SelectItem key={entry.key} value={entry.key}>
                      {entry.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <FormMessage />
            </FormItem>
          )}
        />
      )}
      {form.watch("kind") !== "ssh_key" && (
        <FormField
          control={form.control}
          name="allowedHosts"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Allowed hosts (optional)</FormLabel>
              <FormDescription>
                Agents and MCP servers see a placeholder. The real value is
                added only to HTTPS requests to these hosts.{" "}
                {form.watch("kind") === "secret"
                  ? "Empty: they get the real value."
                  : "This credential's own service is always included."}
              </FormDescription>
              <FormControl>
                <Textarea
                  {...field}
                  aria-label="Allowed hosts"
                  placeholder={"api.example.com\n*.example.com"}
                  className="min-h-16 font-mono text-sm"
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      )}
      {!definition &&
        !personal &&
        (!hideProvidedBy || form.watch("kind") !== "github_app") && (
          <FormField
            control={form.control}
            name="scope"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Provided by</FormLabel>
                {form.watch("kind") === "github_app" && (
                  <FormDescription>
                    GitHub Apps use an organization-managed installation and
                    private key.
                  </FormDescription>
                )}
                <Select
                  value={field.value}
                  onValueChange={field.onChange}
                  disabled={
                    form.watch("kind") !== "secret" &&
                    form.watch("kind") !== "ssh_key"
                  }
                >
                  <FormControl>
                    <SelectTrigger className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                  </FormControl>
                  <SelectContent position="popper">
                    <SelectItem
                      value="personal"
                      description="Each person connects a private value for runs they start."
                    >
                      Each user
                    </SelectItem>
                    <SelectItem
                      value="organization"
                      description="Admins connect one value used by everyone in the organization."
                    >
                      The organization
                    </SelectItem>
                  </SelectContent>
                </Select>
                <FormMessage />
              </FormItem>
            )}
          />
        )}
    </>
  );

  return (
    <StandardFormDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={
        definition
          ? `Edit ${definition.name}`
          : initialKind === "github_app"
            ? "Add GitHub App credential"
            : "Add credential"
      }
      description={
        definition
          ? undefined
          : initialKind === "github_app"
            ? "Enter the App details, then connect its private key."
            : personal
              ? "Only you can use it. Connect its value after adding it."
              : "Choose the credential type and who provides its value. Use it across the platform."
      }
      size={size}
      onSubmit={(event) => {
        if (definition && !canUpdate) {
          event.preventDefault();
          return;
        }
        void form.handleSubmit(save)(event);
      }}
      isDirty={form.formState.isDirty || permissionsDirty}
      bodyClassName="space-y-4"
      footer={
        definition && !canUpdate ? (
          <Button type="button" variant="outline" onClick={onClose}>
            Close
          </Button>
        ) : (
          <>
            <Button type="button" variant="outline" onClick={onClose}>
              {backLabel && <ArrowLeft className="size-4" />}
              {backLabel ?? "Cancel"}
            </Button>
            <Button type="submit" disabled={pending}>
              {pending ? "Saving…" : definition ? "Save changes" : "Add"}
            </Button>
          </>
        )
      }
    >
      <fieldset disabled={!!definition && !canUpdate} className="space-y-4">
        <Form {...form}>{fields}</Form>
        <AdvancedLabelsSection
          collapsible
          defaultOpen={form.getValues("labels").length > 0}
          ref={labelsRef}
          labels={form.watch("labels")}
          onLabelsChange={(labels) =>
            form.setValue("labels", labels, { shouldDirty: true })
          }
        />
      </fieldset>
      {/* SPDX-SnippetBegin
          SPDX-SnippetCopyrightText: 2026 Archestra Inc.
          SPDX-License-Identifier: LicenseRef-Archestra-Enterprise */}
      {/* Someone who may edit the credential saves its permissions with the
          dialog's Save; someone who may only share it saves them on their own. */}
      {definition ? (
        <ResourceAccessSection
          resource="credential"
          id={definition.id}
          onDirtyChange={setPermissionsDirty}
          registerSave={canUpdate ? registerPermissionsSave : undefined}
        />
      ) : personal ? null : (
        <ResourceAccessSection
          resource="credential"
          grants={initialGrants}
          onGrantsChange={setChosenGrants}
        />
      )}
      {/* SPDX-SnippetEnd */}
    </StandardFormDialog>
  );
}

const DefinitionFormSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, "Name is required")
      .max(128)
      .regex(/[a-z0-9]/i, "Name must include a letter or number"),
    description: z.string().max(1_000),
    icon: z.string().nullable(),
    labels: z.array(z.object({ key: z.string(), value: z.string() })),
    scope: z.enum(["personal", "organization"]),
    // A GitLab token is added from a Git setup; here it is only renamed.
    kind: z.enum([
      "secret",
      "github_app",
      "github_app_user",
      "gitlab_token",
      "ssh_key",
    ]),
    githubUrl: z.string(),
    appId: z.string(),
    installationId: z.string(),
    githubClientId: z.string(),
    githubAppCredentialKey: z.string(),
    allowedHosts: z.string(),
  })
  .superRefine((value, ctx) => {
    const invalid = allowedHostsOf(value).find(
      (host) => !CREDENTIAL_ALLOWED_HOST_PATTERN.test(host),
    );
    if (invalid)
      ctx.addIssue({
        code: "custom",
        path: ["allowedHosts"],
        message: `Enter host names such as api.example.com or *.example.com, without a scheme, port or path: ${invalid}`,
      });
    if (value.kind === "github_app_user" && !value.githubAppCredentialKey)
      ctx.addIssue({
        code: "custom",
        path: ["githubAppCredentialKey"],
        message: "Select an organization GitHub App",
      });
    if (value.kind !== "github_app") return;
    if (value.scope !== "organization")
      ctx.addIssue({
        code: "custom",
        path: ["scope"],
        message: "GitHub Apps are provided by the organization",
      });
    for (const field of ["appId", "installationId"] as const) {
      if (!value[field].trim())
        ctx.addIssue({ code: "custom", path: [field], message: "Required" });
    }
    if (!/^https?:\/\//.test(value.githubUrl))
      ctx.addIssue({
        code: "custom",
        path: ["githubUrl"],
        message: "Enter an HTTP(S) API URL",
      });
  });

type DefinitionFormValues = z.infer<typeof DefinitionFormSchema>;

/** An SSH key has no hosts, whatever was typed before choosing that type. */
function allowedHostsOf(values: DefinitionFormValues): string[] {
  return values.kind === "ssh_key"
    ? []
    : parseAllowedHosts(values.allowedHosts);
}

/** Hosts typed one per line or separated by commas, lowercased. */
function parseAllowedHosts(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[\s,]+/)
        .map((host) => host.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
}

export function slugifyCredentialKey(value: string): string {
  return (
    "credential-" +
    value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
  ).slice(0, 128);
}
