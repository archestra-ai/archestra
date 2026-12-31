// Binds the ports of the layers below before any other module loads.
import "@/server/composition";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ARCHESTRA_TOOL_GROUP_BY_SHORT_NAME,
  ARCHESTRA_TOOL_GROUPS,
  type ArchestraToolGroupId,
  type ArchestraToolShortName,
  getArchestraToolGroupId,
  getArchestraToolShortName,
  isAppRuntimeOnlyArchestraToolShortName,
  type Resource,
  resourceLabels,
} from "@archestra/shared";
import {
  allAvailableActions,
  roleActionResourceFor,
} from "@archestra/shared/access-control";
import { getAllArchestraMcpTools } from "@/archestra-mcp-server";
import { TOOL_PERMISSIONS } from "@/archestra-mcp-server/rbac";
import logger from "@/logging";
import { assertPortsBound } from "@/models/ports";

/**
 * The pointer every docs page carries under its frontmatter. Generated pages
 * carry it too: CI checks that codegen reproduces the committed pages exactly.
 */
const DOCS_WRITER_SKILL_COMMENT =
  "<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->";

// The composition module, imported first, bound the ports of the layers
// below; stop here if one is unbound.
assertPortsBound();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

type ToolPermissionDisplay = string;

// === Tool group definitions ===

// Domain groups and their shortName→group mapping are the shared taxonomy in
// `@archestra/shared` (also drives the agent tool-picker UI). The docs page
// orders groups by what a reader looks for — the agent's own work first, then
// the resources it manages, then organization administration — and renames the
// groups whose picker labels do not match the docs' product names. A
// Record keyed by group id makes a new group a compile error until it is placed.
const docsGroupOrder: Record<ArchestraToolGroupId, number> = {
  identity: 0,
  chat: 1,
  meta: 2,
  skills: 3,
  plugins: 4,
  files: 5,
  skill_sandbox: 6,
  apps: 7,
  projects: 8,
  tasks: 9,
  agents: 10,
  knowledge_management: 11,
  mcp_servers: 12,
  mcp_gateways: 13,
  tool_assignment: 14,
  openappa: 15,
  organization: 16,
  logs: 17,
  teams: 18,
  permissions: 19,
  llm: 20,
  limits: 21,
  usage: 22,
};
const docsGroupLabelOverrides: Partial<Record<ArchestraToolGroupId, string>> = {
  meta: "Tool Discovery",
  openappa: "Guardrails",
  llm: "Models and Keys",
  organization: "Settings and Members",
};
const groupLabel = new Map<ArchestraToolGroupId, string>(
  ARCHESTRA_TOOL_GROUPS.map((group) => [
    group.id,
    docsGroupLabelOverrides[group.id] ?? group.label,
  ]),
);

/**
 * Extra access requirements for tools whose real authorization is finer-grained
 * than the coarse RBAC permission in `TOOL_PERMISSIONS` — for example a team
 * tool that gates on `team:read` but then enforces a team-member-role check in
 * its handler. Rendered in the docs beside the RBAC permission so these
 * handler-level rules are not silently lost. Keyed by tool short name; a tool
 * with no entry has no requirement beyond its RBAC permission.
 */
