import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import config from "@/config";
import {
  CHANGE_PHASES,
  getServerRules,
  getServerRulesChangeStatus,
  previewServerBatteryChange,
  previewServerRulesChange,
  proposeServerBatteryChange,
  proposeServerRulesChange,
} from "@/services/openappa-server-rules";
import { ApiError, UuidIdSchema } from "@/types";
import {
  defineArchestraTool,
  defineArchestraTools,
  errorResult,
} from "./helpers";
import type { ArchestraContext } from "./types";

/**
 * The tools an MCP server's editors use, through the APPA Keeper, to change
 * that server's Guardrails rules. Each change is a pull request on the policy
 * repository; who may propose one is the registry's edit rule for the server,
 * checked in the service, so none of them needs a Guardrails permission.
 */

const ServerSchema = UuidIdSchema.describe(
  "The MCP server's catalog ID, as the MCP registry shows it.",
);

const FileSchema = z
  .string()
  .max(256 * 1024)
  .describe(
    "The complete file: `[policy]` with `version = 2`, then [[policy.tool]] rules for tools that carry the file's tool prefix only and any [[policy.annotator]] they use, named <tool prefix>.<name>.",
  );

const ExpectedCommitSchema = z
  .string()
  .regex(/^[a-f0-9]{40}$/)
  .describe("`expectedCommit` from get_guardrails_server_rules.");

const ValidationSchema = z
  .string()
  .max(65536)
  .nullish()
  .describe(
    "With attach: one .appa validation of what the battery decides for that server, calling only the server's own tools and appa/do_something. The preview's `needsValidation` says when one is needed.",
  );

const BatterySchema = z
  .strictObject({
    name: z
      .string()
      .regex(/^[a-z0-9][a-z0-9_-]*$/)
      .max(100)
      .describe("The bundled battery's name, such as microsoft-learn."),
    change: z
      .enum(["attach", "detach"])
      .describe("Attach the battery to this server, or detach it."),
    validation: ValidationSchema,
    others: z
      .array(
        z.strictObject({
          mcpServerId: ServerSchema,
          change: z
            .enum(["attach", "detach"])
            .describe("Attach the battery to that server, or detach it."),
          validation: ValidationSchema,
        }),
      )
      .min(1)
      .max(20)
      .optional()
      .describe(
        "Every other MCP server the same battery is attached to or detached from in this request. When the user asks for several servers at once, call this tool once, for one of them, and name the rest here: one call per server opens pull requests that change the same lines and conflict. The user must be able to edit each one.",
      ),
  })
  .describe(
    "Instead of `content`: attach a bundled battery to this server, or detach it. appa.toml then changes only in which batteries govern the servers' tools; a battery that governs every tool call in the organization is refused.",
  );

/** The rules file, or a battery change: exactly one. */
const ServerChangeSchema = z
  .strictObject({
    mcpServerId: ServerSchema,
    content: FileSchema.optional(),
    battery: BatterySchema.optional(),
    expectedCommit: ExpectedCommitSchema,
  })
  .refine(
    (args) => (args.content === undefined) !== (args.battery === undefined),
    {
      message: "Pass either content or battery",
    },
  );

