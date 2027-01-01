"use client";

import {
  findMcpRuntimeTier,
  summarizeAgentRuntimeTier,
} from "@archestra/shared";
import { useState } from "react";
import {
  applyHeaderDraftToRow,
  headerDraftToRow,
  readHeaderRowAsDraft,
  readOtherHeaderNames,
} from "@/app/mcp/registry/_parts/header-draft-rows";
import type { McpServerSpec } from "@/app/mcp/registry/_parts/mcp-server-connection-panel";
import { SettingsThatNeedKubernetes } from "@/app/mcp/registry/_parts/settings-that-need-kubernetes";
import type { McpCatalogFormState } from "@/app/mcp/registry/_parts/use-mcp-catalog-form";
import { EnvironmentSelector } from "@/components/environment-selector";
import {
  EnvironmentVariablesFormField,
  ROW_REMOVE_ABOVE_LINK_CLASS,
} from "@/components/environment-variables-form-field";
import { HeaderDialog } from "@/components/header-dialog";
import { Card, EditCard } from "@/components/kit/card";
import { Field } from "@/components/kit/field";
import { RowList, RowListAdd, RowListItem } from "@/components/kit/row-list";
import { Section } from "@/components/kit/section";
import { Select } from "@/components/kit/select";
import { useEnvironments } from "@/lib/environment.query";
import { useOrchestrator } from "@/lib/mcp/use-orchestrator";
import { useMcpRuntimeTiers } from "@/lib/organization.query";
import { RegistryLoginsSection } from "./registry-logins-section";
import { resetFields } from "./server-connection-section";

/**
 * What an editor can set beyond where the server is: the values it gets, the
 * headers it is sent, and where it runs. A part this kind of server has no
 * use for is not drawn.
 */
export function ServerSettingsSections({
  state,
  spec,
  catalogId,
  hasDeploymentYaml,
}: {
  state: McpCatalogFormState;
  spec: McpServerSpec;
  catalogId: string;
  hasDeploymentYaml: boolean;
}) {
  const { isDocker } = useOrchestrator();
  const local = state.currentServerType === "local";
  const sendsHeaders =
    state.currentServerType === "remote" ||
    (local && state.currentTransportType === "streamable-http");
  const ruleProblem = state.hasEnvRuleViolations
    ? `${state.boundEnvironmentName} does not allow ${state.envRuleViolations.join(", ")}.`
    : null;
  return (
    <>
      {local && isDocker && (
        <SettingsThatNeedKubernetes
          form={state.form}
          hasUnsavedEdits={state.isDirty}
          catalogId={catalogId}
          hasDeploymentYaml={hasDeploymentYaml}
        />
      )}
      {local && (
        <Section title="Environment variables" error={ruleProblem}>
          <EnvironmentVariablesFormField
            variant="kit"
            fields={state.fields}
            append={state.append}
            remove={state.remove}
            fieldNamePrefix="localConfig.environment"
            form={state.form}
            validateValue={state.validateConfigValue}
            secretKeysWithStoredValue={state.storedSecretKeys}
            disablePromptOnInstallation={state.isMultitenant}
            disablePromptOnInstallationReason="Everyone shares one deployment, so values are set once."
            envFrom={
              state.canUpdateAdvancedSettings && !isDocker
                ? {
                    fields: state.envFromFields,
                    append: state.appendEnvFrom,
                    remove: state.removeEnvFrom,
                    watch: state.form.watch,
                    setValue: state.form.setValue,
                    register: state.form.register,
                    fieldNamePrefix: "localConfig.envFrom",
                  }
                : undefined
            }
          />
        </Section>
      )}
      {sendsHeaders && (
        <HeadersSection state={state} error={local ? null : ruleProblem} />
      )}
      {local && <RegistryLoginsSection state={state} />}
      {local && state.canUpdateAdvancedSettings && (
        <ResourcesSection state={state} hasDeploymentYaml={hasDeploymentYaml} />
      )}
      {!state.isDesktopMcp && <EnvironmentSection state={state} spec={spec} />}
    </>
  );
}

// ===