const toolAccessNotes: Partial<Record<ArchestraToolShortName, string>> = {
  list_llm_sessions:
    "Requires a user or service account token. Without [`log:read`](/docs/reference/permissions#log:read), lists only the caller's own sessions with previews and titles set to null.",
  get_team_statistics:
    "Requires a user or service account token. Reading every team requires [`usage:read`](/docs/reference/permissions#usage:read). Without it, a team admin reads the teams they administer and their sub-teams.",
  get_llm_usage:
    "Requires a user or service account token. Grouped by agent, person or credential, or filtered by credential, a caller without [`member:read`](/docs/reference/permissions#member:read) gets only their own usage.",
  get_cost_statistics:
    "Requires a user or service account token. Reading the whole organization requires [`usage:read`](/docs/reference/permissions#usage:read). Without it, a person reads the requests charged to the teams they manage and their sub-teams.",
  get_overview_statistics:
    "Requires a user or service account token. Without [`member:read`](/docs/reference/permissions#member:read), the top agent reflects only the caller's own usage.",
  get_agent_statistics:
    "Requires a user or service account token. A caller without [`member:read`](/docs/reference/permissions#member:read) gets only their own usage.",
  get_user_statistics:
    "Requires a user or service account token. A caller without [`member:read`](/docs/reference/permissions#member:read) gets only their own usage.",
  get_llm_proxy_statistics:
    "Requires a user or service account token. A caller without [`member:read`](/docs/reference/permissions#member:read) gets only their own usage.",
  get_model_usage:
    "Requires a user or service account token. A caller without [`member:read`](/docs/reference/permissions#member:read) gets only their own usage.",
  get_my_statistics:
    "Requires a user or service account token. Reports only the caller's own usage.",
  get_my_usage_breakdown:
    "Requires a user or service account token. Reports only the caller's own usage.",
  get_my_model_usage:
    "Requires a user or service account token. Reports only the caller's own usage.",
  get_agent_usage:
    "Requires a user or service account token. A caller without [`member:read`](/docs/reference/permissions#member:read) gets only their own usage.",
  get_mcp_tool_call_usage:
    "Requires a user or service account token. A caller without [`member:read`](/docs/reference/permissions#member:read) gets only their own usage.",
  get_app_statistics:
    "Requires a user or service account token. Also requires [`app:read`](/docs/reference/permissions#app:read). Apps the caller cannot see are left out.",
  get_app_usage:
    "Requires a user or service account token. Also requires [`app:read`](/docs/reference/permissions#app:read). Apps the caller cannot see are left out, and a caller without [`member:read`](/docs/reference/permissions#member:read) gets only their own usage.",
  get_skill_statistics:
    "Requires a user or service account token. Also requires [`skill:read`](/docs/reference/permissions#skill:read). Skills outside the caller's scope are left out.",
  get_skill_usage:
    "Requires a user or service account token. Also requires [`skill:read`](/docs/reference/permissions#skill:read). Skills outside the caller's scope are left out, and a caller without [`member:read`](/docs/reference/permissions#member:read) gets only their own usage.",
  get_resource_permissions:
    "Requires a user or service account token. Reading the grants for every object of a type requires [`accessPolicies:read`](/docs/reference/permissions#accessPolicies:read). Reading one object's grants requires read or manage access to that object.",
  update_resource_permissions:
    "Requires a user or service account token. Changing the grants for every object of a type requires [`accessPolicies:update`](/docs/reference/permissions#accessPolicies:update). Changing one object's grants requires manage access to that object.",
  get_agent_skill_policy:
    "Also requires [`skill:read`](/docs/reference/permissions#skill:read). Returns an internal agent's skill activation policy.",
  patch_agent_skill_policy:
    "Also requires [`skill:read`](/docs/reference/permissions#skill:read). Requires the current revision and an update grant on the agent. Only skills the caller can access may be added.",
  read_channel_messages:
    "A direct call through the agent's MCP gateway is refused, except from one of its Agent Runtime runs. The channel must be configured for the agent's bot. Direct messages are not supported.",
  post_channel_message:
    "A direct call through the agent's MCP gateway is refused, except from one of its Agent Runtime runs. The channel must be configured for the agent's bot. Direct messages are not supported.",
  // Membership mutations gate on `team:read`, then require the caller to be an
  // organization-level team manager (holds `team:update`) OR to hold edit
  // access to the target team.
  add_team_member:
    "Beyond `team:read`, the caller must be an organization-level team manager (a role granting `team:update`) or hold **Can edit** on the target team.",
  remove_team_member:
    "Beyond `team:read`, the caller must be an organization-level team manager (a role granting `team:update`) or hold **Can edit** on the target team.",
  create_schedule_trigger:
    "Requires an acting user. Omitting `project_id` creates a private project with the task prompt as its instructions. Repeating the same new-project task returns the existing schedule. An existing project must be accessible to the caller.",
  get_schedule_trigger:
    "Requires a user token. The caller must be the schedule actor, a project member, or someone with organization-wide Projects **Can read** access.",
  list_schedule_trigger_runs:
    "Requires a user token. The caller must be the schedule actor, a project member, or someone with organization-wide Projects **Can read** access.",
  get_schedule_trigger_run:
    "Requires a user token. The caller must be the schedule actor, a project member, or someone with organization-wide Projects **Can read** access.",
  get_schedule_trigger_run_transcript:
    "Requires a user token. The caller must be the schedule actor, or hold both organization-wide Projects **Can read** access and `log:admin`. Project membership or Projects read alone shows run status but not the transcript.",
  update_schedule_trigger:
    "Requires a user token. Only the schedule actor or someone with organization-wide Projects **Can edit** access can perform this action. Project membership alone permits reading. See [Granular Access Control](/docs/admin/access-control#granular-access-control).",
  delete_schedule_trigger:
    "Requires a user token. Only the schedule actor or someone with organization-wide Projects **Full access** access can perform this action. Project membership alone permits reading. See [Granular Access Control](/docs/admin/access-control#granular-access-control).",
  enable_schedule_trigger:
    "Requires a user token. Only the schedule actor or someone with organization-wide Projects **Can edit** access can perform this action. Project membership alone permits reading. See [Granular Access Control](/docs/admin/access-control#granular-access-control).",
  disable_schedule_trigger:
    "Requires a user token. Only the schedule actor or someone with organization-wide Projects **Can edit** access can perform this action. Project membership alone permits reading. See [Granular Access Control](/docs/admin/access-control#granular-access-control).",
  run_schedule_trigger_now:
    "Requires a user token. Only the schedule actor or someone with organization-wide Projects **Can use** access can perform this action. Project membership alone permits reading. See [Granular Access Control](/docs/admin/access-control#granular-access-control).",
  // Reads are scoped: non-managers only see teams they belong to.
  get_team:
    "Callers without organization-level team management (`team:update`) can only read teams they are a member of.",
  list_team_members:
    "Callers without organization-level team management (`team:update`) can only read members of teams they are a member of.",
  list_teams:
    "Callers without organization-level team management (`team:update`) only see teams they are a member of.",
  // The read tools stay on the caller's own reach: `project:admin` oversight of
  // a foreign project is a REST/UI capability and does not extend to them.
  list_projects:
    "Returns only projects the caller owns or that are shared with them. Oversight of every project (a `*` grant) does **not** extend to this tool.",
  get_project:
    "Readable only for projects the caller owns or that are shared with them. Oversight of every project (a `*` grant) does **not** extend to this tool.",
  // Plugins are authorized by per-plugin grants; `plugin:read`, `plugin:update`,
  // and `plugin:delete` role actions do not grant access to individual plugins.
  list_plugins:
    "Returns only plugins the caller holds a `read` grant on. Callers with `plugin:read` or `plugin:create` but no grants receive an empty list.",
  get_plugin:
    "Requires a `read` grant on the target plugin; unreadable plugins return not found.",
  update_plugin:
    "Requires an `update` grant (**Can edit** or **Full access**) on the target plugin.",
  edit_plugin:
    "Requires an `update` grant (**Can edit** or **Full access**) on the target plugin.",
  delete_plugin:
    "Requires a `delete` grant (**Full access**) on the target plugin.",
};

