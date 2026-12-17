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
 * checked in the service, so none of them needs a Guardrails permission. A
 * server of another environment than the built-in one also takes the
 * caller's own access to that environment.
 */

const ServerSchema = UuidIdSchema.describe(
  "The MCP server's catalog ID, as the MCP registry shows it.",
);

const FileSchema = z
  .string()
  .max(256 * 1024)
  .describe(
    "The complete file: `[policy]` with `version = 2`, then [[policy.tool]] rules for tools named under the file's `namespace` only (`<namespace>__<tool>`) and any [[policy.annotator]] they use, named <namespace>.<name>.",
  );

const PathSchema = z
  .string()
  .max(512)
  .optional()
  .describe(
    "One of the server's rules files, as `files` in get_guardrails_server_rules lists them. Omit it for the server's environment's own file (`environments/<environment>/<folder>/<tool prefix>.toml`), where its changes go. The organization's file beside appa.toml (`<folder>/<tool prefix>.toml`) can be read but not changed: a change to the environment's file takes its rules along.",
  );

/**
 * The path a call names. A model that has no path to give often sends an empty
 * one, which names no file: that is the default file, like an absent path.
 */
function pathGiven(path: string | undefined): { path?: string } {
  return path ? { path } : {};
}

const ExpectedCommitSchema = z
  .string()
  .regex(/^[a-f0-9]{40}$/)
  .describe("`expectedCommit` from get_guardrails_server_rules.");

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
    connection: z
      .enum(["own"])
      .optional()
      .describe(
        "For a server of an environment other than the built-in one: `own` connects the battery in that environment's own policy (its `appa.toml`), not in the policy every environment follows, so the environment's servers read the credentials bound for that environment (bind_guardrails_credential with its id as `environment`). Use it when the user wants the battery for that environment alone, or with that environment's own token. Leave it out to attach through the policy's own appa.toml.",
      ),
    others: z
      .array(
        z.strictObject({
          mcpServerId: ServerSchema,
          change: z
            .enum(["attach", "detach"])
            .describe("Attach the battery to that server, or detach it."),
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
    path: PathSchema,
    content: FileSchema.optional(),
    battery: BatterySchema.optional(),
    expectedCommit: ExpectedCommitSchema,
  })
  .refine(
    (args) => (args.content === undefined) !== (args.battery === undefined),
    {
      message: "Pass either content or battery",
    },
  )
  .refine((args) => !args.path || args.battery === undefined, {
    message: "A battery change takes no path",
  });

const registry = defineArchestraTools([
  defineArchestraTool({
    shortName: "get_guardrails_server_rules",
    title: "Read an MCP server's Guardrails rules",
    annotations: { readOnlyHint: true },
    description:
      "Read one MCP server's own Guardrails rules: by default its file in its environment's folder of the Git sync policy repository (`path`, e.g. environments/<environment>/mcp/<tool prefix>.toml), which that environment's appa.toml includes through mcp/*.toml, as merged at the accepted commit, or null when it has none yet. Then `starter` is the text to write the file from: the organization's file for the server beside appa.toml when one still holds its rules (`movesFrom` names it: the first change moves it into the environment's folder, with the edit, in the same pull request), else a first version that names every tool. It also returns the server's environment (`environment`), whether the environment's policy includes the file (`included`), the server's tools as this file's rules name them (`tools`, under `namespace`), every rule the policy keeps for the server's tools wherever it keeps it (`rules`: each with the file it comes from, in the order the environment reads them: its own appa.toml, the organization's, the environment's files, then the organization's), the names of the organization's own (`rootRules`), and the organization's authorities and sanitizers the file can use but not declare (`organizationHelpers`: names, tags and permits). `files` lists every rules file of the server: the environment's own (`kind: environment`), the organization's beside appa.toml, which every environment's server of its name follows until its rules move and which is read-only here (`kind: root`), and a file under an earlier name the policy still binds to a renamed server (`kind: alias`); each says whether it exists yet and whether the caller may change it. Pass a file's `path` to read it. An environment's file governs that environment's MCP servers of its name: `sharedWith` lists the other servers the caller may see, and `hiddenCopies` counts members' personal copies they cannot. Anyone who may open the server in the MCP registry may read them, a server of an environment other than the built-in one only with access to that environment; `canEdit` says whether the caller may propose a change, which takes edit access in the registry to each shared server of the environment that owns the file (members' personal copies only follow it), not a Guardrails permission. When `canEdit` is false, `reason` says why. Use this, not get_guardrails_policy, when the user asks to change one server's rules.",
    schema: z.strictObject({ mcpServerId: ServerSchema, path: PathSchema }),
    handler: ({ args, context }) =>
      answered(async () => {
        const caller = callerOf(context);
        return result(
          await getServerRules({
            ...caller,
            catalogId: args.mcpServerId,
            ...pathGiven(args.path),
          }),
        );
      }),
  }),
  defineArchestraTool({
    shortName: "preview_guardrails_server_rules_change",
    title: "Preview an MCP server's Guardrails rules change",
    annotations: { readOnlyHint: true },
    description:
      "Check a proposed rules file for one MCP server, or attaching or detaching a bundled battery for it (`battery` instead of `content`), and return its `diff`. A change to the server's environment's file also lists in `documents` every other file the pull request writes: the environment's appa.toml when it gains its servers' include, a new folder's files, and, when the change moves the organization's file for the server (`moved`), its unchanged copies into the other environments whose server of this name the user may change, and its removal once every such environment holds its rules. `warnings` names the environments that still follow the organization's file when it stays, and rules taken out of the environment's file that it still applies. A battery change's diff is appa.toml's, limited to which batteries govern the server's tools. The policy is validated with the files in place, as Git sync will compose it after the merge. This saves and opens nothing. Pass the complete file, the `path` it was read with when that is not the default file, and `expectedCommit` from get_guardrails_server_rules. Rules may name only tools under the file's `namespace` (`<namespace>__<tool>`), or all of them as `<namespace>__*` (each tool the file has no rule of its own for), annotators are named `<namespace>.<name>`, and the file declares no authority or sanitizer: it reaches the organization's through an attention mark an authority permits, or a tag, and a tool_output sanitizer also needs the tool under [policy.deployment] confined_results. Git sync refuses any other file, whoever merged it. Root rules for the same tool keep priority. The user sees the result as a diff. `autoMerge` says whether the pull request merges by itself once its checks pass. Follow the result's `instruction`.",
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
                ...(args.battery.connection
                  ? { connection: args.battery.connection }
                  : {}),
                ...(args.battery.others
                  ? {
                      others: args.battery.others.map((other) => ({
                        catalogId: other.mcpServerId,
                        change: other.change,
                      })),
                    }
                  : {}),
                expectedCommit: args.expectedCommit,
              })
            : await previewServerRulesChange({
                ...caller,
                catalogId: args.mcpServerId,
                ...pathGiven(args.path),
                content: args.content ?? "",
                expectedCommit: args.expectedCommit,
              }),
        );
      }),
  }),
  defineArchestraTool({
    shortName: "propose_guardrails_server_rules_change",
    title: "Propose an MCP server's Guardrails rules change",
    description: `Open a pull request on the policy repository that changes one of an MCP server's rules files (\`path\`, its environment's own file unless given), which governs that environment's servers its name reaches, with every other file the preview's \`documents\` lists: when the organization's file for the server still holds its rules, the same pull request moves it into the environment's folder; or, with \`battery\` instead of \`content\`, that attaches a bundled battery to the server or detaches it. Call preview_guardrails_server_rules_change first with the same path, content or battery and expectedCommit, then this. The built-in chat asks the user to approve this call before it runs, with the preview's diff in front of them, so do not also ask in text; in a client that shows no such approval, get the user's agreement first. Nothing applies until the request is merged and Git sync pulls it. Its ${config.openappa.policyCheckName} check verifies the policy and that the user may edit each shared server that owns the file, so the user's own merge is enough; no one else's approval is needed. Give the user the link from \`url\`.`,
    schema: z
      .strictObject({
        mcpServerId: ServerSchema,
        path: PathSchema,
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
      )
      .refine((args) => !args.path || args.battery === undefined, {
        message: "A battery change takes no path",
      }),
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
                ...(args.battery.connection
                  ? { connection: args.battery.connection }
                  : {}),
                ...(args.battery.others
                  ? {
                      others: args.battery.others.map((other) => ({
                        catalogId: other.mcpServerId,
                        change: other.change,
                      })),
                    }
                  : {}),
                expectedCommit: args.expectedCommit,
                summary: args.summary,
              })
            : await proposeServerRulesChange({
                ...caller,
                catalogId: args.mcpServerId,
                ...pathGiven(args.path),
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

/** The model reads the diffs; the full texts stay in structuredContent. */
function changeResult(
  value: { before: string; after: string } & Record<string, unknown>,
): CallToolResult {
  const { before: _before, after: _after, ...rest } = value;
  const documents = Array.isArray(value.documents)
    ? {
        documents: (value.documents as Array<Record<string, unknown>>).map(
          ({ before: _was, after: _now, ...document }) => document,
        ),
      }
    : {};
  return {
    content: [
      { type: "text", text: JSON.stringify({ ...rest, ...documents }) },
    ],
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
