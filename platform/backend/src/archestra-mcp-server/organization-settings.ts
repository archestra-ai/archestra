import {
  TOOL_GET_ORGANIZATION_SETTINGS_SHORT_NAME,
  TOOL_UPDATE_AGENT_SETTINGS_SHORT_NAME,
  TOOL_UPDATE_AUTH_SETTINGS_SHORT_NAME,
  TOOL_UPDATE_CONNECTION_SETTINGS_SHORT_NAME,
  TOOL_UPDATE_DEFAULT_ENVIRONMENT_SHORT_NAME,
  TOOL_UPDATE_INTEGRATION_SETTINGS_SHORT_NAME,
  TOOL_UPDATE_KNOWLEDGE_SETTINGS_SHORT_NAME,
  TOOL_UPDATE_MCP_SETTINGS_SHORT_NAME,
  TOOL_UPDATE_SECURITY_SETTINGS_SHORT_NAME,
  TOOL_UPDATE_SKILLS_SETTINGS_SHORT_NAME,
  TOOL_UPDATE_KUBERNETES_DEFAULTS_SHORT_NAME,
} from "@archestra/shared";
import { z } from "zod";
import { updateAgentSettings } from "@/agents/organization-agent-settings";
import { updateIntegrationSettings } from "@/agents/organization-integration-settings";
import {
  getOrganizationSettings,
  updateConnectionSettings,
  updateDefaultEnvironment,
  updateKnowledgeSettings,
  updateAuthSettings,
  updateMcpSettings,
  updateSecuritySettings,
  updateSkillsSettings,
  updateKubernetesDefaults,
} from "@/services/organization-settings";
import {
  UpdateAgentSettingsSchema,
  UpdateConnectionSettingsSchema,
  UpdateDefaultEnvironmentSchema,
  UpdateKubernetesDefaultsSchema,
  UpdateIntegrationSettingsSchema,
  UpdateKnowledgeSettingsSchema,
  UpdateAuthSettingsSchema,
  UpdateMcpSettingsSchema,
  UpdateSecuritySettingsSchema,
  UpdateSkillsSettingsSchema,
} from "@/types";
import {
  defineArchestraTool,
  defineArchestraTools,
  errorResult,
  structuredSuccessResult,
} from "./helpers";
import { callService, NO_CALLER_MESSAGE, toolCaller } from "./service-call";

// === Constants ===

const PATCH_NOTE =
  "Fields left out keep their value. Requires the organizationSettings:update permission.";

// === Exports ===