function HeadersSection({
  state,
  error,
}: {
  state: McpCatalogFormState;
  error: string | null;
}) {
  const { form, additionalHeaderFields: fields } = state;
  const [dialog, setDialog] = useState<
    { mode: "add" } | { mode: "edit"; index: number } | null
  >(null);
  const editing = dialog?.mode === "edit" ? dialog.index : null;
  return (
    <Section title="Headers" error={error}>
      <RowList
        add={
          <RowListAdd onClick={() => setDialog({ mode: "add" })}>
            Add header
          </RowListAdd>
        }
      >
        {fields.map((field, index) => {
          const header = form.watch(`additionalHeaders.${index}`);
          if (!header) return null;
          const name = header.headerName || "unnamed";
          return (
            <RowListItem
              key={field.id}
              title={<span className="font-mono">{name}</span>}
              description={
                <span className="min-w-0 truncate">
                  {describeHeader(header)}
                </span>
              }
              onOpen={() => setDialog({ mode: "edit", index })}
              onRemove={() => state.removeAdditionalHeader(index)}
              removeLabel={`Remove ${name}`}
              className={ROW_REMOVE_ABOVE_LINK_CLASS}
            />
          );
        })}
      </RowList>
      <HeaderDialog
        open={dialog !== null}
        mode={editing === null ? "add" : "edit"}
        initial={editing === null ? null : readHeaderRowAsDraft(form, editing)}
        existingHeaderNames={readOtherHeaderNames(form, fields.length, editing)}
        validateValue={state.validateConfigValue}
        onClose={() => setDialog(null)}
        onConfirm={(draft) => {
          if (editing === null) {
            state.appendAdditionalHeader(headerDraftToRow(draft));
          } else {
            applyHeaderDraftToRow(form, editing, draft);
          }
          setDialog(null);
        }}
      />
    </Section>
  );
}

/** What is sent in a header: its value, or that each person gives one. */
function describeHeader(header: {
  promptOnInstallation: boolean;
  required: boolean;
  value?: string;
  description?: string;
}) {
  if (!header.promptOnInstallation) {
    return <span className="font-mono">{header.value || "No value"}</span>;
  }
  const asked = header.required
    ? "Asked when connecting"
    : "Asked when connecting (optional)";
  return header.description ? `${asked}: ${header.description}` : asked;
}

function ResourcesSection({
  state,
  hasDeploymentYaml,
}: {
  state: McpCatalogFormState;
  hasDeploymentYaml: boolean;
}) {
  const { data } = useMcpRuntimeTiers();
  const tiers = data?.tiers ?? [];
  const saved = state.form.watch("localConfig.runtimeTier");
  const known = saved ? findMcpRuntimeTier(tiers, saved) : undefined;
  if (hasDeploymentYaml) {
    return (
      <Section
        title="Resources"
        summary="Set in this server's custom deployment YAML"
      />
    );
  }
  return (
    <Section title="Resources">
      <Card>
        <Field label="Runtime tier">
          <Select
            aria-label="Runtime tier"
            disabled={!data}
            placeholder="Loading tiers…"
            value={data ? `tier:${known?.name ?? saved ?? ""}` : null}
            onValueChange={(value) =>
              state.form.setValue(
                "localConfig.runtimeTier",
                value.slice("tier:".length) || undefined,
                { shouldDirty: true },
              )
            }
            options={[
              { value: "tier:", label: "Deployment defaults" },
              ...(data && saved && !known
                ? [{ value: `tier:${saved}`, label: `${saved} (unavailable)` }]
                : []),
              ...tiers.map((tier) => ({
                value: `tier:${tier.name}`,
                label: tier.name,
                description: summarizeAgentRuntimeTier({
                  ...tier,
                  workspaceGiB: null,
                }),
              })),
            ]}
          />
        </Field>
      </Card>
    </Section>
  );
}

/** Not drawn while the organization has only its default environment. */
function EnvironmentSection({
  state,
  spec,
}: {
  state: McpCatalogFormState;
  spec: McpServerSpec;
}) {
  const { form } = state;
  const { data } = useEnvironments();
  const [open, setOpen] = useState(false);
  if (!data?.environments.length && !state.watchedEnvironmentId) return null;
  return (
    <Section
      title="Environment"
      open={open}
      onEdit={() => setOpen(true)}
      summary={
        <>
          <p className="text-foreground">{spec.environment ?? "Default"}</p>
          {spec.sharedEnvironments.length > 0 && (
            <p>Also available in {spec.sharedEnvironments.join(", ")}</p>
          )}
        </>
      }
    >
      <EditCard
        onCancel={() => {
          resetFields(state, ["environmentId", "sharedEnvironmentIds"]);
          setOpen(false);
        }}
      >
        <div className="flex flex-col gap-4">
          <EnvironmentSelector
            resource="mcpRegistry"
            value={form.watch("environmentId") ?? null}
            onChange={(environmentId) => {
              form.setValue("environmentId", environmentId, {
                shouldDirty: true,
              });
              // The server's own environment is never one it is shared with.
              form.setValue(
                "sharedEnvironmentIds",
                (form.getValues("sharedEnvironmentIds") ?? []).filter(
                  (id) => id !== environmentId,
                ),
                { shouldDirty: true },
              );
            }}
          />
          {state.sharesWithEnvironments && (
            <EnvironmentSelector
              mode="multiple"
              resource="mcpRegistry"
              label="Also available in"
              placeholder="Its own environment only"
              value={form.watch("sharedEnvironmentIds") ?? []}
              onChange={(ids) =>
                form.setValue("sharedEnvironmentIds", ids, {
                  shouldDirty: true,
                })
              }
              excludedValues={
                state.watchedEnvironmentId ? [state.watchedEnvironmentId] : []
              }
              hideWhenOnlyDefault
            />
          )}
        </div>
      </EditCard>
    </Section>
  );
}
