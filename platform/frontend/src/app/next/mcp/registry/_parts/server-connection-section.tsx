"use client";

import { getDefaultMcpImagePullPolicy } from "@archestra/shared";
import get from "lodash-es/get";
import set from "lodash-es/set";
import { Lock } from "lucide-react";
import type { FieldPath } from "react-hook-form";
import type { McpCatalogFormValues } from "@/app/mcp/registry/_parts/mcp-catalog-form.types";
import {
  type McpServerSpec,
  quoteArg,
} from "@/app/mcp/registry/_parts/mcp-server-connection-panel";
import {
  EMPTY_DESKTOP_CONFIG,
  type McpCatalogFormState,
} from "@/app/mcp/registry/_parts/use-mcp-catalog-form";
import { DesktopMcpTargetField } from "@/components/desktop-mcp-target-field";
import { EditCard } from "@/components/kit/card";
import { Chip } from "@/components/kit/chip";
import { CopyButton } from "@/components/kit/copy-button";
import { Field, Input, Textarea } from "@/components/kit/field";
import { Section } from "@/components/kit/section";
import { Select } from "@/components/kit/select";
import { Tooltip } from "@/components/kit/tooltip";
import { Truncate } from "@/components/kit/truncate";
import { useOrchestrator } from "@/lib/mcp/use-orchestrator";
import { ServerAuthFields } from "./server-auth-fields";

/**
 * Where the server is and how it is signed in to, as facts with one Edit.
 * Edit opens the fields; Cancel puts the saved values back.
 */