/**
 * Deployment prerequisites for groups whose tools are only served once a
 * runtime is configured (the `isToolRuntimeEnabled` filter in
 * `archestra-mcp-server/index.ts`). This page documents the full product
 * surface, so a reader whose deployment omits the runtime needs to know why
 * these tools are absent from their `tools/list`.
 */
const CODE_RUNTIME_PREREQUISITE =
  "served only when the code runtime is enabled — set [`ARCHESTRA_CODE_RUNTIME_ENABLED=true`](/docs/admin/deployment/configuration#ARCHESTRA_CODE_RUNTIME_ENABLED) together with an orchestrator kubeconfig. Without it they do not appear in `tools/list`.";

const groupAvailabilityNotes: Partial<Record<ArchestraToolGroupId, string>> = {
  skill_sandbox: `These tools are ${CODE_RUNTIME_PREREQUISITE} The [Code Sandbox](/docs/agents#code-sandbox) page covers what the runtime is and how an agent uses it.`,
};

const HOOK_RUNTIME_NOTE =
  "Served only when the code runtime is enabled (the same prerequisite as the [Code Sandbox](#code-sandbox) tools), because a hook executes in the conversation sandbox.";

/**
 * Availability notes for individual tools whose group is otherwise
 * unconditional — the hook tools sit in the Agents group but carry the code
 * runtime's prerequisite.
 */
const toolAvailabilityNotes: Partial<Record<ArchestraToolShortName, string>> = {
  list_hooks: HOOK_RUNTIME_NOTE,
  create_hook: HOOK_RUNTIME_NOTE,
  update_hook: HOOK_RUNTIME_NOTE,
  delete_hook: HOOK_RUNTIME_NOTE,
};

// === Script entry point ===

export async function generateArchestraMcpServerDocs() {
  logger.info("Generating Archestra MCP Server documentation...");

  const docsFilePath = path.join(
    __dirname,
    "../../../../docs/pages/reference/archestra-mcp-server/index.md",
  );

  const docsDir = path.dirname(docsFilePath);
  if (!fs.existsSync(docsDir)) {
    fs.mkdirSync(docsDir, { recursive: true });
  }

  const files = generateDocsFiles();
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(docsDir, name), content);
  }

  // App-runtime-only built-ins are not part of the agent-facing surface this
  // page documents (they are covered on the Apps page).
  const tools = getAllArchestraMcpTools().filter((tool) => {
    const shortName = getArchestraToolShortName(tool.name);
    return !(shortName && isAppRuntimeOnlyArchestraToolShortName(shortName));
  });
  const groupCount = new Set(Object.values(ARCHESTRA_TOOL_GROUP_BY_SHORT_NAME))
    .size;

  logger.info(`Documentation generated at: ${docsFilePath}`);
  logger.info(`Generated tables for:`);
  logger.info(`   - ${tools.length} tools`);
  logger.info(`   - ${groupCount} groups`);
}

/**
 * Renders the index and topic pages, keyed by file name in the docs directory.
 * The output depends only on the tools, so CI can check that codegen leaves no diff.
 */
export function generateDocsFiles(): Record<string, string> {
  const { index, pages } = splitToolReference(generateMarkdownContent());
  return Object.fromEntries([
    ["index.md", `${index.trimEnd()}\n`],
    ...Object.entries(pages).map(([slug, body]) => [
      `${slug}.md`,
      `${body.trimEnd()}\n`,
    ]),
  ]);
}

// === Internal helpers ===

function generateFrontmatter(): string {
  return `---
title: "Archestra MCP Server"
description: "Every built-in tool an agent uses to manage Archestra, with its inputs and required permission"
order: 4
explore: false
---`;
}