const registry = defineArchestraTools([
  defineArchestraTool({
    shortName: "get_guardrails_server_rules",
    title: "Read an MCP server's Guardrails rules",
    annotations: { readOnlyHint: true },
    description:
      "Read one MCP server's own Guardrails rules: its file in the Git sync policy repository's self-service folder (`path`, e.g. mcp/<tool prefix>.toml), as merged at the accepted commit, or null when it has none yet (then `starter` is a first version that names every tool, to write the file from), whether appa.toml includes it (by name or through mcp/*.toml), the server's tools, every rule the policy keeps for those tools wherever it keeps it (`rules`: each with the file it comes from, the root's first since they win, then each included file, the server's own among them), the names of the root's own (`rootRules`), and the organization's authorities and sanitizers the file can use but not declare (`organizationHelpers`: names, tags and permits). A file governs every MCP server whose tools carry its prefix: `sharedWith` lists the other servers the caller may see, and `hiddenCopies` counts members' personal copies they cannot. Anyone who may open the server in the MCP registry may read them; `canEdit` says whether the caller may propose a change, which takes edit access in the registry to each shared server that owns the file (members' personal copies only follow it), not a Guardrails permission. Use this, not get_guardrails_policy, when the user asks to change one server's rules.",
    schema: z.strictObject({ mcpServerId: ServerSchema }),
    handler: ({ args, context }) =>
      answered(async () => {
        const caller = callerOf(context);
        return result(
          await getServerRules({ ...caller, catalogId: args.mcpServerId }),
        );
      }),
  }),
  defineArchestraTool({
    shortName: "preview_guardrails_server_rules_change",
    title: "Preview an MCP server's Guardrails rules change",
    annotations: { readOnlyHint: true },
    description:
      "Check a proposed rules file for one MCP server, or attaching or detaching a bundled battery for it (`battery` instead of `content`), and return its `diff`, plus `rootChange` when appa.toml does not include the self-service folder yet and gains its `<folder>/*.toml` entry, once for every server. A battery change's diff is appa.toml's, limited to which batteries govern the server's tools; `needsValidation` lists each server it attaches the battery to that no validation checks yet, with the battery's rules under that server's tool names, and `validations` holds the replay of the ones sent. The whole organization policy is validated with the file folded in, as Git sync will compose it after the merge. This saves and opens nothing. Pass the complete file and `expectedCommit` from get_guardrails_server_rules. Rules may name only tools that carry the file's tool prefix, or all of them as `<tool prefix>__*` (each tool the file has no rule of its own for), annotators are named `<tool prefix>.<name>`, and the file declares no authority or sanitizer: it reaches the organization's through an attention mark an authority permits, or a tag, and a tool_output sanitizer also needs the tool under [policy.deployment] confined_results. Git sync refuses any other file, whoever merged it. Root rules for the same tool keep priority. The user sees the result as a diff. `autoMerge` says whether the pull request merges by itself once its checks pass. Follow the result's `instruction`.",
    schema: ServerChangeSchema,
    handler: ({ args, context }) =>
      answered(async () => {
        const caller = callerOf(context);
        return changeResult(
          args.battery
            ? await previewServerBatteryChange({
                ...caller,
                catalogId: args.mcpServerId,
                battery: args.battery.name,
                change: args.battery.change,
                ...validationOf(args.battery),
                ...(args.battery.others
                  ? {
                      others: args.battery.others.map((other) => ({
                        catalogId: other.mcpServerId,
                        change: other.change,
                        ...validationOf(other),
                      })),
                    }
                  : {}),
                expectedCommit: args.expectedCommit,
              })
            : await previewServerRulesChange({
                ...caller,
                catalogId: args.mcpServerId,
                content: args.content ?? "",
                expectedCommit: args.expectedCommit,
              }),
        );
      }),
  }),
  defineArchestraTool({
    shortName: "propose_guardrails_server_rules_change",
    title: "Propose an MCP server's Guardrails rules change",
    description: `Open a pull request on the policy repository that changes one MCP server's rules file, which governs every server whose tools carry its prefix, and adds the self-service folder's \`<folder>/*.toml\` entry to appa.toml's include list when no server file is included yet; or, with \`battery\` instead of \`content\`, that attaches a bundled battery to the server or detaches it. Call preview_guardrails_server_rules_change first with the same content or battery and expectedCommit, then this. The built-in chat asks the user to approve this call before it runs, with the preview's diff in front of them, so do not also ask in text; in a client that shows no such approval, get the user's agreement first. Nothing applies until the request is merged and Git sync pulls it. Its ${config.openappa.policyCheckName} check verifies the policy and that the user may edit each shared server that owns the file, so the user's own merge is enough; no one else's approval is needed. Give the user the link from \`url\`.`,
    schema: z
      .strictObject({
        mcpServerId: ServerSchema,
        content: FileSchema.optional(),
        battery: BatterySchema.optional(),
        expectedCommit: ExpectedCommitSchema,
        summary: z
          .string()
          .trim()
          .min(1)
          .max(4000)
          .describe(
            "What the change does and why, in plain words, for the reviewers.",
          ),
      })
      .refine(
        (args) => (args.content === undefined) !== (args.battery === undefined),
        { message: "Pass either content or battery" },
      ),
    handler: ({ args, context }) =>
      answered(async () => {
        const caller = callerOf(context);
        return changeResult(
          args.battery
            ? await proposeServerBatteryChange({
                ...caller,
                catalogId: args.mcpServerId,
                battery: args.battery.name,
                change: args.battery.change,
                ...validationOf(args.battery),
                ...(args.battery.others
                  ? {
                      others: args.battery.others.map((other) => ({
                        catalogId: other.mcpServerId,
                        change: other.change,
                        ...validationOf(other),
                      })),
                    }
                  : {}),
                expectedCommit: args.expectedCommit,
                summary: args.summary,
              })
            : await proposeServerRulesChange({
                ...caller,
                catalogId: args.mcpServerId,
                content: args.content ?? "",
                expectedCommit: args.expectedCommit,
                summary: args.summary,
              }),
        );
      }),
  }),
  defineArchestraTool({
    shortName: "get_guardrails_server_rules_change_status",
    title: "Follow an MCP server's Guardrails rules pull request",
    annotations: { readOnlyHint: true },
    description: `Where a pull request propose_guardrails_server_rules_change opened for this server stands: \`phase\` (check_pending, check_failed, check_passed, merge_pending, merge_refused, merged, applied or closed), \`done\` once nothing moves on by itself, the ${config.openappa.policyCheckName} check's outcome (\`check\`), why GitHub refused an automatic merge (\`mergeRefused\`), \`state\` and \`applied\`, and an \`instruction\` for what to do next. With wait=true the call returns as soon as the phase moves on from \`since\` (or from the phase first seen), or settles, or after some forty seconds. While auto-merge is on, follow a proposed pull request by calling this again with wait=true and the last phase as since until \`done\`, and tell the user each change; a merged request not yet applied queues a sync.`,
    schema: z.strictObject({
      mcpServerId: ServerSchema,
      number: z.number().int().positive(),
      wait: z
        .boolean()
        .optional()
        .describe(
          "Return only once the phase moves on from `since`, settles, or some forty seconds pass.",
        ),
      since: z
        .enum(CHANGE_PHASES)
        .optional()
        .describe("The `phase` the last call returned, to wait past."),
    }),
    handler: ({ args, context }) =>
      answered(async () => {
        const caller = callerOf(context);
        return result(
          await getServerRulesChangeStatus({
            ...caller,
            catalogId: args.mcpServerId,
            number: args.number,
            ...(args.wait !== undefined ? { wait: args.wait } : {}),
            ...(args.since !== undefined ? { since: args.since } : {}),
          }),
        );
      }),
  }),
] as const);

