"use client";

import { getDefaultMcpImagePullPolicy } from "@archestra/shared";
import get from "lodash-es/get";
import set from "lodash-es/set";
import type { ReactNode } from "react";
import type { FieldPath } from "react-hook-form";
import type { McpCatalogFormValues } from "@/app/mcp/registry/_parts/mcp-catalog-form.types";
import type { CatalogItem } from "@/app/mcp/registry/_parts/mcp-server-card";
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
import { CopyButton } from "@/components/kit/copy-button";
import { Field, Input, Textarea } from "@/components/kit/field";
import { Section } from "@/components/kit/section";
import { Select } from "@/components/kit/select";
import { Truncate } from "@/components/kit/truncate";
import { useOrchestrator } from "@/lib/mcp/use-orchestrator";
import { useConnectionTest } from "./connection-test";
import { ServerAuthFields } from "./server-auth-fields";

/**
 * Where the server is and how it is signed in to, as facts with one Edit.
 * Edit opens the fields; Cancel puts the saved values back.
 */
export function ServerConnectionSection({
  item,
  spec,
  state,
  editable,
  open,
  onOpenChange,
}: {
  item: CatalogItem;
  spec: McpServerSpec;
  state: McpCatalogFormState;
  editable: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const facts = connectionFacts(spec);
  const test = useConnectionTest(item);
  const cancel = () => {
    resetFields(state, CONNECTION_FIELDS);
    onOpenChange(false);
  };
  return (
    <div className="flex flex-col gap-3">
      <Section
        title={spec.serverType === "local" ? "Deployment" : "Connection"}
        open={editable && open}
        onEdit={editable ? () => onOpenChange(true) : undefined}
        summary={
          <>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-6 gap-y-2">
              {facts.map((fact) => (
                <div key={fact.label} className="contents">
                  <dt>{fact.label}</dt>
                  <dd className="flex min-h-6 min-w-0 items-center gap-1 text-foreground">
                    {fact.mono ? (
                      <Truncate className="font-mono">{fact.value}</Truncate>
                    ) : (
                      <span className="min-w-0">{fact.value}</span>
                    )}
                    {fact.copy && (
                      <CopyButton
                        read={fact.copy}
                        label={`Copy ${fact.label.toLowerCase()}`}
                      />
                    )}
                  </dd>
                </div>
              ))}
            </dl>
            {test.button && <div className="pt-3">{test.button}</div>}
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
            {usesAuthentication(state) && <ServerAuthFields state={state} />}
          </div>
        </EditCard>
      </Section>
      {!(editable && open) && test.result}
    </div>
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

type Fact = { label: string; value: ReactNode; mono?: boolean; copy?: string };

function connectionFacts(spec: McpServerSpec): Fact[] {
  const code = (label: string, value: string | undefined): Fact[] =>
    value ? [{ label, value, mono: true, copy: value }] : [];
  const facts: Fact[] = [
    ...code("URL", spec.serverUrl ?? spec.desktopUrl),
    ...code("Image", spec.dockerImage),
    ...code(
      "Command",
      spec.command?.map(quoteArg).join(" ") ?? spec.desktopCommand,
    ),
  ];
  if (facts.length === 0) facts.push({ label: "Runs as", value: spec.hosting });
  if (spec.transport) {
    facts.push({
      label: "Transport",
      value: spec.transportDetail
        ? `${spec.transport} on ${spec.transportDetail}`
        : spec.transport,
    });
  }
  if (spec.deployment) {
    facts.push({ label: "Tenancy", value: spec.deployment.detail });
  }
  if (spec.serverType === "remote" || spec.serverType === "local") {
    facts.push({ label: "Authentication", value: spec.auth });
  }
  return facts;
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