function generateMarkdownBody(): string {
  // App-runtime-only built-ins are not part of the agent-facing surface this
  // page documents (they are covered on the Apps page).
  const tools = getAllArchestraMcpTools().filter((tool) => {
    const shortName = getArchestraToolShortName(tool.name);
    return !(shortName && isAppRuntimeOnlyArchestraToolShortName(shortName));
  });

  // Group tools
  const grouped = new Map<
    ArchestraToolGroupId,
    {
      shortName: ArchestraToolShortName;
      description: string;
      requiredPermission: ToolPermissionDisplay;
      accessNote?: string;
      availabilityNote?: string;
      inputSchema: JsonSchema;
      outputSchema?: JsonSchema;
    }[]
  >();

  for (const tool of tools) {
    const shortName = getArchestraToolShortName(tool.name) ?? tool.name;

    const typedShortName = shortName as ArchestraToolShortName;
    const group = getArchestraToolGroupId(shortName);
    if (!group) {
      throw new Error(
        `Tool "${shortName}" has no group mapping. ` +
          "Add it to ARCHESTRA_TOOL_GROUP_BY_SHORT_NAME in @archestra/shared.",
      );
    }

    if (!grouped.has(group)) {
      grouped.set(group, []);
    }
    grouped.get(group)?.push({
      shortName: typedShortName,
      description: truncateDescription(tool.description ?? ""),
      requiredPermission: formatToolPermission(typedShortName),
      accessNote: toolAccessNotes[typedShortName],
      availabilityNote: toolAvailabilityNotes[typedShortName],
      inputSchema: tool.inputSchema as JsonSchema,
      outputSchema: tool.outputSchema as JsonSchema | undefined,
    });
  }

  assertEveryMappedToolRendered(grouped);

  // Sort groups by order
  const sortedGroups = [...grouped.entries()].sort(
    ([a], [b]) => docsGroupOrder[a] - docsGroupOrder[b],
  );

  // Build unified Tools Reference sections (overview table + detailed schemas per group)
  const referenceSections: string[] = [];
  for (const [group, groupTools] of sortedGroups) {
    let section = `### ${groupLabel.get(group) ?? group}\n\n`;
    const groupAvailabilityNote = groupAvailabilityNotes[group];
    if (groupAvailabilityNote) {
      section += `${groupAvailabilityNote}\n\n`;
    }
    section += "| Tool | Description | Permission |\n";
    section += "|------|-------------|--------------------------|\n";

    for (const tool of groupTools) {
      // A trailing dagger flags tools whose real requirement is finer than the
      // RBAC permission; the full note lives in the tool's detail section.
      const permissionCell = tool.accessNote
        ? `${tool.requiredPermission} †`
        : tool.requiredPermission;
      section += `| [\`${tool.shortName}\`](#${tool.shortName}) | ${escapeTableCell(tool.description)} | ${escapeTableCell(permissionCell)} |\n`;
    }

    if (groupTools.some((tool) => tool.accessNote)) {
      section +=
        "\n† This tool enforces an additional access requirement beyond its RBAC permission — see its details below.\n";
    }

    // Add detailed input schemas for each tool in this group
    for (const tool of groupTools) {
      const schemaMarkdown = renderToolSchemas({
        toolName: tool.shortName,
        requiredPermission: tool.requiredPermission,
        inputSchema: tool.inputSchema,
        outputSchema: tool.outputSchema,
        accessNote: tool.accessNote,
        availabilityNote: tool.availabilityNote,
      });
      if (schemaMarkdown) {
        section += `\n${schemaMarkdown}`;
      }
    }

    referenceSections.push(section);
  }

  return `

${DOCS_WRITER_SKILL_COMMENT}

<!--
This file is auto-generated by \`pnpm codegen:archestra-mcp-server-docs\`.
Do not edit manually.
Renaming/deleting this page? Add a redirect in docs/redirects.json.
-->

Ask an agent to create another agent, install an MCP server, or build an app through Archestra's built-in MCP tools. Tool calls use the access of the account authenticated to Archestra. Tool names start with \`archestra__\`; the reference uses their short names.

<span id="access"></span>

## Give an Agent These Tools

New agents start with some built-in tools already assigned; the initial selection depends on enabled features. You can add or remove tools later on the agent's **Tools, Skills & Knowledge** tab.

Use **Manual** to assign tools explicitly, or **All** with exclusions. See [Choose What the Agent Can Use](/docs/agents#choose-what-the-agent-can-use) for how these modes work. For gateways, change **Tools & Knowledge** under **Settings**; see [Choose Its Tools](/docs/mcp/gateway#choose-its-tools).

## Permissions

Assigning a tool does not grant access to the resources it manages. Each tool entry lists the RBAC permission and any additional access requirements checked for the authenticated account.

- **RBAC permission:** links to the [Permissions reference](/docs/reference/permissions). \`None\` means no additional RBAC permission; the tool still enforces its own access checks.
- **Granted per item:** requires access to the specific agent, app, or other resource. See [Granular Access Control](/docs/admin/access-control#granular-access-control).
- **Additional requirements:** notes in the tool entry cover restrictions such as ownership or an acting user. [Guardrails](/docs/agents/guardrails) policies also apply to tool calls.

## Tools Reference

${referenceSections.join("\n")}`;
}