export const toolEntries = registry.toolEntries;
export const tools = registry.tools;
export const toolShortNames = registry.toolShortNames;

/** The validation a call really sends: strict clients fill an unused one with "" or null. */
function validationOf(step: { validation?: string | null }) {
  return step.validation?.trim() ? { validation: step.validation } : {};
}

function callerOf(context: ArchestraContext) {
  const { organizationId, userId } = context;
  if (!organizationId || !userId)
    throw new ApiError(401, "Organization and user context are required");
  return { organizationId, userId };
}

function result(value: object): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: { ...value },
  };
}

/** The model reads the diff; the full texts stay in structuredContent. */
function changeResult(
  value: { before: string; after: string } & Record<string, unknown>,
): CallToolResult {
  const { before: _before, after: _after, ...rest } = value;
  return {
    content: [{ type: "text", text: JSON.stringify(rest) }],
    structuredContent: { ...value },
  };
}

/**
 * A refusal the caller can act on (no access, a stale read, a file out of
 * scope) goes back as a tool result to explain; a thrown error would read as
 * a provider failure in the chat.
 */
async function answered(
  run: () => Promise<CallToolResult>,
): Promise<CallToolResult> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ApiError && error.statusCode < 500)
      return errorResult(error.message);
    throw error;
  }
}