const registry = defineArchestraTools([
  defineArchestraTool({
    shortName: TOOL_GET_ORGANIZATION_SETTINGS_SHORT_NAME,
    title: "Get Organization Settings",
    description: `Read the organization's settings: every settings group, without the logo and favicon images. Read it before ${TOOL_UPDATE_SKILLS_SETTINGS_SHORT_NAME}, ${TOOL_UPDATE_CONNECTION_SETTINGS_SHORT_NAME} or ${TOOL_UPDATE_KNOWLEDGE_SETTINGS_SHORT_NAME}.`,
    schema: z.object({}).strict(),
    async handler({ context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("reading organization settings", async () =>
        structuredSuccessResult(
          await getOrganizationSettings({
            organizationId: caller.organizationId,
            images: "omit",
          }),
        ),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_UPDATE_SKILLS_SETTINGS_SHORT_NAME,
    title: "Update Skills Settings",
    description: `Change the Skills settings, such as whether the online skill catalog is available. ${PATCH_NOTE}`,
    schema: UpdateSkillsSettingsSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("updating Skills settings", async () =>
        settingsResult(
          await updateSkillsSettings({
            organizationId: caller.organizationId,
            body: args,
          }),
        ),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_UPDATE_CONNECTION_SETTINGS_SHORT_NAME,
    title: "Update Connection Settings",
    description: `Change the Connect page settings: the default MCP gateway, which clients it shows and their provider keys, and whether skills, the LLM proxy and (beta) the desktop app are offered. ${PATCH_NOTE}`,
    schema: UpdateConnectionSettingsSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("updating Connection settings", async () =>
        settingsResult(
          await updateConnectionSettings({
            organizationId: caller.organizationId,
            body: args,
          }),
        ),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_UPDATE_KNOWLEDGE_SETTINGS_SHORT_NAME,
    title: "Update Knowledge Settings",
    description: `Change the knowledge settings: the embedding, reranker and OCR models and their provider keys, and sync schedules. A new model is tested with a real call before it is saved. Once embedding is set it cannot change here; dropping it is done on the Knowledge settings page. ${PATCH_NOTE}`,
    schema: UpdateKnowledgeSettingsSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("updating Knowledge settings", async () =>
        settingsResult(
          await updateKnowledgeSettings({
            organizationId: caller.organizationId,
            body: args,
          }),
        ),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_UPDATE_MCP_SETTINGS_SHORT_NAME,
    title: "Update MCP Settings",
    description: `Change the MCP settings: whether the online MCP catalog is available, and whether idle MCP servers scale to zero (enterprise). ${PATCH_NOTE}`,
    schema: UpdateMcpSettingsSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("updating MCP settings", async () =>
        settingsResult(
          await updateMcpSettings({
            organizationId: caller.organizationId,
            body: args,
          }),
        ),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_UPDATE_AGENT_SETTINGS_SHORT_NAME,
    title: "Update Agent Settings",
    description: `Change the agent settings: the default model with its provider key, a model pool, or auto routing; the fast and smart models; the default agent; skill slash commands; and the Agent Runtime tiers. A tier still used by agents cannot be removed. ${PATCH_NOTE}`,
    schema: UpdateAgentSettingsSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("updating agent settings", async () =>
        settingsResult(
          await updateAgentSettings({
            organizationId: caller.organizationId,
            userId: caller.userId,
            body: args,
          }),
        ),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_UPDATE_INTEGRATION_SETTINGS_SHORT_NAME,
    title: "Update Integration Settings",
    description: `Hide or relabel built-in integrations: model providers, messaging channels (a hidden channel stops answering), knowledge connectors and coding agent templates. A catalog left out is unchanged; null clears its overrides. ${PATCH_NOTE}`,
    schema: UpdateIntegrationSettingsSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("updating integration settings", async () =>
        settingsResult(
          await updateIntegrationSettings({
            organizationId: caller.organizationId,
            body: args,
          }),
        ),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_UPDATE_DEFAULT_ENVIRONMENT_SHORT_NAME,
    title: "Update Default Environment",
    description: `Change the implicit default environment MCP servers deploy to: name, description, namespace, network policy, image validation and trusted registries. A namespace or network policy change restarts its MCP servers. Fields left out keep their value. Requires the environment:update permission.`,
    schema: UpdateDefaultEnvironmentSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("updating the default environment", async () =>
        settingsResult(
          await updateDefaultEnvironment({
            organizationId: caller.organizationId,
            body: args,
          }),
        ),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_UPDATE_KUBERNETES_DEFAULTS_SHORT_NAME,
    title: "Update Kubernetes Defaults",
    description: `Change where the organization's pods run when nothing more specific says: the namespace and node pool for Agent Runtime pods, the node pool for privileged runs, and the node pool for self-hosted MCP servers. An Agent's own choice and its environment's come first. Changing the MCP server node pool restarts the MCP servers that follow it. Fields left out keep their value; null clears one. Requires the environment:update permission.`,
    schema: UpdateKubernetesDefaultsSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("updating Kubernetes defaults", async () =>
        settingsResult(
          await updateKubernetesDefaults({
            organizationId: caller.organizationId,
            body: args,
          }),
        ),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_UPDATE_SECURITY_SETTINGS_SHORT_NAME,
    title: "Update Security Settings",
    description: `Change the security settings: default tool guardrails, chat file uploads, and the built-in browser (which only a built-in administrator may switch). ${PATCH_NOTE}`,
    schema: UpdateSecuritySettingsSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("updating security settings", async () =>
        settingsResult(await updateSecuritySettings({ ...caller, body: args })),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_UPDATE_AUTH_SETTINGS_SHORT_NAME,
    title: "Update Auth Settings",
    description: `Change the auth settings: sign-in options, required two-factor authentication and session lifetime (enterprise), the default role for new members (needs member:create, and no role above your own), and who receives a removed member's shared items (needs member:delete). Requiring two-factor authentication signs out every member who has not enrolled. ${PATCH_NOTE}`,
    schema: UpdateAuthSettingsSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("updating auth settings", async () =>
        settingsResult(await updateAuthSettings({ ...caller, body: args })),
      );
    },
  }),
] as const);

export const toolEntries = registry.toolEntries;
export const tools = registry.tools;

/**
 * An update returns the whole organization row, whose logo and favicon
 * columns can be megabytes of base64. The tools leave them out, as
 * get_organization_settings does.
 */
const IMAGE_FIELDS = [
  "logo",
  "logoDark",
  "favicon",
  "iconLogo",
  "iconLogoDark",
] as const;

function settingsResult(updated: object) {
  return structuredSuccessResult(
    Object.fromEntries(
      Object.entries(updated).filter(
        ([key]) => !(IMAGE_FIELDS as readonly string[]).includes(key),
      ),
    ),
  );
}