function generateMarkdownContent(): string {
  const newBody = linkPermissionMentions(generateMarkdownBody());
  return `${generateFrontmatter()}${newBody}`;
}

const toolPageGroups: Record<string, { slug: string; title: string }> = {
  Identity: {
    slug: "getting-started",
    title: "Identity, Chat, and Tool Discovery",
  },
  Chat: {
    slug: "getting-started",
    title: "Identity, Chat, and Tool Discovery",
  },
  "Tool Discovery": {
    slug: "getting-started",
    title: "Identity, Chat, and Tool Discovery",
  },
  Skills: {
    slug: "skills-and-files",
    title: "Skills, Plugins, Files, and Sandbox",
  },
  Plugins: {
    slug: "skills-and-files",
    title: "Skills, Plugins, Files, and Sandbox",
  },
  Files: {
    slug: "skills-and-files",
    title: "Skills, Plugins, Files, and Sandbox",
  },
  "Code Sandbox": {
    slug: "skills-and-files",
    title: "Skills, Plugins, Files, and Sandbox",
  },
  Apps: { slug: "apps-and-projects", title: "Apps and Projects" },
  Projects: { slug: "apps-and-projects", title: "Apps and Projects" },
  "Agent Runtime": { slug: "agents", title: "Agents and Runtime" },
  Agents: { slug: "agents", title: "Agents and Runtime" },
  "Knowledge Management": {
    slug: "knowledge-and-mcp",
    title: "Knowledge and MCP",
  },
  "MCP Servers": { slug: "knowledge-and-mcp", title: "Knowledge and MCP" },
  "MCP Gateways": { slug: "knowledge-and-mcp", title: "Knowledge and MCP" },
  "Tool Assignment": { slug: "knowledge-and-mcp", title: "Knowledge and MCP" },
  Guardrails: { slug: "guardrails", title: "Guardrails" },
  "Settings and Members": { slug: "organization", title: "Organization" },
  Logs: { slug: "organization", title: "Organization" },
  Teams: { slug: "organization", title: "Organization" },
  Permissions: { slug: "organization", title: "Organization" },
  "Models and Keys": { slug: "llm", title: "LLM Models, Keys, and Limits" },
  Limits: { slug: "llm", title: "LLM Models, Keys, and Limits" },
  Usage: { slug: "usage", title: "Usage" },
};

