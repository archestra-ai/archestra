import {
  TOOL_GET_ORGANIZATION_SETTINGS_SHORT_NAME,
  TOOL_UPDATE_CONNECTION_SETTINGS_SHORT_NAME,
  TOOL_UPDATE_KNOWLEDGE_SETTINGS_SHORT_NAME,
  TOOL_UPDATE_SKILLS_SETTINGS_SHORT_NAME,
} from "@archestra/shared";
import { z } from "zod";
import {
  getOrganizationSettings,
  updateConnectionSettings,
  updateKnowledgeSettings,
  updateSkillsSettings,
} from "@/services/organization-settings";
import {
  UpdateConnectionSettingsSchema,
  UpdateKnowledgeSettingsSchema,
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
        structuredSuccessResult(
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
    description: `Change the Connect page settings: the default MCP gateway, which clients it shows and their provider keys, and whether skills and the LLM proxy are offered. ${PATCH_NOTE}`,
    schema: UpdateConnectionSettingsSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("updating Connection settings", async () =>
        structuredSuccessResult(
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
        structuredSuccessResult(
          await updateKnowledgeSettings({
            organizationId: caller.organizationId,
            body: args,
          }),
        ),
      );
    },
  }),
] as const);

export const toolEntries = registry.toolEntries;
export const tools = registry.tools;