export function ServerConnectionSection({
  spec,
  state,
  editable,
  lockedReason,
  open,
  onOpenChange,
}: {
  spec: McpServerSpec;
  state: McpCatalogFormState;
  editable: boolean;
  /** Why this part alone can't be edited, when the rest of the page can. */
  lockedReason?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { codes, settings } = connectionFacts(spec);
  const cancel = () => {
    resetFields(state, CONNECTION_FIELDS);
    onOpenChange(false);
  };
  return (
    <Section
      title={spec.serverType === "local" ? "Deployment" : "Connection"}
      aside={
        lockedReason && (
          <Tooltip content={lockedReason}>
            <Chip icon={<Lock aria-hidden />} tabIndex={0}>
              Read-only
            </Chip>
          </Tooltip>
        )
      }
      open={editable && open}
      onEdit={editable ? () => onOpenChange(true) : undefined}
      summary={
        <>
          {codes.map(({ name, value }) => (
            <div
              key={name}
              className="flex min-h-6 min-w-0 items-center gap-1 text-foreground"
            >
              <Truncate>
                {/* Its tooltip repeats this, where a long hash must break. */}
                <span className="font-mono wrap-anywhere">{value}</span>
              </Truncate>
              <CopyButton read={value} label={`Copy ${name}`} />
            </div>
          ))}
          <div className="flex flex-wrap gap-2 pt-2">
            {settings.map(({ text, detail }) => (
              <Tooltip key={text} content={detail}>
                <Chip tone="muted" tabIndex={detail ? 0 : undefined}>
                  {text}
                </Chip>
              </Tooltip>
            ))}
          </div>
        </>
      }
    >
      <EditCard onCancel={cancel}>
        <div className="flex flex-col gap-4">
          {state.isDesktopMcp && <DesktopFields state={state} />}
          {state.currentServerType === "remote" && (
            <Field
              label="Server URL"
              error={state.form.formState.errors.serverUrl?.message}
            >
              <Input
                className="font-mono"
                placeholder="https://api.example.com/mcp"
                autoComplete="off"
                {...state.form.register("serverUrl")}
              />
            </Field>
          )}
          {state.currentServerType === "local" && (
            <ContainerFields state={state} />
          )}
          {spec.deployment && <LockedTenancy deployment={spec.deployment} />}
          {usesAuthentication(state) && <ServerAuthFields state={state} />}
        </div>
      </EditCard>
    </Section>
  );
}

/** Puts the saved values of some fields back, leaving the other edits. */
export function resetFields(
  state: McpCatalogFormState,
  names: readonly FieldPath<McpCatalogFormValues>[],
) {
  const { form } = state;
  const saved = form.formState.defaultValues;
  const values = structuredClone(form.getValues());
  for (const name of names)
    set(values, name, structuredClone(get(saved, name)));
  // Not setValue per field: fields that unmounted with the editor stay
  // registered, and would count as edits still to save.
  form.reset(values, { keepDefaultValues: true });
}

/** Only a server the gateway signs callers in to has a method to choose. */
export function usesAuthentication(state: McpCatalogFormState) {
  return (
    state.currentServerType === "remote" ||
    (state.currentServerType === "local" && state.isMultitenant)
  );
}

// ===

/** Everything the editor above can change, so Cancel can undo it. */
const CONNECTION_FIELDS = [
  "serverUrl",
  "desktopConfig",
  "localConfig.dockerImage",
  "localConfig.command",
  "localConfig.arguments",
  "localConfig.transportType",
  "localConfig.httpPort",
  "localConfig.httpPath",
  "localConfig.imagePullPolicy",
  "authMethod",
  "managesAuthFields",
  "requiresAuth",
  "includeBearerPrefix",
  "authHeaderName",
  "oauthConfig",
  "enterpriseManagedConfig",
  "awsIamConfig",
  "workloadGrantConfig",
  // Choosing a token header adds one here.
  "additionalHeaders",
] as const satisfies readonly FieldPath<McpCatalogFormValues>[];

/**
 * What the closed card says, without labels: an address, an image and a
 * command are told apart by how they read, and each setting is worded to
 * stand alone.
 */
function connectionFacts(spec: McpServerSpec): {
  codes: { name: string; value: string }[];
  settings: { text: string; detail?: string }[];
} {
  const codes = [
    { name: "URL", value: spec.serverUrl ?? spec.desktopUrl },
    { name: "image", value: spec.dockerImage },
    {
      name: "command",
      value: spec.command?.map(quoteArg).join(" ") ?? spec.desktopCommand,
    },
  ].flatMap(({ name, value }) => (value ? [{ name, value }] : []));
  const settings = [
    { text: codes.length === 0 && spec.hosting },
    {
      text: spec.transportDetail
        ? `${spec.transport} on ${spec.transportDetail}`
        : spec.transport,
    },
    { text: spec.deployment?.label, detail: spec.deployment?.detail },
    { text: spec.signIn },
  ].flatMap(({ text, detail }) => (text ? [{ text, detail }] : []));
  return { codes, settings };
}

/** Chosen on New and fixed after, so it reads as text beside a lock. */
function LockedTenancy({
  deployment,
}: {
  deployment: NonNullable<McpServerSpec["deployment"]>;
}) {
  return (
    <div className="space-y-2 text-sm">
      <dl className="space-y-1">
        <dt className="font-medium">Tenancy</dt>
        <dd className="text-muted-foreground">
          {`${deployment.label}: ${deployment.detail.toLowerCase()}`}
        </dd>
      </dl>
      <p className="flex items-start gap-2 text-xs text-muted-foreground">
        <Lock aria-hidden className="size-3.5 shrink-0" />
        Locked, because installations are deployed this way. To change it, clone
        the server.
      </p>
    </div>
  );
}

function DesktopFields({ state }: { state: McpCatalogFormState }) {
  const { form } = state;
  const config = form.watch("desktopConfig") ?? EMPTY_DESKTOP_CONFIG;
  return (
    <DesktopMcpTargetField
      idPrefix="next-desktop-mcp-target"
      kind={config.kind}
      value={config.value}
      onValueChange={(value) =>
        form.setValue(
          "desktopConfig",
          { ...config, value },
          { shouldDirty: true, shouldValidate: form.formState.isSubmitted },
        )
      }
      error={form.formState.errors.desktopConfig?.value?.message}
      autoComplete="off"
    />
  );
}

function ContainerFields({ state }: { state: McpCatalogFormState }) {
  const { form, mcpServerBaseImage } = state;
  const { isDocker } = useOrchestrator();
  const errors = form.formState.errors.localConfig;
  const image = form.watch("localConfig.dockerImage");
  const transport = form.watch("localConfig.transportType") || "stdio";
  const savedPolicy = form.watch("localConfig.imagePullPolicy");
  const defaultPolicy = getDefaultMcpImagePullPolicy(
    image || mcpServerBaseImage,
  );
  return (
    <>
      <Field
        label="Container image"
        optional
        error={errors?.dockerImage?.message}
      >
        <Input
          className="font-mono"
          placeholder={mcpServerBaseImage}
          autoComplete="off"
          {...form.register("localConfig.dockerImage")}
        />
      </Field>
      <Field
        label="Command"
        optional={!!image}
        error={errors?.command?.message}
      >
        <Input
          className="font-mono"
          placeholder={image ? "The image's own command" : "node"}
          autoComplete="off"
          {...form.register("localConfig.command")}
        />
      </Field>
      <Field
        label="Arguments"
        hint="One per line."
        optional
        error={errors?.arguments?.message}
      >
        <Textarea
          className="font-mono"
          rows={3}
          placeholder={"/path/to/server.js\n--verbose"}
          {...form.register("localConfig.arguments")}
        />
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Transport">
          <Select
            aria-label="Transport"
            value={transport}
            onValueChange={(value) =>
              form.setValue(
                "localConfig.transportType",
                value as "stdio" | "streamable-http",
                { shouldDirty: true },
              )
            }
            options={[
              { value: "streamable-http", label: "Streamable HTTP" },
              { value: "stdio", label: "stdio" },
            ]}
          />
        </Field>
        <Field label="Pull the image">
          <Select
            aria-label="Pull the image"
            value={savedPolicy || defaultPolicy}
            onValueChange={(value) =>
              form.setValue(
                "localConfig.imagePullPolicy",
                value as NonNullable<typeof savedPolicy>,
                { shouldDirty: true },
              )
            }
            options={[
              {
                value: "Always",
                label: "Always",
                description: "A restart picks up a new image",
              },
              {
                value: "IfNotPresent",
                label: "If not present",
                description: isDocker
                  ? "Reuses the host's copy"
                  : "Reuses the node's copy",
              },
              { value: "Never", label: "Never" },
            ]}
          />
        </Field>
      </div>
      {transport === "streamable-http" && (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="HTTP port" optional error={errors?.httpPort?.message}>
            <Input
              type="number"
              className="font-mono"
              placeholder="8080"
              {...form.register("localConfig.httpPort")}
            />
          </Field>
          <Field label="HTTP path" optional error={errors?.httpPath?.message}>
            <Input
              className="font-mono"
              placeholder="/mcp"
              {...form.register("localConfig.httpPath")}
            />
          </Field>
        </div>
      )}
    </>
  );
}