function splitToolReference(markdown: string): {
  index: string;
  pages: Record<string, string>;
} {
  const marker = "## Tools Reference\n\n";
  const splitAt = markdown.indexOf(marker);
  if (splitAt === -1)
    throw new Error("Generated MCP reference has no Tools Reference section");
  const intro = markdown.slice(0, splitAt);
  const reference = markdown.slice(splitAt + marker.length);
  const sections = reference.split(/(?=^### )/m).filter(Boolean);
  const pages = new Map<string, { title: string; sections: string[] }>();
  const groups: { heading: string; slug: string; tools: string[] }[] = [];
  const toolDestination = new Map<string, string>();

  for (const section of sections) {
    const heading = section.match(/^### ([^\n]+)/)?.[1];
    if (!heading || !toolPageGroups[heading])
      throw new Error(`Unmapped MCP tool group: ${heading}`);
    const { slug, title } = toolPageGroups[heading];
    const page = pages.get(slug) ?? { title, sections: [] };
    page.sections.push(section.trim());
    pages.set(slug, page);
    const tools = [...section.matchAll(/^#### ([a-z0-9_]+)$/gm)].map(
      (match) => match[1],
    );
    groups.push({ heading, slug, tools });
    for (const tool of tools) toolDestination.set(tool, slug);
  }

  const toolUrl = (tool: string) =>
    `/docs/reference/archestra-mcp-server/${toolDestination.get(tool)}#${tool}`;
  const linkedIntro = intro.replace(
    /\]\(#([a-z0-9_]+)\)/g,
    (match, tool: string) =>
      toolDestination.has(tool) ? `](${toolUrl(tool)})` : match,
  );
  const indexSections = groups.map(({ heading, slug, tools }) => {
    const groupAnchor = heading
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/-$/, "");
    return `<span id="${groupAnchor}"></span>\n\n**[${heading}](/docs/reference/archestra-mcp-server/${slug})**\n\n${tools.map((tool) => `- <span id="${tool}"></span>[\`${tool}\`](${toolUrl(tool)})`).join("\n")}`;
  });
  const topicDescriptions: Record<string, string> = {
    "getting-started":
      "Identify the current agent, manage conversation todos, and discover available tools.",
    "skills-and-files":
      "Load and edit skills, publish plugins, work with files, and run commands in the sandbox.",
    "apps-and-projects":
      "Build and publish apps, manage projects, and configure scheduled work.",
    agents:
      "Create and configure agents, start runs, and manage their workspaces.",
    "knowledge-and-mcp":
      "Manage knowledge sources, MCP servers, gateways, and tool assignments.",
    guardrails:
      "Inspect policy decisions, request reviews, and resolve blocked actions.",
    organization:
      "Manage organization settings, members, environments, teams, and permissions, and read logs.",
    llm: "Manage models, provider keys, virtual keys, and model pools, and set usage limits.",
    usage:
      "Read usage and cost reports for teams, agents, models, MCP tools, apps, and skills.",
  };
  const cards = [...pages]
    .map(
      ([slug, { title }]) =>
        `- [${title}](/docs/reference/archestra-mcp-server/${slug}): ${topicDescriptions[slug]}`,
    )
    .join("\n");
  const index = `${linkedIntro}\n## Tools Reference\n\nFind tool inputs, output fields, and access requirements by topic.\n\n:::cards\n${cards}\n:::\n\n<details>\n<summary>Find a tool by name</summary>\n\n${indexSections.join("\n\n")}\n\n</details>`;

  const output: Record<string, string> = {};
  for (const [slug, { title, sections: pageSections }] of pages) {
    // A page that holds one group named like the page would repeat its title
    // as the first heading, so that group's heading is left out. Its name
    // heads the page's rail instead, where the other pages show their groups.
    const repeatedHeading = `### ${title}\n\n`;
    const repeatsTitle =
      pageSections.length === 1 && pageSections[0].startsWith(repeatedHeading);
    const body = repeatsTitle
      ? pageSections[0].slice(repeatedHeading.length)
      : pageSections.join("\n\n");
    const tocTitle = repeatsTitle ? `"${title}"` : "false";
    const content = body
      .replace(
        /^(#{3,5}) /gm,
        (_match, hashes: string) => `${hashes.slice(1)} `,
      )
      .replace(
        /\]\(#code-sandbox\)/g,
        "](/docs/reference/archestra-mcp-server/skills-and-files#code-sandbox)",
      );
    output[slug] =
      `---\ntitle: "${title}"\ndescription: "Archestra MCP Server tools for ${title.toLowerCase()}"\norder: ${[...pages.keys()].indexOf(slug) + 1}\ntocTitle: ${tocTitle}\n---\n\n${DOCS_WRITER_SKILL_COMMENT}\n\n<!-- Auto-generated by pnpm codegen:archestra-mcp-server-docs. Do not edit manually. -->\n\n${content}`;
  }
  return { index, pages: output };
}

/**
 * Fails the build when a tool carrying a group mapping never reached the page.
 * The `Record<ArchestraToolShortName, …>` typing of the taxonomy guarantees
 * every tool is *classified*; only this guarantees every tool is *rendered*,
 * which a conditionally-built source list can silently break.
 */
function assertEveryMappedToolRendered(
  grouped: Map<ArchestraToolGroupId, { shortName: ArchestraToolShortName }[]>,
): void {
  const rendered = new Set(
    [...grouped.values()].flat().map((tool) => tool.shortName),
  );

  const missing = Object.keys(ARCHESTRA_TOOL_GROUP_BY_SHORT_NAME).filter(
    (shortName) =>
      !rendered.has(shortName as ArchestraToolShortName) &&
      !isAppRuntimeOnlyArchestraToolShortName(shortName),
  );

  if (missing.length > 0) {
    throw new Error(
      `Tools missing from the generated reference: ${missing.join(", ")}. ` +
        "Every tool in ARCHESTRA_TOOL_GROUP_BY_SHORT_NAME must be documented — " +
        "check that getAllArchestraMcpTools() still returns it unconditionally, " +
        "or add it to APP_RUNTIME_ONLY_ARCHESTRA_TOOL_SHORT_NAMES if it is not " +
        "part of the agent-facing surface.",
    );
  }
}

function truncateDescription(description: string): string {
  let cleaned = description.replace(/\s*IMPORTANT:.*$/s, "").trim();

  const sentenceMatch = cleaned.match(/^(.*?\.)(?:\s|$)/);
  if (sentenceMatch) {
    cleaned = sentenceMatch[1];
  }

  if (cleaned.length > 200) {
    cleaned = `${cleaned.slice(0, 197)}...`;
  }

  return cleaned;
}

/**
 * Makes text safe for a Markdown table cell: escapes `|`, and turns `<` and `>` outside inline
 * code into entities, so a placeholder such as `role:<roleId>` is not parsed as an HTML tag.
 */
export function escapeTableCell(text: string): string {
  return text
    .replace(/\|/g, "\\|")
    .split(/(`[^`]*`)/)
    .map((part, index) =>
      index % 2 ? part : part.replace(/</g, "&lt;").replace(/>/g, "&gt;"),
    )
    .join("");
}

export function formatToolPermission(
  toolShortName: ArchestraToolShortName,
): ToolPermissionDisplay {
  const permission = TOOL_PERMISSIONS[toolShortName];
  if (!permission) {
    return "None";
  }

  // No role holds this action: it is granted on the individual item.
  const resource = roleActionResourceFor(permission.resource);
  if (!allAvailableActions[resource]?.includes(permission.action as never)) {
    const item = perItemNoun(resource);
    return `\`${permission.action}\` on the ${item} (granted per item)`;
  }
  return `\`${permission.resource}:${permission.action}\``;
}

// === Input schema rendering ===

interface JsonSchema {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  required?: string[];
  description?: string;
  enum?: string[];
  const?: string | number | boolean;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
}

function renderToolSchemas(params: {
  toolName: ArchestraToolShortName;
  requiredPermission: ToolPermissionDisplay;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
  accessNote?: string;
  availabilityNote?: string;
}): string | null {
  const {
    toolName,
    requiredPermission,
    inputSchema,
    outputSchema,
    accessNote,
    availabilityNote,
  } = params;
  let md = `#### ${toolName}\n\n`;
  md += `Required RBAC permission: ${requiredPermission}\n\n`;
  if (availabilityNote) {
    md += `Availability: ${availabilityNote}\n\n`;
  }
  if (accessNote) {
    md += `Additional access requirement: ${accessNote}\n\n`;
  }

  const inputRows = renderSchemaRows(inputSchema);
  if (inputRows.length === 0) {
    md += "This tool takes no arguments.\n\n";
  } else {
    md += "##### Input\n\n";
    md += "| Parameter | Type | Required | Description |\n";
    md += "|-----------|------|----------|-------------|\n";
    for (const row of inputRows) {
      md += `| ${row.name} | ${row.type} | ${row.required} | ${escapeTableCell(row.description)} |\n`;
    }
    md += "\n";
  }

  if (outputSchema) {
    const outputRows = renderSchemaRows(outputSchema);
    if (outputRows.length === 0) {
      md +=
        "##### Output\n\nThis tool returns structured output with no documented fields.\n";
    } else {
      md += "##### Output\n\n";
      md += "| Field | Type | Required | Description |\n";
      md += "|-------|------|----------|-------------|\n";
      for (const row of outputRows) {
        md += `| ${row.name} | ${row.type} | ${row.required} | ${escapeTableCell(row.description)} |\n`;
      }
    }
  }

  return md;
}

export function renderSchemaRows(
  schema: JsonSchema,
  rootPrefix = "",
): { name: string; type: string; required: string; description: string }[] {
  const objectSchema = getObjectSchema(schema);
  if (objectSchema?.properties) {
    return renderProperties(
      objectSchema.properties,
      new Set(objectSchema.required ?? []),
      rootPrefix,
    );
  }

  const arraySchema = getArraySchema(schema);
  const arrayItemObjectSchema = getObjectSchema(arraySchema?.items);
  if (arrayItemObjectSchema?.properties) {
    return renderProperties(
      arrayItemObjectSchema.properties,
      new Set(arrayItemObjectSchema.required ?? []),
      rootPrefix ? `${rootPrefix}[]` : "[]",
    );
  }

  return [];
}

function renderProperties(
  properties: Record<string, JsonSchema>,
  requiredSet: Set<string>,
  prefix = "",
): { name: string; type: string; required: string; description: string }[] {
  const rows: {
    name: string;
    type: string;
    required: string;
    description: string;
  }[] = [];

  for (const [key, prop] of Object.entries(properties)) {
    const qualifiedName = prefix ? `${prefix}.${key}` : key;
    const isRequired = requiredSet.has(key);
    const typeStr = formatType(prop);
    const desc = prop.description ?? "";

    rows.push({
      name: `\`${qualifiedName}\``,
      type: `\`${typeStr}\``,
      required: isRequired ? "Yes" : "No",
      description: desc,
    });

    // Recurse into nested object properties
    const nestedObjectVariants = getObjectUnionVariants(prop);
    const nestedObjectSchema = getObjectSchema(prop);
    if (nestedObjectVariants) {
      rows.push(
        ...renderUnionObjectProperties(nestedObjectVariants, qualifiedName),
      );
    } else if (nestedObjectSchema?.properties) {
      const nestedRequired = new Set(nestedObjectSchema.required ?? []);
      rows.push(
        ...renderProperties(
          nestedObjectSchema.properties,
          nestedRequired,
          qualifiedName,
        ),
      );
    }

    // Recurse into array item properties
    const arraySchema = getArraySchema(prop);
    const itemObjectVariants = getObjectUnionVariants(arraySchema?.items);
    const itemObjectSchema = getObjectSchema(arraySchema?.items);
    if (itemObjectVariants) {
      rows.push(
        ...renderUnionObjectProperties(
          itemObjectVariants,
          `${qualifiedName}[]`,
        ),
      );
    } else if (itemObjectSchema?.properties) {
      const itemRequired = new Set(itemObjectSchema.required ?? []);
      rows.push(
        ...renderProperties(
          itemObjectSchema.properties,
          itemRequired,
          `${qualifiedName}[]`,
        ),
      );
    }
  }

  return rows;
}

function renderUnionObjectProperties(
  variants: JsonSchema[],
  prefix: string,
): { name: string; type: string; required: string; description: string }[] {
  const keys = new Map<
    string,
    Array<{ schema: JsonSchema; required: boolean; variant: JsonSchema }>
  >();
  for (const variant of variants) {
    const required = new Set(variant.required ?? []);
    for (const [key, schema] of Object.entries(variant.properties ?? {})) {
      const entries = keys.get(key) ?? [];
      entries.push({ schema, required: required.has(key), variant });
      keys.set(key, entries);
    }
  }

  return Array.from(keys.entries()).map(([key, entries]) => {
    const types = Array.from(
      new Set(entries.map(({ schema }) => formatType(schema))),
    );
    const requiredEverywhere =
      entries.length === variants.length &&
      entries.every(({ required }) => required);
    const variantConditions = entries
      .filter(({ required }) => required)
      .map(({ variant }) => formatVariantCondition(variant))
      .filter((value): value is string => value !== null);
    const descriptions = Array.from(
      new Set(entries.map(({ schema }) => schema.description).filter(Boolean)),
    );
    const isDiscriminator = entries.every(
      ({ schema }) => schema.const !== undefined,
    );
    const description = isDiscriminator
      ? entries
          .filter(({ schema }) => schema.description)
          .map(
            ({ schema }) =>
              `${JSON.stringify(schema.const)}: ${schema.description}`,
          )
          .join(" ")
      : descriptions.length <= 1
        ? (descriptions[0] ?? "")
        : Array.from(
            new Set(
              entries.flatMap(({ schema, variant }) => {
                if (!schema.description) return [];
                const condition = formatVariantCondition(variant);
                return [
                  condition
                    ? `When ${condition}: ${schema.description}`
                    : schema.description,
                ];
              }),
            ),
          ).join(" ");

    return {
      name: `\`${prefix}.${key}\``,
      type: `\`${types.join(" \\| ")}\``,
      required: requiredEverywhere
        ? "Yes"
        : variantConditions.length > 0
          ? `When ${variantConditions.join(" or ")}`
          : "No",
      description,
    };
  });
}

function formatVariantCondition(variant: JsonSchema): string | null {
  for (const [key, schema] of Object.entries(variant.properties ?? {})) {
    if (schema.const !== undefined) {
      return `\`${key}=${JSON.stringify(schema.const)}\``;
    }
  }
  return null;
}

export function formatType(schema: JsonSchema): string {
  if (schema.const !== undefined) {
    return JSON.stringify(schema.const);
  }
  if (schema.enum) {
    return schema.enum.map((v) => `"${v}"`).join(" \\| ");
  }

  const variants = getUnionVariants(schema);
  if (variants) {
    if (variants.every((variant) => variant.type === "object")) {
      return "object";
    }
    return variants.map(formatType).join(" \\| ");
  }

  if (schema.type === "array") {
    if (schema.items) {
      if (getObjectSchema(schema.items)) {
        return "object[]";
      }
      return `${schema.items.type ?? "any"}[]`;
    }
    return "array";
  }

  return typeof schema.type === "string" ? schema.type : "any";
}

function getObjectUnionVariants(schema?: JsonSchema): JsonSchema[] | undefined {
  if (!schema) return undefined;
  const variants = getUnionVariants(schema)?.filter(
    (variant) => variant.type === "object" && variant.properties,
  );
  return variants && variants.length > 1 ? variants : undefined;
}

function getObjectSchema(schema?: JsonSchema): JsonSchema | undefined {
  if (!schema) {
    return undefined;
  }

  if (schema.type === "object" && schema.properties) {
    return schema;
  }

  return getUnionVariants(schema)?.find(
    (variant) => variant.type === "object" && variant.properties,
  );
}

function getArraySchema(schema: JsonSchema): JsonSchema | undefined {
  if (schema.type === "array") {
    return schema;
  }
  return getUnionVariants(schema)?.find((variant) => variant.type === "array");
}

function getUnionVariants(schema: JsonSchema): JsonSchema[] | undefined {
  const variants = schema.anyOf ?? schema.oneOf;
  if (variants && variants.length > 0) {
    return variants;
  }
  return Array.isArray(schema.type)
    ? schema.type.map((type) => ({ ...schema, type }))
    : undefined;
}

// A function, not a constant: this script runs while the module loads.
function perItemNoun(resource: Resource): string {
  switch (resource) {
    case "mcpGateway":
      return "MCP gateway";
    case "mcpRegistry":
      return "MCP registry entry";
    default:
      return resourceLabels[resource].toLowerCase().replace(/s$/, "");
  }
}

/**
 * Link every inline-code `resource:action` permission to its row on the
 * Permissions reference, as `.github/scripts/check-docs-permission-links.py`
 * requires of every docs page.
 */
function linkPermissionMentions(markdown: string): string {
  return markdown.replace(
    /(?<!\[)`([A-Za-z]+):([a-z-]+)`(?!\]\()/g,
    (mention, resource: string, action: string) =>
      (allAvailableActions as Record<string, readonly string[]>)[
        resource
      ]?.includes(action)
        ? `[${mention}](/docs/reference/permissions#${resource}:${action})`
        : mention,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  generateArchestraMcpServerDocs().catch((error) => {
    logger.error({ error }, "Error generating documentation");
    process.exit(1);
  });
}
