import { randomUUID } from "node:crypto";
import {
  buildFullToolName,
  catalogToolPrefix,
  isBuiltInCatalogId,
  parseFullToolName,
  TimeInMs,
} from "@archestra/shared";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import { hasAnyAgentTypeAdminPermission, userHasPermission } from "@/auth";
import { type AllowedCacheKey, CacheKey } from "@/cache-manager";
import logger from "@/logging";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import McpCatalogTeamModel from "@/models/mcp-catalog-team";
import OpenAppaGithubSyncModel from "@/models/openappa-github-sync";
import ToolModel from "@/models/tool";
import UserModel from "@/models/user";
import {
  catalogToolPrefixes,
  openappaBatteriesService,
} from "@/openappa/batteries";
import { ENVIRONMENT_POLICY_FILE } from "@/openappa/environment-folders";
import {
  namespacesOf,
  reachedBy,
  serverAliases,
} from "@/openappa/environment-identities";
import {
  DEFAULT_ENVIRONMENT_KEY,
  environmentKey,
} from "@/openappa/environment-key";
import {
  asRecord,
  governsServerTool,
  includedFileErrors,
  includesServerRules,
  includesServerRulesFolder,
  isPolicyChangeBranch,
  isServerRulesBranch,
  isServerRulesNamespace,
  parsePolicyToml,
  repositoryIncludePaths,
  requesterOf,
  SELF_SERVICE_INCLUDE_BRANCH,
  serverRulesBranch,
  serverRulesFolderOf,
  serverRulesInclude,
  serverRulesNamespace,
  serverRulesPath,
  withRequester,
  withServerRulesFolderIncluded,
} from "@/openappa/policy-text";
import {
  plannedServerFilesMove,
  type ServerFileKeptReason,
} from "@/openappa/server-files-move";
import {
  defaultEnvironmentName,
  guardrailsPolicyService,
  levelAccess,
} from "@/services/guardrails-policy";
import { policyDiff } from "@/services/guardrails-policy-proposal";
import {
  checkFolderWrite,
  type FolderEdit,
  openFolderPull,
  openGithubPullFrom,
  planFolderWrite,
} from "@/services/openappa-environment-folder-writes";
import {
  environmentPlaces,
  keptReasonText,
  repositoryValidations,
  ruleFilePath,
  serverFilesState,
  type ValidationsOutcome,
  validationsMoveEdits,
  validationsMoveLines,
  validationsOutcome,
} from "@/services/openappa-environments-move";
import {
  githubFetch,
  githubJson,
  githubPolicyChangeErrors,
} from "@/services/openappa-github";
import {
  openappaRepositoryIncludes,
  repositoryPath,
  resolveOpenAppaGithubAccess,
} from "@/services/openappa-github-access";
import {
  autoMergeActive,
  checkAppaPullRequestsSoon,
  checkIntegrationId,
  environmentLabels,
  getAppaSelfService,
  heldMergeReason,
  listedNames,
  mergeReadiness,
  mergeReadyPullRequestsSoon,
  mergeRefusalOf,
  ownersAsNamedFor,
  POLICY_CHECK_NAME,
  RETRY_REFUSED_MERGE,
  ownersNotEditable,
  rulesFileRefusal,
  rulesFileServers,
  getAppaGithubSync,
  selfServiceActive,
  syncAppaGithubPolicy,
} from "@/services/openappa-github-sync";
import { withOpenAppaLease } from "@/services/openappa-leases";
import { ResourcePermissions } from "@/services/resource-permissions";
import { ApiError } from "@/types";

/**
 * An MCP server's own Guardrails rules, kept in its file in the Git sync
 * repository. The policy's own folder is the built-in environment's: a
 * server there keeps its rules in `mcp/<tool prefix>.toml` beside
 * `appa.toml` (by default), which includes it through `mcp/*.toml`, and its
 * changes go to that file. Every other environment follows that policy and
 * has a folder of its own: a server there keeps its rules in
 * `environments/<name>/mcp/<tool prefix>.toml`, which that environment's
 * `appa.toml` includes. For such a server the file beside the policy rules
 * it until its rules move: read-only from there, it is copied into the
 * environment's folder with the first change to the server's rules, and
 * leaves once no environment's server of its name follows it and the
 * built-in environment has none.
 *
 * Archestra decides only who may propose a change: whoever may edit the
 * server in the MCP registry, by the same rule as the registry's own edit.
 * Every change is a pull request (a merge request on GitLab) on the policy
 * repository; whether and when it applies is the repository's review to
 * decide, and Git sync applies it once merged. Nothing is stored here.
 */

type Caller = { organizationId: string; userId: string };

/** A server's rules file as one member may open it. */
type ServerRulesFile = {
  path: string;
  /**
   * The servers it governs that the member may open, by name, each with its
   * environment (null is the built-in environment); one the member may change
   * the rules of first.
   */
  servers: { id: string; name: string; environmentId: string | null }[];
  canEdit: boolean;
};

/**
 * What a caller reads about one server's rules: its environment's file for
 * it, or the one `path` names among its files.
 */
export async function getServerRules(
  params: Caller & { catalogId: string; path?: string },
) {
  const [root, source] = await Promise.all([
    guardrailsPolicyService.get(params.organizationId),
    OpenAppaGithubSyncModel.find(params.organizationId),
  ]);
  const server = await serverFor(params, source);
  // Off, there is nothing to read: the file is part of the policy alone,
  // and the registry shows no action. The Keeper passes the reason on.
  if (source?.interval && source.repo && !selfServiceActive(source))
    throw new ApiError(409, SELF_SERVICE_OFF);
  const folder = serverRulesFolderOf(source);
  const { environment } = server;
  // An environment's file applies once its level folds it in; a write
  // into the folder adds the include. A file beside the policy, once the
  // policy folds it in.
  const included =
    server.kind === "environment"
      ? includesServerRules(
          environment.level,
          serverRulesPath(folder, server.namespace),
        )
      : includesServerRules(root.content, server.path);
  const accepted = await acceptedFile({
    organizationId: params.organizationId,
    path: server.path,
  });
  // Every rule for this server's tools, wherever the policy keeps it, in
  // the order the environment reads them: its own level, the policy itself,
  // the files its level includes, then those the policy includes.
  // Rules reach the server under each name bound to it: its tool prefix, and
  // one an alias binds it under since it was renamed.
  const names = await ruleNamesOf({
    organizationId: params.organizationId,
    root: root.content,
    server,
  });
  const rules = await serverRulesAcross({
    organizationId: params.organizationId,
    root: root.content,
    rootPath: source?.path ?? "appa.toml",
    level: environment.folder
      ? {
          folder: environment.folder,
          text: environment.level,
          exists: environment.exists,
        }
      : null,
    prefixes: names,
  });
  // The root's file for this server, which its first change moves into the
  // environment's folder.
  const movesFrom =
    server.kind === "environment" && accepted === null && server.rootFile
      ? server.rootFile
      : null;
  const rootText = movesFrom
    ? await acceptedFile({
        organizationId: params.organizationId,
        path: movesFrom.path,
      })
    : null;
  return {
    mcpServer: {
      id: server.id,
      name: server.name,
      toolPrefix: server.prefix,
    },
    canEdit: server.canEdit,
    ...(server.canEdit ? {} : { reason: await server.refusal("the user") }),
    path: server.path,
    // What this file's rules name a tool by, and which servers they reach.
    namespace: server.namespace,
    reaches: server.reaches,
    environment: environment.name,
    files: server.files,
    sharedWith: server.sharedWith,
    hiddenCopies: server.hiddenCopies,
    included,
    content: accepted,
    // A server without a file of its own yet starts from the file beside
    // the policy for it, which the change moves, or from one that names
    // every tool.
    ...(accepted === null
      ? rootText !== null && movesFrom
        ? { starter: rootText, movesFrom: movesFrom.path }
        : {
            starter: starterServerRules({
              server,
              root: root.content,
              include: serverRulesInclude(folder),
              defaultName: server.defaultName,
            }),
          }
      : {}),
    repository: repositoryView(source),
    tools: server.tools,
    // The policy's own rules for these tools come before the files.
    rootRules: rootToolRules(root.content)
      .filter((rule) => names.some((name) => governsServerTool(name, rule)))
      .map((rule) => rule.name),
    rules,
    organizationHelpers: organizationHelpers(root.content),
    instruction: !repositoryView(source)
      ? "Git sync is not set up, so server rules cannot be proposed. Tell the user an administrator sets it up under Settings → Guardrails."
      : !server.canEdit
        ? server.readOnly
          ? `${await server.refusal("the user")}${sharedSentence(server)}${filesSentence(server)}`
          : `The user may read these rules but not propose a change: that takes edit access to ${server.needs(unseenServers("the user"))} in the MCP registry.${sharedSentence(server)}${filesSentence(server)}`
        : `${
            accepted === null
              ? movesFrom && rootText !== null
                ? `${server.name}'s rules in ${environment.name} are still in \`${movesFrom.path}\`, a file of ${server.defaultName}'s policy, which every other environment follows. \`starter\` is that file: the first change writes it whole, with the user's edit, into \`${server.path}\`, ${environment.name}'s own file, in one pull request, and copies it unchanged into the other environments whose ${server.name} the user may change. \`${movesFrom.path}\` leaves once every environment with a server of this name holds its rules and ${server.defaultName} has no server of this name; until then the preview says why it stays. Write the whole file from \`starter\`, preview it with preview_guardrails_server_rules_change, say what it does, then call propose_guardrails_server_rules_change: the user approves that call before it runs.`
                : `This server has no rules file in ${environment.name} yet${rules.length > 0 ? "; `rules` lists the rules other files of the policy keep for its tools, which stay where they are" : ""}. Start from \`starter\`, which lists every tool with the policy's defaults; write the whole file, preview it with preview_guardrails_server_rules_change, say what it does, then call propose_guardrails_server_rules_change: the user approves that call before it runs.`
              : "`rules` lists every rule for this server's tools across the policy, with the file each comes from; only the file at `path` is changed here. To change it, write the whole file, preview it with preview_guardrails_server_rules_change, say what it does, then call propose_guardrails_server_rules_change: the user approves that call before it runs."
          }${sharedSentence(server)}${filesSentence(server)}`,
    expectedCommit: source?.sourceCommit ?? null,
  };
}

/** What the Keeper is told about the server's other rules files, if any. */
function filesSentence(server: {
  name: string;
  path: string;
  namespace: string;
  environment: { name: string };
  defaultName: string;
  files: ReadonlyArray<{
    kind: RulesFile["kind"];
    path: string;
    namespace: string;
  }>;
}): string {
  const others = server.files.filter((file) => file.path !== server.path);
  if (others.length === 0) return "";
  const named = others.map(
    (file) =>
      ({
        environment: `\`${file.path}\` is ${server.environment.name}'s own file for this server, where its changes go`,
        root: `\`${file.path}\`, a file of ${server.defaultName}'s policy, holds rules every environment's server of this name follows until they move: it is read-only here, and the first change to ${server.environment.name}'s own file takes its rules along`,
        alias: `\`${file.path}\` holds rules under the earlier name ${file.namespace}, which the policy still binds to this server in every environment, written as \`${file.namespace}__<tool>\``,
      })[file.kind],
  );
  return ` This server has ${others.length === 1 ? "another rules file" : "other rules files"} (\`files\`): ${named.join("; ")}. Rules in \`${server.path}\` are written as \`${server.namespace}__<tool>\`. To read another file, pass its \`path\`.`;
}

/** The most tools the starter file lists one by one. */
const STARTER_TOOLS = 60;

/**
 * The first version of a server's rules file: every tool named, with no
 * rule, so the first proposal decides about each one on purpose. A tool the
 * file writes no rule for keeps the policy's own defaults.
 */
function starterServerRules(params: {
  server: {
    name: string;
    kind: RulesFile["kind"];
    namespace: string;
    environment: { name: string };
    tools: string[];
  };
  root: string;
  /** The include entry that folds the file in, from the folder of the policy that includes it. */
  include: string;
  /** The built-in environment's name. */
  defaultName: string;
}): string {
  const { server, root, include, defaultName } = params;
  const governed = new Set(
    rootToolRules(root)
      .filter((rule) => governsServerTool(server.namespace, rule))
      .map((rule) => rule.name),
  );
  const own = server.kind === "environment";
  const lines = [
    server.kind === "alias"
      ? `# Guardrails rules for the MCP server ${server.name} (tools ${server.namespace}__*),`
      : `# Guardrails rules for the MCP server ${server.name} in ${server.environment.name} (tools ${server.namespace}__*),`,
    "# kept by the people who may edit the server in the MCP registry.",
    own
      ? `# ${server.environment.name}'s appa.toml includes this file through ${include}.`
      : `# appa.toml, ${defaultName}'s policy, includes this file through ${include}.`,
    own
      ? `# A rule ${server.environment.name}'s appa.toml or ${defaultName}'s policy keeps for the same tool wins over one written here.`
      : "# A rule appa.toml keeps for the same tool wins over one written here.",
    ...(own
      ? []
      : [
          "# Every other environment follows this policy: a server of this name there",
          "# follows these rules too, until it has a rules file of its own.",
        ]),
    "",
    "[policy]",
    "version = 2",
    "",
    "# Each tool of the server. A tool with no rule here keeps the policy's",
    "# defaults. Write a rule for one by uncommenting its entry; a rule for",
    `# "${server.namespace}__*" covers every tool this file names no rule for,`,
    "# including tools the server gains later.",
  ];
  for (const tool of server.tools.slice(0, STARTER_TOOLS)) {
    lines.push(
      "",
      governed.has(tool)
        ? `# ${tool}: ${own ? `${defaultName}'s policy` : "appa.toml"} keeps its own rule for this tool, which wins.`
        : `# ${tool}`,
      "# [[policy.tool]]",
      `# name = ${JSON.stringify(tool)}`,
      "# requires = {}",
      "# delta = {}",
    );
  }
  if (server.tools.length > STARTER_TOOLS)
    lines.push(
      "",
      `# ... and ${server.tools.length - STARTER_TOOLS} more tools, all ${server.namespace}__*.`,
    );
  return `${lines.join("\n")}\n`;
}

/** Check a proposed file for one server; saves and opens nothing. */
export async function previewServerRulesChange(
  params: Caller & {
    catalogId: string;
    /** One of the server's rules files; its environment's unless given. */
    path?: string;
    content: string;
    expectedCommit: string;
  },
) {
  const change = await checkedChange(params);
  const autoMerge = autoMergeActive(change.source);
  const moved =
    change.kind === "environment" && change.moved
      ? ` Say too that the pull request moves the rules out of ${change.moved.from}${change.moved.removed ? ", which leaves" : ", which stays: name the environments the warnings say still follow it"}.${change.validations ? ` Say in one more sentence what \`validations\` tells: which of ${change.server.defaultName}'s validations it copies into which environments' own folders (\`copied\`), which it removes from ${change.server.defaultName}'s (\`removed\`), and which stay and why (\`kept\`, or \`notCopied\`).` : ""}`
      : "";
  return {
    stage: "preview" as const,
    // A server's rules always change through a pull request.
    delivery: "pull_request" as const,
    ...change.view,
    // The person approves the proposing call itself, in the chat, with this
    // preview's diff in front of them. Under auto-merge that approval is the
    // only one: the pull request then merges once its check passes, which
    // judges both the file and its requester.
    autoMerge,
    instruction: !change.view.valid
      ? "Fix the errors and preview again."
      : `If this is the change the user asked for, say in one or two sentences what it does to agents, then call propose_guardrails_server_rules_change now with the same content and expectedCommit and a plain summary.${moved} The user is shown this preview's diff and asked to approve that call before it runs, so do not ask them in text as well, and do not repeat the file. ${autoMerge ? "Auto-merge is on: once approved, the pull request merges by itself when its checks pass." : "Once approved, the pull request opens for the user to merge."}`,
  };
}

/** Open a pull request with one server's proposed file. */
export async function proposeServerRulesChange(
  params: Caller & {
    catalogId: string;
    /** One of the server's rules files; its environment's unless given. */
    path?: string;
    content: string;
    expectedCommit: string;
    summary: string;
  },
) {
  const change = await checkedChange(params);
  if (!change.view.valid)
    throw new ApiError(400, change.view.errors.join("\n"));
  const requester = await UserModel.getById(params.userId);
  const requested = `Requested in ${archestraMcpBranding.appName} by ${requester?.name ?? "a user"}${requester?.email ? ` (${requester.email})` : ""}, ${await requesterBasis({ ...params, servers: [change.server] })}.`;
  const head = serverRulesBranch(
    change.server.prefix,
    randomUUID().slice(0, 8),
  );
  let opened: { number: number; url: string };
  if (change.kind === "environment") {
    // A move with no edit still changes the repository: the file moves.
    if (change.write.files.length === 0)
      throw new ApiError(400, "The proposed rules have no changes");
    const title = `Guardrails rules for ${change.server.name} in ${change.server.environment.name}`;
    const pull = await openFolderPull({
      organizationId: params.organizationId,
      source: change.source,
      write: change.write,
      title,
      // The commit names the person who asked, in a trailer GitHub's
      // signature for the App covers: the policy check reads it from there.
      message: requester ? withRequester(title, requester.email) : title,
      body: [
        params.summary.trim(),
        "",
        requested,
        environmentChangeSentence(change),
        ...(change.view.warnings.length > 0
          ? ["", ...change.view.warnings.map((warning) => `- ${warning}`)]
          : []),
        // After the notes: a list of validations right under them would
        // read as more of the notes.
        ...(change.validations
          ? [
              "",
              ...validationsMoveLines(
                change.validations,
                change.server.defaultName,
              ),
            ]
          : []),
      ].join("\n"),
      head,
    });
    opened = { number: pull.number, url: pull.url };
  } else {
    if (!change.rootChanged && change.view.before === params.content)
      throw new ApiError(400, "The proposed rules have no changes");
    const title = `Guardrails rules for ${change.server.name}`;
    const body = [
      params.summary.trim(),
      "",
      requested,
      `This changes \`${change.server.path}\`${change.rootChanged ? `, and adds \`${change.include}\` to \`${change.source.path}\`'s include list, so every MCP server's own rules file applies from then on` : ""}. It applies once merged and pulled by Git sync.`,
    ].join("\n");
    const files = [
      {
        path: repositoryPath(change.source, change.server.path),
        content: params.content,
      },
      ...(change.rootChanged
        ? [{ path: change.source.path, content: change.rootAfter }]
        : []),
    ];
    // The commit names the person who asked, in a trailer GitHub's signature
    // for the App covers: the policy check reads it from there.
    opened = await openGithubPull({
      ...change,
      title,
      message: requester ? withRequester(title, requester.email) : title,
      body,
      files,
      head,
    });
  }
  // Under auto-merge it is checked and merged now, not at the next minute's
  // round of checks.
  if (autoMergeActive(change.source))
    void checkAppaPullRequestsSoon(params.organizationId);
  return {
    stage: "proposed" as const,
    delivery: "pull_request" as const,
    ...opened,
    repo: change.source.repo,
    ...change.view,
    autoMerge: autoMergeActive(change.source),
    instruction: autoMergeActive(change.source)
      ? `Give the user the link. The pull request merges by itself once its ${POLICY_CHECK_NAME} check and the repository's other checks pass; nobody needs to merge it, and Git sync then applies it. Follow it now: call get_guardrails_server_rules_change_status with this number and wait=true; on each later call also pass the phase the last call returned as since. Tell the user each change in one short sentence, and keep calling until done is true. Then say whether the rules are active, or what went wrong and what to do.`
      : `Give the user the link. Once its ${POLICY_CHECK_NAME} check passes, the user merges it on GitHub themselves, or anyone with write access to the repository does; no other approval is needed. Git sync then applies it. Check its state with get_guardrails_server_rules_change_status.`,
  };
}

/**
 * Check attaching or detaching one bundled battery for one MCP server, and
 * for more servers in the same change when `others` names them: the policy
 * file's diff, validated as Git sync will compose it after the merge. It
 * takes edit access in the MCP registry to every server named, as their
 * rules do, not a Guardrails permission. This saves and opens nothing.
 */
export async function previewServerBatteryChange(
  params: Caller & ServerBatteryChange,
) {
  const change =
    params.connection === "own"
      ? await checkedConnectionChange(params)
      : await checkedBatteryChange(params);
  const autoMerge = autoMergeActive(change.source);
  return {
    stage: "preview" as const,
    delivery: "pull_request" as const,
    ...change.view,
    autoMerge,
    instruction: !change.view.valid
      ? "The change does not validate; tell the user why, from errors, and stop."
      : `If this is the change the user asked for, say in one sentence what it does to agents, then call propose_guardrails_server_rules_change now with the same battery and expectedCommit and a plain summary. The user is shown this preview's diff and asked to approve that call before it runs, so do not ask them in text as well. ${autoMerge ? "Auto-merge is on: once approved, the pull request merges by itself when its checks pass." : "Once approved, the pull request opens for the user to merge."}`,
  };
}

/**
 * Open one pull request that attaches or detaches one battery for one MCP
 * server, and for the other servers the change names.
 */
export async function proposeServerBatteryChange(
  params: Caller & ServerBatteryChange & { summary: string },
) {
  if (params.connection === "own") return proposeConnectionChange(params);
  const change = await checkedBatteryChange(params);
  if (!change.view.valid)
    throw new ApiError(400, change.view.errors.join("\n"));
  const requester = await UserModel.getById(params.userId);
  const [first] = change.servers;
  const names = listedNames(change.servers.map(({ server }) => server.name));
  const title =
    change.servers.length > 1
      ? `Change which servers the ${params.battery} battery governs`
      : `${first.change === "attach" ? "Attach" : "Detach"} the ${params.battery} battery ${first.change === "attach" ? "to" : "from"} ${first.server.name}`;
  const body = [
    params.summary.trim(),
    "",
    `Requested in ${archestraMcpBranding.appName} by ${requester?.name ?? "a user"}${requester?.email ? ` (${requester.email})` : ""}, ${await requesterBasis({ ...params, servers: change.servers.map(({ server }) => server) })}.`,
    `This changes \`${change.source.path}\` only in which batteries govern the tools of ${names}. It applies once merged and pulled by Git sync.`,
  ].join("\n");
  // A server's branch: the policy check holds the change to the servers the
  // requester may edit, every one it touches, and auto-merge takes it as it
  // takes their rules.
  const head = serverRulesBranch(first.server.prefix, randomUUID().slice(0, 8));
  const opened = await openGithubPull({
    source: change.source,
    title,
    message: requester ? withRequester(title, requester.email) : title,
    body,
    files: [{ path: change.source.path, content: change.after }],
    head,
  });
  const autoMerge = autoMergeActive(change.source);
  if (autoMerge) void checkAppaPullRequestsSoon(params.organizationId);
  return {
    stage: "proposed" as const,
    delivery: "pull_request" as const,
    ...opened,
    repo: change.source.repo,
    ...change.view,
    autoMerge,
    instruction: autoMerge
      ? `Give the user the link. The pull request merges by itself once its ${POLICY_CHECK_NAME} check and the repository's other checks pass; nobody needs to merge it, and Git sync then applies it. Follow it now: call get_guardrails_server_rules_change_status with this server's mcpServerId, this number and wait=true; on each later call also pass the phase the last call returned as since. Tell the user each change in one short sentence, and keep calling until done is true. Then say whether the battery is in force, or what went wrong and what to do.`
      : `Give the user the link. Once its ${POLICY_CHECK_NAME} check passes, the user merges it on GitHub themselves, or anyone with write access to the repository does. Git sync then applies it. Check its state with get_guardrails_server_rules_change_status.`,
  };
}

/**
 * Open the pull request that connects a bundled battery for one MCP server
 * in its environment's own policy, or takes it off: see
 * `checkedConnectionChange`.
 */
async function proposeConnectionChange(
  params: Caller & ServerBatteryChange & { summary: string },
) {
  const change = await checkedConnectionChange(params);
  if (!change.view.valid)
    throw new ApiError(400, change.view.errors.join("\n"));
  const requester = await UserModel.getById(params.userId);
  const [{ server }] = change.servers;
  const attach = params.change === "attach";
  const title = `${attach ? "Connect" : "Disconnect"} the ${params.battery} battery ${attach ? "for" : "from"} ${server.name} in ${server.environment.name}`;
  const head = serverRulesBranch(server.prefix, randomUUID().slice(0, 8));
  const opened = await openFolderPull({
    organizationId: params.organizationId,
    source: change.source,
    write: change.write,
    title,
    // The commit names the person who asked, in a trailer GitHub's
    // signature for the App covers: the policy check reads it from there.
    message: requester ? withRequester(title, requester.email) : title,
    body: [
      params.summary.trim(),
      "",
      `Requested in ${archestraMcpBranding.appName} by ${requester?.name ?? "a user"}${requester?.email ? ` (${requester.email})` : ""}, ${await requesterBasis({ ...params, servers: [server] })}.`,
      `This changes \`${change.view.path}\` only in which batteries ${server.environment.name} connects for the tools of ${server.name}. The policy every environment follows is not changed. It applies once merged and pulled by Git sync.`,
    ].join("\n"),
    head,
  });
  const autoMerge = autoMergeActive(change.source);
  if (autoMerge) void checkAppaPullRequestsSoon(params.organizationId);
  return {
    stage: "proposed" as const,
    delivery: "pull_request" as const,
    number: opened.number,
    url: opened.url,
    repo: change.source.repo,
    ...change.view,
    autoMerge,
    instruction: autoMerge
      ? `Give the user the link. The pull request merges by itself once its ${POLICY_CHECK_NAME} check and the repository's other checks pass; nobody needs to merge it, and Git sync then applies it. Follow it now: call get_guardrails_server_rules_change_status with this server's mcpServerId, this number and wait=true; on each later call also pass the phase the last call returned as since. Tell the user each change in one short sentence, and keep calling until done is true. Then say whether the battery is in force, or what went wrong and what to do.`
      : `Give the user the link. Once its ${POLICY_CHECK_NAME} check passes, the user merges it on GitHub themselves, or anyone with write access to the repository does. Git sync then applies it. Check its state with get_guardrails_server_rules_change_status.`,
  };
}

/**
 * The server, its environment's own policy file before and after one bundled
 * battery is connected for it there or taken off, and the check of that
 * file as Git sync will compose it. The battery's entry and the line that
 * binds it are written in the environment's `appa.toml`, never in the
 * policy's own: its servers then read the credentials bound for that
 * environment. It takes edit access to the server in the MCP registry, as
 * its rules do.
 */
async function checkedConnectionChange(params: Caller & ServerBatteryChange) {
  const { organizationId, userId } = params;
  const source = await requireSource(organizationId);
  if (params.others?.length)
    throw new ApiError(
      400,
      "An environment connects a battery for one of its MCP servers in one change. Name one server.",
    );
  const server = await serverFor(params, source);
  if (!server.canEdit)
    throw new ApiError(
      403,
      `You may change ${server.name}'s batteries only if you may edit ${server.needs(unseenServers("you"))} in the MCP registry`,
    );
  const { environment } = server;
  if (environment.key === DEFAULT_ENVIRONMENT_KEY)
    throw new ApiError(
      400,
      `${server.name} is in ${environment.name}, whose batteries are the policy's own. Attach the battery without a connection of its own.`,
    );
  if (source.sourceCommit !== params.expectedCommit)
    throw new ApiError(
      409,
      "The policy repository moved on since it was read. Read the server's rules again.",
    );
  const before = environment.level;
  const after = await openappaBatteriesService.environmentChangeContent({
    organizationId,
    content: before,
    batteryName: params.battery,
    catalogId: server.id,
    change: params.change,
  });
  const write = await planFolderWrite({
    organizationId,
    source,
    edits: [{ kind: "level", key: environment.key, text: after }],
  });
  const checked = await checkFolderWrite({ organizationId, source, write });
  const path =
    [...write.documents.keys()].find((document) =>
      document.endsWith(`/${ENVIRONMENT_POLICY_FILE}`),
    ) ?? `${environment.folder ?? environment.name}/${ENVIRONMENT_POLICY_FILE}`;
  const diff = policyDiff({ before, after, path });
  // A server's editor needs no permission to read the environment's policy:
  // without it they see only the lines the change touches.
  const shown = (await userHasPermission(
    userId,
    organizationId,
    "guardrailsPolicy",
    "read",
  ))
    ? { before, after }
    : changedLinesOnly({ before, after, diff: diff.diff });
  return {
    servers: [{ server, change: params.change }] as const,
    source,
    write,
    view: {
      mcpServer: { id: server.id, name: server.name },
      battery: params.battery,
      change: params.change,
      connection: "own" as const,
      environment: environment.name,
      path,
      before: shown.before,
      after: shown.after,
      ...diff,
      valid: checked.valid,
      errors: checked.errors,
      warnings: [] as string[],
    },
  };
}

type BatteryStep = "attach" | "detach";

type ServerBatteryChange = {
  catalogId: string;
  battery: string;
  change: BatteryStep;
  /**
   * `own`: the server's environment connects the battery for itself, in its
   * own policy, and reads the credentials bound for that environment. The
   * policy's own appa.toml is not changed.
   */
  connection?: "own";
  /** More servers the same pull request attaches the battery to, or detaches it from. */
  others?: { catalogId: string; change: BatteryStep }[];
  expectedCommit: string;
};

/** The servers, the policy file before and after the battery change, and its check. */
async function checkedBatteryChange(params: Caller & ServerBatteryChange) {
  const source = await requireSource(params.organizationId);
  const steps = [
    { catalogId: params.catalogId, change: params.change },
    ...(params.others ?? []),
  ];
  if (new Set(steps.map((step) => step.catalogId)).size !== steps.length)
    throw new ApiError(400, "Name each MCP server once in a battery change.");
  const servers: {
    server: Awaited<ReturnType<typeof serverFor>>;
    change: BatteryStep;
  }[] = [];
  for (const step of steps) {
    // A battery changes the policy's appa.toml, for the server of this
    // name in every environment: it takes what that server's file beside
    // the policy takes.
    const server = await serverFor(
      { ...params, catalogId: step.catalogId, organizationWide: true },
      source,
    );
    if (!server.canEdit)
      throw new ApiError(
        403,
        `You may change ${server.name}'s batteries only if you may edit ${server.needs(unseenServers("you"))} in the MCP registry`,
      );
    servers.push({ server, change: step.change });
  }
  if (source.sourceCommit !== params.expectedCommit)
    throw new ApiError(
      409,
      "The policy repository moved on since it was read. Read the server's rules again.",
    );
  const root = await guardrailsPolicyService.get(params.organizationId);
  // Each step edits what the one before left, so the pull request carries
  // them all as one change to the file.
  let after = root.content;
  for (const { server, change } of servers)
    after = await openappaBatteriesService.serverChangeContent({
      organizationId: params.organizationId,
      content: after,
      batteryName: params.battery,
      catalogId: server.id,
      change,
    });
  const validation = await guardrailsPolicyService.validate(after, {
    organizationId: params.organizationId,
    previous: root.content,
  });
  const [first, ...others] = servers;
  const diff = policyDiff({ before: root.content, after, path: source.path });
  // A server's editor needs no permission to read the policy itself:
  // without it they see only the lines the change touches, with their
  // context, and the rest of the file stays blank.
  const shown = (await userHasPermission(
    params.userId,
    params.organizationId,
    "guardrailsPolicy",
    "read",
  ))
    ? { before: root.content, after }
    : changedLinesOnly({ before: root.content, after, diff: diff.diff });
  return {
    servers: servers as [(typeof servers)[number], ...typeof servers],
    source,
    after,
    view: {
      mcpServer: { id: first.server.id, name: first.server.name },
      battery: params.battery,
      change: first.change,
      ...(others.length > 0
        ? {
            others: others.map(({ server, change }) => ({
              mcpServer: { id: server.id, name: server.name },
              change,
            })),
          }
        : {}),
      path: source.path,
      before: shown.before,
      after: shown.after,
      ...diff,
      ...validation,
    },
  };
}

/**
 * Both texts with every line outside the diff's hunks blanked: the change
 * and its context keep their line numbers, and nothing else is shown.
 */
function changedLinesOnly(params: {
  before: string;
  after: string;
  diff: string;
}): { before: string; after: string } {
  const kept = { before: new Set<number>(), after: new Set<number>() };
  for (const [, oldStart, oldCount, newStart, newCount] of params.diff.matchAll(
    /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@/gm,
  )) {
    for (let line = 0; line < Number(oldCount); line++)
      kept.before.add(Number(oldStart) + line);
    for (let line = 0; line < Number(newCount); line++)
      kept.after.add(Number(newStart) + line);
  }
  const blank = (text: string, lines: Set<number>) =>
    text
      .split("\n")
      .map((line, index) => (lines.has(index + 1) ? line : ""))
      .join("\n");
  return {
    before: blank(params.before, kept.before),
    after: blank(params.after, kept.after),
  };
}

/**
 * How long one status call may wait for the pull request to move on, and
 * how often it looks. The wait stays well inside the minute an MCP client
 * gives a call, GitHub's own answers included.
 */
const STATUS_WAIT = 40 * 1000;
const STATUS_POLL = 5 * 1000;

/** Where a server's rules pull request stands, from opened to applied. */
export const CHANGE_PHASES = [
  "check_pending",
  "check_failed",
  "check_passed",
  "merge_pending",
  "merge_refused",
  "merged",
  "applied",
  "closed",
] as const;
export type ChangePhase = (typeof CHANGE_PHASES)[number];

/** Phases nothing moves on from by itself: the Keeper stops following there. */
const SETTLED: ReadonlySet<ChangePhase> = new Set([
  "check_failed",
  "check_passed",
  "merge_refused",
  "applied",
  "closed",
]);

/**
 * The servers' rules files the policy includes that a member may open on the
 * Policy page, with no Guardrails permission: each file that governs a server
 * the member may open in the MCP registry, and whether they may change it
 * there. An environment's file governs that environment's servers of its
 * name; a file beside the policy, the servers of its name in every
 * environment: the built-in environment's server changes that file itself,
 * and another environment's by moving its rules into its environment's
 * file. Empty while self-service is off: the files are then part of the
 * policy alone.
 */
export async function listServerRulesFiles(
  params: Caller,
): Promise<ServerRulesFile[]> {
  const { organizationId, userId } = params;
  if (!(await getAppaSelfService(organizationId)).enabled) return [];
  const source = await OpenAppaGithubSyncModel.find(organizationId);
  const folder = serverRulesFolderOf(source);
  const [{ repositoryFiles }, root, places] = await Promise.all([
    openappaBatteriesService.policyDeclarations(organizationId),
    guardrailsPolicyService.get(organizationId),
    environmentPlaces({
      organizationId,
      source: source?.interval ? source : null,
    }),
  ]);
  // A file governs the servers its name reaches, as the policy that folds
  // it in binds the name: the policy itself, or the environment's level
  // with the policy's lines under it.
  const rootAliases = serverAliases(root.content);
  const named: Array<{
    path: string;
    namespace: string;
    /** The environment whose folder holds it; null beside the policy. */
    key: string | null;
    aliases: ReadonlyMap<string, readonly string[]>;
  }> = repositoryFiles.flatMap(({ path }) => {
    const namespace = serverRulesNamespace(folder, path);
    return namespace === null
      ? []
      : [{ path, namespace, key: null, aliases: rootAliases }];
  });
  const existing = [...places.folders].filter(([, place]) => place.exists);
  // The environments the reader's own grants let them see, as the Guardrails
  // page shows them: the files of any other stay out of the list.
  const levels = levelAccess({
    organizationId,
    userId,
    environmentIds: existing.map(([key]) => key),
  });
  let inFolders = new Map<string, string>();
  if (existing.length > 0)
    try {
      inFolders = await openappaRepositoryIncludes.readAccepted({
        organizationId,
        paths: existing.map(([, place]) => `${place.folder}/${folder}/*.toml`),
      });
    } catch (error) {
      // No accepted commit yet: no folder holds a file.
      if (!(error instanceof ApiError && error.statusCode === 409)) throw error;
    }
  for (const [key, place] of existing) {
    const aliases = new Map([...rootAliases, ...serverAliases(place.level)]);
    for (const path of inFolders.keys()) {
      const namespace = serverRulesNamespace(`${place.folder}/${folder}`, path);
      // A file its level folds in, as the environment reads it.
      if (
        namespace !== null &&
        includesServerRules(place.level, serverRulesPath(folder, namespace))
      )
        named.push({ path, namespace, key, aliases });
    }
  }
  if (named.length === 0) return [];
  const prefixes = await catalogToolPrefixes(organizationId, {
    targets: [
      ...new Set(
        named.flatMap(({ namespace, aliases }) =>
          reachedBy({ aliases, namespace }).map((target) => target.prefix),
        ),
      ),
    ],
    catalogIds: [],
  });
  const files = await Promise.all(
    named.map(async ({ path, namespace, key, aliases }) => {
      const governed = await rulesFileServers({
        organizationId,
        namespace,
        aliases,
        prefixes,
      });
      const servers =
        key === null
          ? governed
          : governed.filter(
              (server) => environmentKey(server.environmentId) === key,
            );
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      // The registry's own rules: whoever may open a server the file governs
      // reads it, in an environment their grants let them see. An
      // environment's file, whoever may edit every server of that
      // environment that owns it.
      // A file beside the policy that is no alias's is the built-in
      // environment's server's own, which whoever may edit every server it
      // governs changes; for another environment's server it changes by
      // moving into that environment's file, so whoever may change one of
      // those does too.
      const readable = await Promise.all(
        servers.map((server) =>
          ResourcePermissions.allows({
            organizationId,
            userId,
            resource: "mcpRegistry",
            scope: server.id,
            action: "read",
          }),
        ),
      );
      const seen = servers.filter((_, index) => readable[index]);
      if (seen.length === 0) return null;
      if (key !== null && !(await levels).readable(key)) return null;
      let canEdit: boolean;
      let editable = new Set<string>();
      if (key !== null)
        canEdit = (
          await environmentFileAccess({
            organizationId,
            userId,
            key,
            servers,
          })
        ).canEdit;
      else if (rootAliases.has(namespace))
        canEdit = (await rulesFileAccess({ organizationId, userId, servers }))
          .canEdit;
      else {
        const keys = [
          ...new Set(
            seen.map((server) => environmentKey(server.environmentId)),
          ),
        ];
        const changeable = new Set<string>();
        for (const candidate of keys) {
          const place = places.folders.get(candidate);
          if (!place) continue;
          const owners = (
            await rulesFileServers({
              organizationId,
              namespace,
              aliases: new Map([...rootAliases, ...serverAliases(place.level)]),
              prefixes,
            })
          ).filter(
            (server) => environmentKey(server.environmentId) === candidate,
          );
          if (
            owners.length > 0 &&
            (
              await environmentFileAccess({
                organizationId,
                userId,
                key: candidate,
                servers: owners,
              })
            ).canEdit
          )
            changeable.add(candidate);
        }
        const builtIn = (server: { environmentId: string | null }) =>
          environmentKey(server.environmentId) === DEFAULT_ENVIRONMENT_KEY;
        const direct =
          seen.some(builtIn) &&
          (await rulesFileAccess({ organizationId, userId, servers })).canEdit;
        canEdit = changeable.size > 0 || direct;
        editable = new Set(
          seen
            .filter(
              (server) =>
                changeable.has(environmentKey(server.environmentId)) ||
                (direct && builtIn(server)),
            )
            .map((server) => server.id),
        );
      }
      // SPDX-SnippetEnd
      // The Policy page changes a file from its first server: one whose
      // environment's file the member may change comes first.
      const ordered = [
        ...seen.filter((server) => editable.has(server.id)),
        ...seen.filter((server) => !editable.has(server.id)),
      ];
      return {
        path,
        servers: ordered.map(({ id, name, environmentId }) => ({
          id,
          name,
          environmentId,
        })),
        canEdit,
      };
    }),
  );
  return files.filter((file) => file !== null);
}

/** One of those files, as the repository holds it at the accepted commit. */
export async function readServerRulesFile(
  params: Caller & { path: string },
): Promise<{
  entry: string;
  name: string;
  kind: "repository";
  content: string;
}> {
  const { path } = params;
  // The same answer for a file that is not included and for one the member
  // may not open, so the path of another server's file tells nothing.
  const allowed = (await listServerRulesFiles(params)).some(
    (file) => file.path === path,
  );
  const content = allowed
    ? await acceptedFile({ organizationId: params.organizationId, path })
    : null;
  if (content === null)
    throw new ApiError(
      404,
      "This policy file is not included or you don't have access",
    );
  return { entry: path, name: path, kind: "repository", content };
}

/**
 * Where a server's rules pull request stands: its policy check, whether the
 * App merges it or someone must, the merge, and whether Git sync has applied
 * it. With `wait`, the call returns once the phase moves on from `since` (or
 * from the phase first seen), or settles, or after some forty seconds; the
 * Keeper follows an auto-merged pull request by calling it again until `done`.
 */
export async function getServerRulesChangeStatus(
  params: Caller & {
    catalogId: string;
    number: number;
    wait?: boolean;
    since?: ChangePhase;
    /** How long to wait and how often to look; tests shorten them. */
    waitMs?: number;
    pollMs?: number;
  },
) {
  const source = await requireSource(params.organizationId);
  const server = await serverFor(params, source);
  return followChangeStatus({
    ...params,
    source,
    ours: (ref) => isServerRulesBranch(ref, server.prefix),
    notOurs: "No rules change for this server has that number",
    reread: () => requireSource(params.organizationId),
  });
}

/**
 * Where a policy or validation pull request the APPA Keeper or Settings
 * opened stands, phase by phase, as a server's rules change is followed; null
 * when the source is not a GitHub App source that syncs, whose pull requests
 * carry no policy check to follow, and for a pull request on another branch
 * Archestra opens (setup, self-service, template files), which the plain
 * status reports.
 */
export async function followPolicyChangeStatus(params: {
  organizationId: string;
  userId: string;
  number: number;
  wait?: boolean;
  since?: ChangePhase;
}) {
  const source = await appSource(params.organizationId);
  if (!source) return null;
  // As the plain status: the pull request is read through the credential.
  if (
    !(await userHasPermission(
      params.userId,
      params.organizationId,
      "credential",
      "read",
    ))
  )
    throw new ApiError(403, "GitHub credential read permission is required");
  try {
    return await followChangeStatus({
      ...params,
      source,
      ours: isPolicyChangeBranch,
      notOurs: NOT_A_POLICY_CHANGE,
      reread: async () => (await appSource(params.organizationId)) ?? source,
    });
  } catch (error) {
    if (
      error instanceof ApiError &&
      error.statusCode === 404 &&
      error.message === NOT_A_POLICY_CHANGE
    )
      return null;
    throw error;
  }
}

const NOT_A_POLICY_CHANGE = "OpenAPPA policy pull request not found";

/**
 * Where a pull request Archestra opened for a change stands, from opened to
 * applied, for the APPA Keeper to follow: a server's rules (by its tool
 * prefix) or a policy change. With `wait`, it returns as soon as the phase
 * moves on from `since`, settles, or the wait is over.
 */
export async function followChangeStatus(params: {
  organizationId: string;
  number: number;
  source: Source;
  /** Whether the pull request's head branch is one this follow may read. */
  ours: (ref: string) => boolean;
  /** The refusal for a pull request on another branch. */
  notOurs: string;
  /** The source again, read anew on each look of a wait. */
  reread: () => Promise<Source>;
  wait?: boolean;
  since?: ChangePhase;
  waitMs?: number;
  pollMs?: number;
}) {
  let source = params.source;
  // The check posted on the head is read too, which takes Checks.
  const { token, api } = await githubWriter(source, { checks: "read" });
  const base = `${api}/repos/${source.repo}`;
  const appId = await checkIntegrationId(source);
  const poll = params.pollMs ?? STATUS_POLL;
  const deadline =
    Date.now() + (params.wait ? (params.waitMs ?? STATUS_WAIT) : 0);
  let baseline = params.since ?? null;
  let last: Awaited<ReturnType<typeof readChangeStatus>> | undefined;
  for (let read = 0; ; read += 1) {
    // Git sync may have applied the merge since the last look.
    if (read > 0) source = await params.reread();
    // No look starts once the wait is over: the last one's answer stands.
    if (last && Date.now() >= deadline) return last;
    let status: Awaited<ReturnType<typeof readChangeStatus>>;
    try {
      status = await readChangeStatus({
        organizationId: params.organizationId,
        number: params.number,
        ours: params.ours,
        notOurs: params.notOurs,
        source,
        token,
        base,
        appId,
        // Every look in a wait is bounded by what the wait has left.
        ...(params.wait ? { deadline } : {}),
      });
    } catch (error) {
      // A host that fails for now is asked again while the wait lasts; a
      // refusal of the request itself (no such pull request) is not. Past
      // the wait, what the last look found is the answer.
      const transient =
        (error instanceof ApiError && error.statusCode >= 500) ||
        (error instanceof Error &&
          ["TimeoutError", "AbortError"].includes(error.name));
      if (!transient) throw error;
      if (!params.wait || Date.now() + poll >= deadline) {
        if (last) return last;
        throw error;
      }
      await pause(poll, deadline);
      continue;
    }
    last = status;
    baseline ??= status.phase;
    // No look is started that the wait has no room for.
    if (
      !params.wait ||
      status.done ||
      status.phase !== baseline ||
      Date.now() + poll >= deadline
    )
      return status;
    await pause(poll, deadline);
  }
}

function pause(ms: number, deadline: number): Promise<void> {
  return new Promise((resolve) =>
    setTimeout(resolve, Math.max(0, Math.min(ms, deadline - Date.now()))),
  );
}

async function readChangeStatus(params: {
  organizationId: string;
  number: number;
  source: Source;
  ours: (ref: string) => boolean;
  notOurs: string;
  token: string;
  base: string;
  appId: number | undefined;
  /** When the caller's wait ends: no request outlives it. */
  deadline?: number;
}) {
  const { source, token, base } = params;
  // One signal for the look: GitHub's usual time, or what the wait has left.
  const signal =
    params.deadline !== undefined
      ? AbortSignal.timeout(
          Math.min(15_000, Math.max(1, params.deadline - Date.now())),
        )
      : undefined;
  const pull = await github<{
    number: number;
    html_url: string;
    state: string;
    merged?: boolean;
    merged_at?: string | null;
    merge_commit_sha?: string | null;
    created_at?: string;
    head?: { ref?: string; sha?: string };
  }>({ token, url: `${base}/pulls/${params.number}`, signal });
  if (!params.ours(pull.head?.ref ?? ""))
    throw new ApiError(404, params.notOurs);
  const merged = pull.merged === true && !!pull.merge_commit_sha;
  const autoMerge = autoMergeActive(source);
  const answer = (phase: ChangePhase, extra: StatusExtra = {}) => ({
    number: pull.number,
    url: pull.html_url,
    state: merged ? "merged" : pull.state === "open" ? "open" : "closed",
    applied: phase === "applied",
    phase,
    done: SETTLED.has(phase) || !!extra.syncFailed,
    autoMerge,
    ...extra,
    instruction: changeInstruction(phase, extra),
  });
  if (merged) {
    // Applied once the accepted commit contains the merge.
    const applied =
      source.sourceCommit === pull.merge_commit_sha ||
      ["ahead", "identical"].includes(
        (
          await github<{ status?: string }>({
            token,
            url: `${base}/compare/${pull.merge_commit_sha}...${source.sourceCommit}`,
            signal,
          })
        ).status ?? "",
      );
    if (applied) return answer("applied");
    // A pull since the merge that failed is what keeps it from applying:
    // nothing moves on until that is put right.
    const mergedAt = pull.merged_at ? Date.parse(pull.merged_at) : Number.NaN;
    if (
      source.lastSyncError &&
      source.lastSyncedAt &&
      (Number.isNaN(mergedAt) || source.lastSyncedAt.getTime() > mergedAt)
    )
      return answer("merged", { syncFailed: { reason: source.lastSyncError } });
    // A pull applies what is merged; queue one rather than wait for the schedule.
    await OpenAppaGithubSyncModel.enqueue(params.organizationId);
    return answer("merged");
  }
  if (pull.state !== "open") return answer("closed");
  const head = pull.head?.sha ?? "";
  // The check this deployment posted on the head, if it has yet.
  const runs = /^[a-f0-9]{40}$/.test(head)
    ? await github<{
        check_runs?: Array<{
          status?: string;
          conclusion?: string | null;
          completed_at?: string | null;
          output?: { title?: string | null; summary?: string | null };
        }>;
      }>({
        token,
        url: `${base}/commits/${head}/check-runs?check_name=${encodeURIComponent(POLICY_CHECK_NAME)}${params.appId ? `&app_id=${params.appId}` : ""}&per_page=10`,
        signal,
      }).then((listed) => listed.check_runs ?? [])
    : [];
  const run = runs.find((entry) => entry.status === "completed");
  if (!run) return answer("check_pending", { check: { state: "pending" } });
  // Only success counts for the required check; skipped, cancelled and the
  // rest leave the pull request where a failure does.
  const check = {
    state: run.conclusion === "success" ? "passed" : "failed",
    ...(run.output?.title ? { title: run.output.title } : {}),
    ...(run.output?.summary
      ? { summary: run.output.summary.slice(0, 2000) }
      : {}),
  };
  if (check.state === "failed") return answer("check_failed", { check });
  if (!autoMerge) return answer("check_passed", { check });
  // Kept by number and head: GitHub makes a new test-merge commit after
  // each refused merge.
  const refusal = await mergeRefusalOf(source, { number: params.number, head });
  // The App holds off the whole repository when it may not merge there:
  // that stands over whatever one pull request's merge met.
  const held = await heldMergeReason(source);
  if (held)
    return answer("merge_refused", {
      check,
      mergeRefused: { reason: held, at: new Date().toISOString() },
    });
  if (refusal) {
    const mergeRefused = {
      reason: refusal.reason,
      at: new Date(refusal.at).toISOString(),
      ...(refusal.ruleset ? { ruleset: true } : {}),
    };
    // A check just posted can take GitHub a moment to count: the first
    // refusal is tried again next minute, and only a second one stands. A
    // ruleset that takes the check from another App stands at once.
    if (refusal.ruleset || refusal.count > 1)
      return answer("merge_refused", { check, mergeRefused });
    // The App tries again only once the pull request is ready; past the
    // retry's minute, its own state says what holds the merge.
    if (Date.now() - refusal.at < FIRST_REFUSAL_GRACE)
      return answer("merge_pending", { check, mergeRefused });
  }
  // Every check on the pull request, not only this one: the App merges once
  // they all pass, and not while any failed.
  const openedAt = pull.created_at ? Date.parse(pull.created_at) : Number.NaN;
  const readiness = await mergeReadiness({
    token,
    base,
    number: params.number,
    head,
    ...(Number.isNaN(openedAt) ? {} : { openedAt }),
    signal,
  }).catch(() => ({ state: "waiting" as const, waitingFor: [] as string[] }));
  if (readiness.state === "failed")
    return answer("merge_refused", {
      check,
      mergeRefused: {
        reason: `${readiness.failed.join(", ")} failed on the pull request, so the App does not merge it; once every check passes, for example after a fix or a re-run, it merges by itself`,
        at: new Date().toISOString(),
        checks: true,
      },
    });
  if (readiness.state === "held")
    return answer("merge_refused", {
      check,
      mergeRefused: {
        reason: readiness.reason,
        at: new Date().toISOString(),
        held: true,
      },
    });
  // A merge that has not come for as long as a refusal holds is not waited
  // on any longer: people take it from here, and the App keeps trying.
  const completedAt = run.completed_at ? Date.parse(run.completed_at) : NaN;
  const waitedLong =
    !Number.isNaN(completedAt) &&
    Date.now() - completedAt > RETRY_REFUSED_MERGE;
  if (readiness.state === "waiting") {
    // A check that keeps running, or a commit status that keeps failing,
    // holds the merge without ending: the Keeper says so instead of
    // following it for good. The App still merges once it passes.
    if (waitedLong) {
      const named = readiness.waitingFor;
      return answer("merge_refused", {
        check,
        mergeRefused: {
          reason:
            named.length > 0
              ? `${named.join(", ")} ${named.length > 1 ? "have" : "has"} not passed in the fifteen minutes since the ${POLICY_CHECK_NAME} check passed, so the App has not merged the pull request; it merges by itself once ${named.length > 1 ? "they pass" : "that passes"}`
              : `the pull request's checks have not all passed in the fifteen minutes since the ${POLICY_CHECK_NAME} check passed, so the App has not merged it; it merges by itself once they pass`,
          at: new Date().toISOString(),
          held: true,
        },
      });
    }
    return answer("merge_pending", {
      check,
      waitingFor: readiness.waitingFor,
    });
  }
  if (waitedLong)
    return answer("merge_refused", {
      check,
      mergeRefused: {
        reason:
          "the GitHub App has not merged it since the check passed; it keeps trying every minute",
        at: new Date().toISOString(),
      },
    });
  // Every check passed and nothing holds it: the App merges it now rather
  // than at the minute's round, and the next look finds it merged. The look
  // waits for that round only as long as its own time allows: the round
  // checks every pull request of the repository and can take longer.
  await settledWithin(
    mergeReadyPullRequestsSoon(params.organizationId),
    Math.min(MERGE_ROUND_WAIT, (params.deadline ?? Infinity) - Date.now()),
  );
  return answer("merge_pending", { check });
}

/** The longest a status look waits for the merge round it starts. */
const MERGE_ROUND_WAIT = 10_000;

/** Wait for the work, or for the time given, whichever ends first. */
async function settledWithin(work: Promise<unknown>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    work,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, ms));
    }),
  ]);
  clearTimeout(timer);
}

/** How long a first refused merge stands for the retry the next minute brings. */
const FIRST_REFUSAL_GRACE = 2 * TimeInMs.Minute;

type StatusExtra = {
  check?: { state: string; title?: string; summary?: string };
  mergeRefused?: {
    reason: string;
    at: string;
    /** The branch ruleset takes the check from another App: an administrator fixes it. */
    ruleset?: boolean;
    /** Another check on the pull request failed: it merges once that passes. */
    checks?: boolean;
    /** A person resolves what holds it on GitHub, such as a conflict or a draft. */
    held?: boolean;
  };
  /** The pull request's other checks the merge waits for; none named while they register. */
  waitingFor?: string[];
  /** Git sync failed on a pull since the merge: the rules are not active. */
  syncFailed?: { reason: string };
};

/** What the Keeper does next at each phase, and what it tells the user. */
function changeInstruction(phase: ChangePhase, extra: StatusExtra): string {
  const again = (since: ChangePhase) =>
    `Call this again with wait=true and since="${since}", and tell the user only when something changes.`;
  switch (phase) {
    case "check_pending":
      return `The ${POLICY_CHECK_NAME} check posts within a minute. ${again(phase)}`;
    case "check_failed":
      return `The ${POLICY_CHECK_NAME} check failed, so this pull request cannot merge and nothing is applied. Tell the user what failed in plain words${extra.check?.title ? ` (${extra.check.title})` : ""}, then offer to fix the file and propose it again, which opens a new pull request. Stop following this one.`;
    case "check_passed":
      return `The ${POLICY_CHECK_NAME} check passed. The user merges the pull request on GitHub themselves, or anyone with write access to the repository does; Git sync then applies it. Tell the user; follow it further only if they ask.`;
    case "merge_pending":
      return extra.mergeRefused
        ? `The ${POLICY_CHECK_NAME} check passed; GitHub refused the first merge (${extra.mergeRefused.reason}), which it does while the check is still being counted, and the App tries again within a minute. ${again(phase)}`
        : extra.waitingFor
          ? `The ${POLICY_CHECK_NAME} check passed. The App merges the pull request once its other checks pass too${extra.waitingFor.length > 0 ? ` (${extra.waitingFor.join(", ")} still running)` : ", as soon as they have started"}. ${again(phase)}`
          : `The ${POLICY_CHECK_NAME} check passed, and so did the pull request's other checks: the App merges it now. ${again(phase)}`;
    case "merge_refused":
      if (extra.mergeRefused?.checks)
        return `The App does not merge the pull request: ${extra.mergeRefused.reason}. It stays open and nothing is applied. Tell the user in plain words which check failed and where to see it on GitHub. Stop following it.`;
      if (extra.mergeRefused?.held)
        return `The App does not merge the pull request: ${extra.mergeRefused.reason}. It stays open and nothing is applied. Tell the user in plain words what holds it and who resolves it. Stop following it.`;
      return extra.mergeRefused?.ruleset
        ? `The App cannot merge the pull request yet: ${extra.mergeRefused.reason}. It stays open and nothing is applied. Tell the user in plain words that the branch ruleset needs an administrator's fix, and that the pull request merges by itself once it is done. Stop following it.`
        : `The App did not merge the pull request${extra.mergeRefused ? `: ${extra.mergeRefused.reason}` : ""}. It stays open and nothing is applied. Tell the user in plain words why, and that someone with write access can merge it on GitHub meanwhile; the App tries again in fifteen minutes. Stop following it.`;
    case "merged":
      return extra.syncFailed
        ? `Merged, but Git sync could not apply it: ${extra.syncFailed.reason} The rules are not active until an administrator puts the policy repository right; the Git sync card shows the same error. Tell the user, and stop here.`
        : `Merged; Git sync is pulling it now. ${again(phase)}`;
    case "applied":
      return "Done: the pull request is merged and the rules are active. Tell the user, and stop here.";
    case "closed":
      return "The pull request was closed without merging, so nothing is applied. Tell the user; propose the change again if they still want it.";
  }
}

// ===

/**
 * One server as one of its rules files sees it, and whether the caller may
 * change that file.
 *
 * A server's rules files are those whose namespace reaches it: the file named
 * for its tool prefix in its environment's folder, which its changes go to;
 * the one beside the policy, which the server of that name follows in every
 * environment until its rules move, read-only from another environment; and
 * an existing file under a name the policy's `[aliases.mcp]` binds to it,
 * which a renamed server's rules keep. The built-in environment has no
 * folder: the policy's own is its, so its server's changes go to the file
 * beside the policy. `path` chooses one of them; without it, the server's
 * own file, or a renamed server's file under its earlier name when no file
 * holds its rules under the new name. With `organizationWide`, the file
 * beside the policy, as a battery's change to the policy's `appa.toml` takes
 * it: every environment's server of the name owns it.
 */
async function serverFor(
  params: Caller & {
    catalogId: string;
    path?: string;
    organizationWide?: boolean;
  },
  /** The Git sync source: its self-service folder and the environments' folders. */
  source: Awaited<ReturnType<typeof OpenAppaGithubSyncModel.find>>,
) {
  const { organizationId, userId, catalogId } = params;
  const folder = serverRulesFolderOf(source);
  const catalog = await InternalMcpCatalogModel.findById(catalogId, {
    organizationId,
    userId,
    expandSecrets: false,
  });
  if (!catalog)
    throw new ApiError(404, "MCP server not found or you don't have access");
  if (isBuiltInCatalogId(catalog.id))
    throw new ApiError(
      400,
      "The built-in tools are governed by the policy itself, not by a server's rules",
    );
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  await ResourcePermissions.require({
    organizationId,
    userId,
    resource: "mcpRegistry",
    scope: catalog.id,
    action: "read",
  });
  // SPDX-SnippetEnd
  const tools = (await ToolModel.getToolNamesByCatalogIds([catalog.id]))
    .map((tool) => tool.name)
    .sort();
  if (tools.length === 0)
    throw new ApiError(
      409,
      `${catalog.name} has no tools yet. Connect it first, so its rules have tools to name.`,
    );
  const prefix = catalogToolPrefix(catalog);
  const ownEnvironment = catalog.environmentId ?? null;
  const key = environmentKey(ownEnvironment);
  // The built-in environment's files are the policy's own: it has no folder.
  const builtIn = key === DEFAULT_ENVIRONMENT_KEY;
  const [root, places, defaultName] = await Promise.all([
    guardrailsPolicyService.get(organizationId),
    environmentPlaces({
      organizationId,
      source: source?.interval ? source : null,
    }),
    defaultEnvironmentName(organizationId),
  ]);
  const place = places.folders.get(key);
  /**
   * The server's environment, with its folder and its own level; the
   * built-in one has neither.
   */
  const environment = {
    key,
    name: builtIn ? defaultName : (places.names.get(key) ?? "its environment"),
    folder: place?.folder ?? null,
    exists: place?.exists ?? false,
    level: place?.level ?? "",
  };
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  // An environment's Guardrails are shown to whoever the member's own grants
  // let into it, here as on the Guardrails page.
  if (
    !builtIn &&
    !(
      await levelAccess({ organizationId, userId, environmentIds: [key] })
    ).readable(key)
  )
    throw new ApiError(
      403,
      `${catalog.name} is in the ${environment.name} environment, which you don't have access to. Its Guardrails rules are read and changed by members with access to that environment.`,
    );
  // SPDX-SnippetEnd
  const rootAliases = serverAliases(root.content);
  // The environment's level binds names on top of the policy's own.
  const levelAliases = new Map([
    ...rootAliases,
    ...serverAliases(environment.level),
  ]);
  const candidates = await rulesFilesOf({
    organizationId,
    folder,
    root: root.content,
    rootAliases,
    levelAliases,
    prefix,
    environment,
    builtIn,
  });
  const files = candidates.filter((candidate) => candidate.listed);
  const beside = candidates.find((candidate) => candidate.kind === "root");
  // The file the server's changes go to: its environment's, which for the
  // built-in environment is the one beside the policy.
  const own = builtIn
    ? beside
    : files.find((candidate) => candidate.kind === "environment");
  const earlier = files.find((candidate) => candidate.kind === "alias");
  // The file beside the policy, whose rules the first change takes along.
  const moves = !builtIn && beside?.listed;
  const file = params.organizationWide
    ? (beside ?? earlier)
    : params.path === undefined
      ? own && (own.exists || moves || !earlier)
        ? own
        : earlier
      : files.find((candidate) => candidate.path === params.path);
  if (!file)
    throw new ApiError(
      params.path === undefined ? 409 : 400,
      params.path === undefined
        ? `${catalog.name} has no rules file of its own: the policy binds the name ${prefix} to another MCP server under [aliases.mcp], so rules written under it would govern that one. Someone who may update the Guardrails policy changes that binding first.`
        : `${params.path} is not one of ${catalog.name}'s rules files: ${listedNames(files.map((candidate) => candidate.path))}.`,
    );
  const { namespace } = file;
  // Each file governs every server its namespace reaches: those share it.
  const prefixes = await catalogToolPrefixes(organizationId, {
    targets: [
      ...new Set([
        prefix,
        ...candidates.flatMap((candidate) =>
          reachedBy({
            aliases:
              candidate.kind === "environment" ? levelAliases : rootAliases,
            namespace: candidate.namespace,
          }).map((target) => target.prefix),
        ),
      ]),
    ],
    catalogIds: [catalog.id],
  });
  const refusal = rulesFileRefusal({ catalog, tools, prefixes });
  if (refusal) throw new ApiError(409, refusal);
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  // The registry's own edit rule. An environment's file: whoever may edit
  // every server of that environment that owns it. A file beside the
  // policy: whoever may edit every server that owns it, in every
  // environment.
  const governedBy = async (candidate: RulesFile) => {
    const governed = await rulesFileServers({
      organizationId,
      namespace: candidate.namespace,
      aliases: candidate.kind === "environment" ? levelAliases : rootAliases,
      prefixes,
    });
    if (candidate.kind !== "environment")
      return {
        servers: governed,
        access: await rulesFileAccess({
          organizationId,
          userId,
          servers: governed,
        }),
      };
    const inEnvironment = governed.filter(
      (server) => environmentKey(server.environmentId) === key,
    );
    return {
      servers: inEnvironment,
      access: await environmentFileAccess({
        organizationId,
        userId,
        key,
        servers: inEnvironment,
      }),
    };
  };
  const { servers, access } = await governedBy(file);
  // From another environment, the file beside the policy changes only by
  // moving into that environment's: no change is proposed to it there.
  const readOnly = file.kind === "root" && !builtIn && !params.organizationWide;
  const notEditable = access.notEditable;
  // SPDX-SnippetEnd
  const readable = new Set(
    await McpCatalogTeamModel.getUserAccessibleCatalogIds(
      userId,
      false,
      organizationId,
    ),
  );
  const others = servers.filter((server) => server.id !== catalog.id);
  // A server shared from another environment is named with it, so an editor
  // sees why the file takes edit access there.
  const environments = await environmentLabels({
    organizationId,
    environmentIds: others.map((server) => server.environmentId),
  });
  const needs = (hidden: (count: number) => string) => {
    const named = notEditable
      .filter((server) => server.id === catalog.id || readable.has(server.id))
      .map((server) => server.name);
    const unseen = notEditable.length - named.length;
    return listedNames([...named, ...(unseen > 0 ? [hidden(unseen)] : [])]);
  };
  const ownFile = own?.path ?? null;
  return {
    id: catalog.id,
    name: catalog.name,
    prefix,
    environmentId: ownEnvironment,
    /** The server's environment: its key, name, folder and level. */
    environment,
    /** The built-in environment's name, whose policy every other follows. */
    defaultName,
    /** Each environment's folder, as a write places it. */
    places,
    /** The names the policy itself binds under `[aliases.mcp]`. */
    rootAliases,
    prefixes,
    /** Which of the server's files this is. */
    kind: file.kind,
    /** The name this file's rules are written under: `<namespace>__<tool>`. */
    namespace,
    path: file.path,
    /** Whether the file governs this server in every environment or its own. */
    reaches: file.reaches,
    /** The server's own file, which its changes go to. */
    ownFile,
    /**
     * The file beside the policy for the server's name, while it holds one
     * the policy folds in and the server is in another environment: its
     * rules move with the server's first change.
     */
    rootFile: moves && beside ? { path: beside.path } : null,
    /** Every rules file of the server, this one among them. */
    files: await Promise.all(
      files.map(async (candidate) => ({
        path: candidate.path,
        kind: candidate.kind,
        namespace: candidate.namespace,
        reaches: candidate.reaches,
        exists: candidate.exists,
        canEdit:
          candidate.kind === "root" && !builtIn
            ? false
            : candidate === file
              ? access.canEdit
              : (await governedBy(candidate)).access.canEdit,
      })),
    ),
    canEdit: access.canEdit && !readOnly,
    /** Whether the file changes only by its rules moving into the server's own. */
    readOnly,
    /**
     * The owners the caller may not edit, named when the caller may see
     * them; the rest counted as `hidden` words them.
     */
    needs,
    /** Why the caller may not propose a change, for `who`: "you" or "the user". */
    refusal: async (who: "you" | "the user") => {
      if (readOnly)
        return `${file.path} is a file of ${defaultName}'s policy, which every environment's ${catalog.name} follows until its rules move: it is not changed here. A change goes to ${environment.name}'s own file${ownFile ? `, ${ownFile},` : ""} and takes its rules along.`;
      return `A change takes edit access to ${needs(unseenServers(who))} in the MCP registry.`;
    },
    owners: servers.filter((server) => server.owner),
    sharedWith: others
      .filter((server) => readable.has(server.id))
      .map((server) => ({
        ...server,
        ...(server.environmentId !== ownEnvironment
          ? { environment: environments.get(server.environmentId) ?? "" }
          : {}),
      })),
    hiddenCopies: others.filter(
      (server) => server.scope === "personal" && !readable.has(server.id),
    ).length,
    /** The server's tools as this file's rules name them. */
    tools: tools.map((tool) =>
      buildFullToolName(namespace, parseFullToolName(tool).toolName),
    ),
  };
}

/** What an environment's change does to the repository, for its pull request. */
function environmentChangeSentence(
  change: Extract<
    Awaited<ReturnType<typeof checkedChange>>,
    { kind: "environment" }
  >,
): string {
  const { server, moved } = change;
  const environment = server.environment.name;
  if (!moved)
    return `This changes \`${server.path}\`, ${environment}'s own rules file for ${server.name}. It applies once merged and pulled by Git sync.`;
  return [
    `This moves ${server.name}'s rules out of \`${moved.from}\`, a file of ${server.defaultName}'s policy, which every other environment follows, into \`${server.path}\`, ${environment}'s own file, with the change`,
    moved.copiedTo.length > 0
      ? `, and copies them unchanged into the own files of ${listedNames(moved.copiedTo)}`
      : "",
    moved.removed
      ? `. \`${moved.from}\` leaves: every environment with a server of this name now holds its rules.`
      : `. \`${moved.from}\` stays in ${server.defaultName}'s policy; the notes below say why.`,
    " It applies once merged and pulled by Git sync.",
  ].join("");
}

/** One server as `serverFor` reads it. */
type ServerView = Awaited<ReturnType<typeof serverFor>>;

/** One of a server's rules files, by the namespace its rules are written under. */
type RulesFile = {
  /**
   * `environment`: the file in the server's environment's folder.
   * `root`: the file beside the policy named for its prefix, which is the
   * built-in environment's server's own.
   * `alias`: one beside the policy under a name `[aliases.mcp]` binds to it.
   */
  kind: "environment" | "root" | "alias";
  namespace: string;
  /** From the policy's folder: an environment's file under its folder. */
  path: string;
  /** The server in every environment that holds one of its name, or in its own alone. */
  reaches: "every_environment" | "own_environment";
  /** Whether the accepted commit holds the file. */
  exists: boolean;
  /**
   * Whether it is one of the server's files: its own always, in its
   * environment's folder or, for the built-in environment's server, beside
   * the policy; any other file beside the policy once the commit holds it,
   * and the root folds in the prefix's.
   */
  listed: boolean;
};

/**
 * A server's rules files: the file named for its tool prefix in its
 * environment's folder; the one beside the policy; and each
 * existing file under a name the policy's `[aliases.mcp]` binds to the
 * server. A name that a policy binds to other servers alone is left out:
 * rules written under it would not reach this one.
 */
async function rulesFilesOf(params: {
  organizationId: string;
  folder: string;
  root: string;
  rootAliases: ReadonlyMap<string, readonly string[]>;
  /** The environment's level's on top of the policy's own. */
  levelAliases: ReadonlyMap<string, readonly string[]>;
  prefix: string;
  environment: { key: string; folder: string | null };
  /** Whether the server is in the built-in environment, whose file is the one beside the policy. */
  builtIn: boolean;
}): Promise<RulesFile[]> {
  const { organizationId, folder, root, prefix, environment } = params;
  // How a name's rules reach this server, as composition resolves the name:
  // through a target that names it in every environment, or in its own.
  const reaching = (
    aliases: ReadonlyMap<string, readonly string[]>,
    namespace: string,
  ): RulesFile["reaches"] | null => {
    const targets = reachedBy({ aliases, namespace }).filter(
      (target) =>
        target.prefix === prefix &&
        (target.environmentKey === null ||
          target.environmentKey === environment.key),
    );
    if (targets.length === 0) return null;
    return targets.some((target) => target.environmentKey === null)
      ? "every_environment"
      : "own_environment";
  };
  const candidates: Array<Omit<RulesFile, "exists" | "listed">> = [];
  if (environment.folder !== null && reaching(params.levelAliases, prefix))
    candidates.push({
      kind: "environment",
      namespace: prefix,
      path: `${environment.folder}/${serverRulesPath(folder, prefix)}`,
      reaches: "own_environment",
    });
  const rootReaches = reaching(params.rootAliases, prefix);
  if (rootReaches)
    candidates.push({
      kind: "root",
      namespace: prefix,
      path: serverRulesPath(folder, prefix),
      reaches: rootReaches,
    });
  for (const namespace of [...params.rootAliases.keys()].sort()) {
    if (namespace === prefix || !isServerRulesNamespace(namespace)) continue;
    const reaches = reaching(params.rootAliases, namespace);
    if (reaches)
      candidates.push({
        kind: "alias",
        namespace,
        path: serverRulesPath(folder, namespace),
        reaches,
      });
  }
  let accepted = new Map<string, string>();
  try {
    accepted = await openappaRepositoryIncludes.readAccepted({
      organizationId,
      paths: candidates.map(({ path }) => path),
    });
  } catch (error) {
    // No accepted commit yet: no file is there.
    if (!(error instanceof ApiError && error.statusCode === 409)) throw error;
  }
  return candidates.map((candidate): RulesFile => {
    const exists = accepted.has(candidate.path);
    return {
      ...candidate,
      exists,
      listed:
        candidate.kind === "environment" ||
        (candidate.kind === "root" && params.builtIn) ||
        (exists &&
          (candidate.kind === "alias" ||
            includesServerRules(root, candidate.path))),
    };
  });
}

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
/** Who may change a rules file, and the owners that stand in the way. */
type RulesFileAccess = {
  canEdit: boolean;
  /** The owners the member may not edit in the MCP registry. */
  notEditable: Awaited<ReturnType<typeof rulesFileServers>>;
};

/**
 * Who may change a file beside the policy, as the policy check judges it:
 * whoever may edit, in the MCP registry, every server that owns it.
 */
async function rulesFileAccess(params: {
  organizationId: string;
  userId: string;
  servers: Awaited<ReturnType<typeof rulesFileServers>>;
}): Promise<RulesFileAccess> {
  const notEditable = await ownersNotEditable(params);
  return { canEdit: notEditable.length === 0, notEditable };
}

/**
 * Who may change an environment's file for a server, as the policy check
 * judges it: whoever may edit, in the MCP registry, each server of that
 * environment that owns it, in an environment their own grants let them
 * see, as the Guardrails page shows it.
 */
async function environmentFileAccess(params: {
  organizationId: string;
  userId: string;
  key: string;
  servers: Awaited<ReturnType<typeof rulesFileServers>>;
}): Promise<RulesFileAccess> {
  const access = await rulesFileAccess(params);
  if (!access.canEdit) return access;
  const levels = await levelAccess({
    organizationId: params.organizationId,
    userId: params.userId,
    environmentIds: [params.key],
  });
  return { ...access, canEdit: levels.readable(params.key) };
}

/**
 * Whether the caller may change another environment's file for a server of
 * this name, so a move copies its rules there too.
 */
async function mayChangeEnvironmentFile(
  params: Caller & {
    server: Pick<ServerView, "prefix" | "rootAliases" | "prefixes">;
    key: string;
    level: string;
  },
): Promise<boolean> {
  const { organizationId, userId, server, key } = params;
  const owners = (
    await rulesFileServers({
      organizationId,
      namespace: server.prefix,
      aliases: new Map([...server.rootAliases, ...serverAliases(params.level)]),
      prefixes: server.prefixes,
    })
  ).filter((owner) => environmentKey(owner.environmentId) === key);
  if (owners.length === 0) return false;
  return (
    await environmentFileAccess({
      organizationId,
      userId,
      key,
      servers: owners,
    })
  ).canEdit;
}
// SPDX-SnippetEnd

/** Owners of a file the caller cannot see, as a sentence counts them. */
function unseenServers(who: string): (count: number) => string {
  return (count) =>
    count === 1
      ? `an MCP server ${who} cannot see`
      : `${count} MCP servers ${who} cannot see`;
}

/**
 * Why the requester may change these servers' rules, as the pull request's
 * body says it: edit access to their owners in the MCP registry.
 */
async function requesterBasis(
  params: Caller & {
    servers: ReadonlyArray<Awaited<ReturnType<typeof serverFor>>>;
  },
): Promise<string> {
  const { organizationId, userId, servers } = params;
  // Each owning server once, however many of the named servers share it.
  const owners = [
    ...new Map(
      servers
        .flatMap((server) => server.owners)
        .map((owner) => [owner.id, owner] as const),
    ).values(),
  ];
  return `who may edit ${await ownersAsNamedFor({ organizationId, userId, servers: owners })} in the MCP registry`;
}

/** What the Keeper says about a file other servers share, if any. */
function sharedSentence(server: {
  sharedWith: Array<{ name: string; environment?: string }>;
  hiddenCopies: number;
}): string {
  const names = [
    ...server.sharedWith.map((other) =>
      other.environment
        ? `${other.name} in the ${other.environment} environment`
        : other.name,
    ),
    ...(server.hiddenCopies > 0
      ? [
          `${server.hiddenCopies} personal ${server.hiddenCopies === 1 ? "copy" : "copies"} the user cannot see`,
        ]
      : []),
  ];
  return names.length === 0
    ? ""
    : ` The file is shared: its rules also govern ${listedNames(names)}, which the same name reaches.`;
}

/** The checks a preview and a proposal share, and what the change would do. */
async function checkedChange(
  params: Caller & {
    catalogId: string;
    path?: string;
    content: string;
    expectedCommit: string;
  },
) {
  const source = await requireSource(params.organizationId);
  const server = await serverFor(params, source);
  // From another environment, the file beside the policy changes only by
  // moving into that environment's: a change names the server's own file,
  // or none.
  if (server.readOnly)
    throw new ApiError(
      400,
      `${server.path} is a file of ${server.defaultName}'s policy, which every environment's ${server.name} follows until its rules move. Changes go to ${server.environment.name}'s own file${server.ownFile ? `, ${server.ownFile},` : ""} and take its rules along: omit path${server.ownFile ? " or pass that one" : ""}.`,
    );
  if (!server.canEdit) {
    throw new ApiError(
      403,
      `You may propose ${server.name}'s Guardrails rules only if you may edit ${server.needs(unseenServers("you"))} in the MCP registry`,
    );
  }
  if (source.sourceCommit !== params.expectedCommit)
    throw new ApiError(
      409,
      "The policy repository moved on since these rules were read. Read them again.",
    );
  if (server.kind === "environment")
    return environmentChange({ ...params, source, server });
  return {
    kind: "beside" as const,
    ...(await besideChange({ ...params, source, server })),
  };
}

/**
 * A change to a file beside the policy: the built-in environment's server's
 * own file, or a renamed server's file under its earlier name. The policy's
 * `appa.toml` folds it in, and gains the servers' folder include when it
 * folds in no server's file yet.
 */
async function besideChange(
  params: Caller & { content: string; source: Source; server: ServerView },
) {
  const { source, server } = params;
  const folder = serverRulesFolderOf(source);
  const include = serverRulesInclude(folder);
  // The same check Git sync makes on every commit, scope included.
  const shape = includedFileErrors(server.path, params.content, folder);
  if (shape.length > 0) throw new ApiError(400, shape.join("\n"));
  const root = await guardrailsPolicyService.get(params.organizationId);
  // A root that folds in no server's file gets them all at once: one review
  // of `appa.toml`, and no server's later file needs another.
  const rootChanged = !includesServerRules(root.content, server.path);
  const rootAfter = rootChanged
    ? await withInclude(root.content, folder)
    : root.content;
  const before =
    (await acceptedFile({
      organizationId: params.organizationId,
      path: server.path,
    })) ?? "";
  const validation = await guardrailsPolicyService.validate(rootAfter, {
    organizationId: params.organizationId,
    previous: root.content,
    files: new Map([[server.path, params.content]]),
  });
  return {
    server,
    source,
    include,
    rootAfter,
    rootChanged,
    view: {
      mcpServer: { id: server.id, name: server.name },
      path: server.path,
      before,
      after: params.content,
      ...policyDiff({ before, after: params.content, path: server.path }),
      ...(rootChanged
        ? {
            rootChange: policyDiff({
              before: root.content,
              after: rootAfter,
              path: source.path,
            }).diff,
          }
        : {}),
      ...validation,
    },
  };
}

/**
 * A change to the server's file in its environment's folder. While the
 * file beside the policy for the server's name still holds its rules and
 * the environment has no file of its own, the change moves that file: the
 * environment's file starts from it, with the edit, and the same pull
 * request copies it unchanged into each other environment whose server of
 * this name the caller may change, and removes it once every environment
 * with such a server holds its rules and the built-in environment, whose
 * file it is, has no server of that name. What stays says why, as warnings.
 */
async function environmentChange(
  params: Caller & {
    content: string;
    source: Source;
    server: ServerView;
  },
) {
  const { organizationId, userId, source, server, content } = params;
  const { environment } = server;
  const servers = serverRulesFolderOf(source);
  // The same check Git sync makes on every commit, scope included.
  const shape = includedFileErrors(
    server.path,
    content,
    `${environment.folder}/${servers}`,
  );
  if (shape.length > 0) throw new ApiError(400, shape.join("\n"));
  const state = await serverFilesState({
    organizationId,
    source,
    places: server.places,
  });
  const named = (key: string) => state.names.get(key) ?? null;
  const pathOf = (file: Parameters<typeof ruleFilePath>[1]) =>
    ruleFilePath(state, file);
  const rootPath = serverRulesPath(servers, server.prefix);
  const rootFile = server.rootFile
    ? (state.rootFiles.find((file) => file.path === rootPath) ?? null)
    : null;
  const kept =
    state.environments
      .find((candidate) => candidate.key === environment.key)
      ?.files.get(server.prefix) ?? null;
  const before = kept ?? rootFile?.text ?? "";
  const edits: FolderEdit[] = [
    {
      kind: "serverFile",
      key: environment.key,
      namespace: server.prefix,
      text: content,
    },
  ];
  const warnings: string[] = [];
  let moved: { from: string; removed: boolean; copiedTo: string[] } | null =
    null;
  let validations: ValidationsOutcome | null = null;
  if (rootFile && kept === null) {
    // The environments the move copies the file into: the caller's, then
    // each other one with a server of this name whose file they may change.
    const scope = [environment.key];
    for (const other of state.environments)
      if (
        other.key !== environment.key &&
        other.servers.includes(server.prefix) &&
        (await mayChangeEnvironmentFile({
          organizationId,
          userId,
          server,
          key: other.key,
          level: other.level,
        }))
      )
        scope.push(other.key);
    const plan = await plannedServerFilesMove({
      root: state.root,
      rootFiles: state.rootFiles,
      folder: servers,
      environments: state.environments,
      defaultServers: state.defaultServers,
      defaultName: state.defaultName,
      scope: scope.map((key) => ({ key, prefix: server.prefix })),
      shared: state.shared,
      clientTools: state.clientTools,
    });
    if (!plan)
      throw new ApiError(
        409,
        "A server file beside the policy is not valid TOML, so no rules can move out of it. Someone who may update the Guardrails policy fixes it first.",
      );
    const move = plan.moves.find((entry) => entry.path === rootPath);
    if (!move?.copiedTo.includes(environment.key))
      throw new ApiError(
        409,
        moveRefusal({
          server,
          rootPath,
          policyPath: source.path,
          reasons: move?.kept ?? [],
          named,
          pathOf,
          defaultName: state.defaultName,
        }),
      );
    const removed = plan.removed.includes(rootPath);
    const copiedTo = move.copiedTo.filter((key) => key !== environment.key);
    for (const key of copiedTo) {
      const text = plan.files.get(key)?.get(server.prefix);
      if (text !== undefined)
        edits.push({
          kind: "serverFile",
          key,
          namespace: server.prefix,
          text,
        });
    }
    if (removed) edits.push({ kind: "rootFile", path: rootPath, text: null });
    else {
      const shown = move.kept.some((reason) => reason.kind === "client_tool")
        ? await clientToolsShown({ organizationId, userId })
        : new Set<string>();
      warnings.push(
        `${rootPath} stays in ${state.defaultName}'s policy, and every environment's ${server.name} that holds no rules of its own still follows it: ${move.kept
          .map((reason) =>
            keptReasonText({
              reason,
              named,
              pathOf,
              defaultName: state.defaultName,
              shown,
            }),
          )
          .join(" ")}`,
      );
    }
    moved = {
      from: rootPath,
      removed,
      copiedTo: copiedTo.map((key) => named(key) ?? key),
    };
    // The built-in environment's validations that call this server go
    // along, into each environment its rules move into.
    const along = validationsMoveEdits({
      validations: await repositoryValidations({
        organizationId,
        source,
        places: state,
      }),
      environments: state.environments.map((each) => ({
        key: each.key,
        level: plan.levels.get(each.key) ?? each.level,
        servers: each.servers,
      })),
      defaultServers: state.defaultServers,
      carried: [environment.key, ...copiedTo].map((key) => ({
        key,
        prefix: server.prefix,
      })),
      root: state.root,
      rootFiles: state.rootFiles.filter(
        (file) => !(removed && file.path === rootPath),
      ),
    });
    if (along) {
      edits.push(...along.edits);
      validations = validationsOutcome({
        move: along.move,
        named,
        defaultName: state.defaultName,
      });
    }
  }
  // The file beside the policy is read after the environment's own: while
  // it stays, a rule taken out of the environment's file still applies from it.
  if (rootFile && !moved?.removed) {
    const rootNames = new Set(
      rootToolRules(rootFile.text).map((rule) => String(rule.name)),
    );
    const afterNames = new Set(
      rootToolRules(content).map((rule) => String(rule.name)),
    );
    const lifted = [
      ...new Set(rootToolRules(before).map((rule) => String(rule.name))),
    ].filter((name) => rootNames.has(name) && !afterNames.has(name));
    if (lifted.length > 0 && !afterNames.has(`${server.prefix}__*`))
      warnings.push(
        `${rootPath} still has ${lifted.length === 1 ? "a rule" : "rules"} for ${listedNames(lifted)}, and ${environment.name} reads it after its own file: taking ${lifted.length === 1 ? "that rule" : "those rules"} out of ${server.path} does not lift ${lifted.length === 1 ? "it" : "them"} in ${environment.name} while ${rootPath} stays.`,
      );
  }
  const write = await planFolderWrite({ organizationId, source, edits });
  const checked = await checkFolderWrite({ organizationId, source, write });
  // Every other file the pull request changes: the copies, the removal, and
  // the folder's level and manifest when it starts or includes its files.
  const others = [...write.documents].filter(([path]) => path !== server.path);
  const now =
    others.length > 0
      ? await openappaRepositoryIncludes.read({
          source,
          commit: write.commit,
          paths: others.map(([path]) => path),
        })
      : new Map<string, string>();
  return {
    kind: "environment" as const,
    server,
    source,
    write,
    moved,
    validations,
    view: {
      mcpServer: { id: server.id, name: server.name },
      path: server.path,
      environment: environment.name,
      before,
      after: content,
      ...policyDiff({ before, after: content, path: server.path }),
      ...(moved ? { moved } : {}),
      ...(validations ? { validations } : {}),
      documents: others.map(([path, after]) => {
        const was = now.get(path) ?? "";
        return {
          path,
          change:
            after === null
              ? ("removed" as const)
              : now.has(path)
                ? ("changed" as const)
                : ("added" as const),
          before: was,
          after: after ?? "",
          diff: policyDiff({ before: was, after: after ?? "", path }).diff,
        };
      }),
      valid: checked.valid,
      errors: checked.errors,
      warnings,
    },
  };
}

/**
 * Why the file beside the policy for a server cannot move into its
 * environment's folder with this change, in plain words.
 */
function moveRefusal(params: {
  server: Pick<ServerView, "name" | "prefix" | "environment">;
  rootPath: string;
  policyPath: string;
  reasons: readonly ServerFileKeptReason[];
  named: (key: string) => string | null;
  pathOf: Parameters<typeof keptReasonText>[0]["pathOf"];
  /** The built-in environment's name. */
  defaultName: string;
}): string {
  const { server, rootPath, reasons, named, pathOf, defaultName } = params;
  const { key, name } = server.environment;
  for (const reason of reasons) {
    if (reason.kind === "order" && reason.environment === key)
      return `${server.name}'s rules can't move out of ${rootPath} into ${name}'s folder without changing which rule decides some of its calls: ${reason.after} in ${pathOf(reason.file)} is read before them. Someone who may update the Guardrails policy moves it first.`;
    if (
      reason.kind === "annotator" &&
      !reason.routed &&
      (reason.environment === key || reason.environment === null)
    )
      return `${rootPath} and ${
        reason.file
          ? pathOf(reason.file)
          : reason.environment === null
            ? params.policyPath
            : `${name}'s appa.toml`
      } each declare the annotator ${reason.annotator} differently: rename one of them first.`;
    if (reason.kind === "refused" && reason.environment === key)
      return `${name}'s policy cannot hold ${rootPath}'s rules: ${reason.errors.join(" ")}`;
    if (reason.kind === "aliased")
      return `${rootPath} can't move: the policy's [aliases.mcp] binds ${server.prefix} to ${reason.targets.join(", ")}, so it stands for those servers in every environment. Someone who may update the Guardrails policy changes that binding first.`;
  }
  return `${server.name}'s rules can't move out of ${rootPath} into ${name}'s folder: ${
    reasons.length > 0
      ? reasons
          .map((reason) =>
            keptReasonText({ reason, named, pathOf, defaultName }),
          )
          .join(" ")
      : "the move does not reach it."
  } Someone who may update the Guardrails policy moves them first.`;
}

/**
 * The clients' own tools the caller may see by name: those LLM proxy
 * traffic showed in the agents they may open, every one for an agent admin.
 */
async function clientToolsShown(params: Caller): Promise<ReadonlySet<string>> {
  const { organizationId, userId } = params;
  const known = await ToolModel.findProxyToolNames({
    organizationId,
    userId,
    isAgentAdmin: await hasAnyAgentTypeAdminPermission({
      organizationId,
      userId,
    }),
  });
  return new Set(known.map(({ name }) => name));
}

/**
 * Every `[[policy.tool]]` rule for the server's tools across the policy, in
 * the order its environment reads them: the environment's level, the
 * policy itself, the files the level includes (from its folder), then the
 * files the policy includes, as merged at the accepted commit. A
 * file that cannot be read, or no accepted commit yet, leaves the policies'
 * own rules alone.
 */
async function serverRulesAcross(params: {
  organizationId: string;
  root: string;
  rootPath: string;
  /** The environment's level: its folder, text, and whether the folder exists. */
  level: { folder: string; text: string; exists: boolean } | null;
  /** The names rules reach the server under: see `ruleNamesOf`. */
  prefixes: readonly string[];
}): Promise<
  Array<{ file: string; name: string; rule: Record<string, unknown> }>
> {
  const { level } = params;
  const files = new Map<string, string>();
  if (level) files.set(`${level.folder}/appa.toml`, level.text);
  files.set(params.rootPath, params.root);
  // A level's includes are read from its folder; one with no folder yet
  // includes nothing the repository holds.
  const entries = [
    ...(level?.exists
      ? repositoryIncludePaths(level.text).map(
          (entry) => `${level.folder}/${entry}`,
        )
      : []),
    ...repositoryIncludePaths(params.root),
  ];
  if (entries.length > 0)
    try {
      const read = await openappaRepositoryIncludes.readAccepted({
        organizationId: params.organizationId,
        paths: entries,
      });
      // The level's files first, then the policy's own.
      const levelFiles = [...read].filter(
        ([path]) => level?.exists && path.startsWith(`${level.folder}/`),
      );
      for (const [path, text] of [
        ...levelFiles,
        ...[...read].filter(([path]) => !levelFiles.some(([p]) => p === path)),
      ])
        files.set(path, text);
    } catch (error) {
      if (!(error instanceof ApiError && error.statusCode === 409)) throw error;
    }
  return [...files].flatMap(([file, text]) =>
    rootToolRules(text)
      .filter((rule) =>
        params.prefixes.some((prefix) => governsServerTool(prefix, rule)),
      )
      .map((rule) => ({ file, name: String(rule.name), rule })),
  );
}

/**
 * The rule namespaces that reach a server, by the aliases of the root and
 * of its environment's level: its tool prefix, and a name an alias binds it
 * under.
 */
async function ruleNamesOf(params: {
  organizationId: string;
  root: string;
  server: { prefix: string; environment: { level: string } };
}): Promise<string[]> {
  const { prefix, environment } = params.server;
  return namespacesOf({
    aliases: new Map([
      ...serverAliases(params.root),
      ...serverAliases(environment.level),
    ]),
    server: { prefix, identity: prefix },
  });
}

/** The root's own `[[policy.tool]]` entries, `server` qualifier included. */
function rootToolRules(root: string): Array<Record<string, unknown>> {
  const tools = asRecord(parsePolicyToml(root)?.policy)?.tool;
  return (Array.isArray(tools) ? tools : []).flatMap((entry) => {
    const rule = asRecord(entry);
    return rule ? [rule] : [];
  });
}

/**
 * The policy's authorities and sanitizers, which a server's rules use
 * but never declare: a rule reaches an authority through an attention mark
 * it permits (`requires = { attention = [...] }`), or by its tags, and a
 * sanitizer by its tags. A `tool_output` sanitizer also needs the tool under
 * `[policy.deployment] confined_results`. Names, tags and permits only; the
 * rest of the policy stays with those who may read it.
 */
function organizationHelpers(root: string) {
  const policy = asRecord(parsePolicyToml(root)?.policy) ?? {};
  const helpers = (kind: string) =>
    (Array.isArray(policy[kind]) ? policy[kind] : []).flatMap((entry) => {
      const helper = asRecord(entry);
      return helper && typeof helper.name === "string"
        ? [
            {
              name: helper.name,
              ...(helper.on !== undefined ? { on: helper.on } : {}),
              tags: Array.isArray(helper.tags) ? helper.tags : [],
              permits: helper.permits ?? {},
            },
          ]
        : [];
    });
  return {
    authorities: helpers("authority"),
    sanitizers: helpers("sanitizer"),
  };
}

async function withInclude(root: string, folder: string): Promise<string> {
  try {
    return await withServerRulesFolderIncluded(root, folder);
  } catch (error) {
    throw new ApiError(
      400,
      error instanceof Error ? error.message : String(error),
    );
  }
}

// =============================================================================
// The include that makes the servers' files apply
// =============================================================================

/**
 * Whether the policy file includes the self-service folder, which is what
 * makes each server's file apply: included, or the open pull request that
 * adds the line waits, or neither. Read from the repository, not the accepted
 * copy alone: an include merged but not pulled yet counts, and a pull request
 * left from an earlier folder does not.
 */
export async function selfServiceIncludeState(organizationId: string) {
  const source = await OpenAppaGithubSyncModel.find(organizationId);
  const folder = serverRulesFolderOf(source);
  let situation: IncludeSituation;
  try {
    situation = await includeSituation({ organizationId, source, folder });
  } catch (error) {
    // A repository that cannot be read for now says so, rather than
    // "missing", which would offer to open a pull request that may exist.
    if (!(error instanceof ApiError && error.statusCode === 502)) throw error;
    logger.warn(
      { organizationId, error },
      "OpenAPPA could not read where the self-service include stands",
    );
    return { folder, state: "unknown" as const };
  }
  return situation.state === "pull_open"
    ? { folder, state: situation.state, pull: situation.pull }
    : { folder, state: situation.state };
}

type IncludeSituation =
  | { state: "included" }
  | { state: "pull_open"; pull: { number: number; url: string } }
  | {
      state: "missing";
      /** Our open pull request for another folder, to close before a new one. */
      stale?: { number: number; url: string };
    };

/**
 * Where the folder's include stands, in this order: the accepted policy has
 * it; the synced branch has it, so a sync is queued and nothing is opened;
 * our pull request for it waits; our pull request waits for another folder;
 * nothing.
 */
async function includeSituation(params: {
  organizationId: string;
  source: Awaited<ReturnType<typeof OpenAppaGithubSyncModel.find>>;
  folder: string;
}): Promise<IncludeSituation> {
  const { organizationId, source, folder } = params;
  const root = await guardrailsPolicyService.get(organizationId);
  if (includesServerRulesFolder(root.content, folder))
    return { state: "included" };
  if (
    !source?.interval ||
    !source.repo ||
    !source.path ||
    !source.githubAppConfigId
  )
    return { state: "missing" };
  const repo = source.repo;
  const { token, api } = await githubWriter({
    ...source,
    repo,
    githubAppConfigId: source.githubAppConfigId,
  });
  const base = `${api}/repos/${repo}`;
  // A setup pull request still waiting carries the policy the connect
  // seeded, the folder included when self-service was on: nothing else
  // opens until it merges, and the card points at it meanwhile.
  if (source.setupPullRequestNumber) {
    const setup = await setupPullFor({
      token,
      base,
      number: source.setupPullRequestNumber,
    });
    if (setup) {
      const atSetup = await rootAt({
        token,
        base,
        path: source.path,
        ref: setup.headSha,
      });
      if (atSetup !== null && includesServerRulesFolder(atSetup, folder))
        return {
          state: "pull_open",
          pull: { number: setup.number, url: setup.url },
        };
    }
  }
  const branch =
    source.ref ??
    (await github<{ default_branch: string }>({ token, url: base }))
      .default_branch;
  const atBranch = await rootAt({
    token,
    base,
    path: source.path,
    ref: branch,
  });
  if (atBranch !== null && includesServerRulesFolder(atBranch, folder)) {
    // Merged, not pulled yet: the next pull brings it, so nothing to open.
    await OpenAppaGithubSyncModel.enqueue(organizationId);
    return { state: "included" };
  }
  const pull = await openGithubPullFrom({
    token,
    base,
    repo,
    head: SELF_SERVICE_INCLUDE_BRANCH,
  });
  // A lookup that failed is not an absent pull request: closing or replacing
  // one on that reading would lose a valid pull request to a passing fault.
  if (pull === undefined)
    throw new ApiError(
      502,
      "Could not look for the include pull request on GitHub; try again",
    );
  if (pull === null) return { state: "missing" };
  const atHead = pull.headSha
    ? await rootAt({ token, base, path: source.path, ref: pull.headSha })
    : null;
  return atHead !== null && includesServerRulesFolder(atHead, folder)
    ? { state: "pull_open", pull: { number: pull.number, url: pull.url } }
    : { state: "missing", stale: { number: pull.number, url: pull.url } };
}

/**
 * The setup pull request while it is open: its head to read the seeded
 * policy at, and its page. Merged or closed, there is nothing to point at.
 */
async function setupPullFor(params: {
  token: string;
  base: string;
  number: number;
}): Promise<{
  number: number;
  url: string;
  headSha: string;
  /** Its branch, which an include added later goes onto. */
  headRef: string;
  body: string | null;
} | null> {
  const pull = await github<{
    state?: string;
    html_url?: string;
    body?: string | null;
    head?: { sha?: string; ref?: string };
  }>({
    token: params.token,
    url: `${params.base}/pulls/${params.number}`,
  }).catch(() => {
    throw new ApiError(
      502,
      "Could not read the setup pull request on GitHub; try again",
    );
  });
  return pull.state === "open" && pull.html_url && pull.head?.sha
    ? {
        number: params.number,
        url: pull.html_url,
        headSha: pull.head.sha,
        headRef: pull.head.ref ?? "",
        body: pull.body ?? null,
      }
    : null;
}

/**
 * The policy file's text at `ref`, or null when the ref has none. A read
 * that failed throws: "unreadable" must not pass for "absent".
 */
async function rootAt(params: {
  token: string;
  base: string;
  path: string;
  ref: string;
}): Promise<string | null> {
  const path = params.path.split("/").map(encodeURIComponent).join("/");
  const response = await githubFetch({
    url: `${params.base}/contents/${path}?ref=${encodeURIComponent(params.ref)}`,
    token: params.token,
    accept: "application/vnd.github.raw+json",
  }).catch(() => {
    throw new ApiError(502, "Could not read the policy file from GitHub");
  });
  if (response.status === 404) return null;
  if (!response.ok)
    throw new ApiError(502, `GitHub returned HTTP ${response.status}`);
  return response.text();
}

/**
 * After a source change or a switch that turned self-service on: open the
 * pull request that includes the servers' folder when the policy file lacks
 * it, in the caller's name. A pull request that cannot open does not undo
 * what was saved; the Git sync card offers it again. Shared by the Git sync
 * routes and the repository tools.
 */
export async function withServersIncluded<
  T extends { selfService: { enabled: boolean }; source: unknown },
>(caller: Caller, status: T) {
  if (!status.selfService.enabled) return status;
  try {
    const opened = await ensureSelfServiceInclude(caller);
    if (!opened) return status;
  } catch (error) {
    logger.warn(
      { organizationId: caller.organizationId, error },
      "OpenAPPA could not open the pull request that includes the self-service folder",
    );
    return status;
  }
  return getAppaGithubSync(caller.organizationId);
}

/**
 * Open the pull request that adds `<folder>/*.toml` to the policy file's
 * include list, in the caller's name, when the file lacks it and no such
 * pull request waits. Returns what was opened, or null when nothing was:
 * an include already in place, or on its way, needs no pull request, and
 * one of ours left from an earlier folder is closed first. A setup pull
 * request still waiting takes the include onto its own branch instead, so
 * one pull request brings both. Another caller opening it right now is
 * waited for, up to half a minute, then found; past that, the request
 * answers null and the pull request shows once that caller opens it.
 */
export async function ensureSelfServiceInclude(params: Caller) {
  // A source just saved has no accepted commit yet: pull it now rather than
  // wait for the schedule, so the pull request opens at once.
  const saved = await OpenAppaGithubSyncModel.find(params.organizationId);
  if (saved?.interval && saved.repo && saved.path && !saved.sourceCommit)
    await syncAppaGithubPolicy(params.organizationId);
  const user = await UserModel.getById(params.userId);
  const leased = await withOpenAppaLease({
    key: includeLeaseKey(params.organizationId),
    ttlMs: INCLUDE_LEASE_MS,
    waitMs: INCLUDE_WAIT_MS,
    work: () =>
      openSelfServiceInclude({
        organizationId: params.organizationId,
        requester: user ? { name: user.name, email: user.email } : null,
      }),
  });
  return leased.ran ? leased.value : null;
}

/**
 * After a pull, with self-service on and the include missing: the App
 * proposes it at once, so the Git sync setup lists its pull request waiting
 * rather than a step that asks for one. Another caller opening it right now
 * is left to it, and one someone closed without merging is not opened
 * again: Finish setup still offers it to a person. Returns what was opened,
 * or null.
 */
export async function proposeSelfServiceInclude(organizationId: string) {
  const leased = await withOpenAppaLease({
    key: includeLeaseKey(organizationId),
    ttlMs: INCLUDE_LEASE_MS,
    work: () =>
      openSelfServiceInclude({ organizationId, requester: null, pull: true }),
  });
  return leased.ran ? leased.value : null;
}

/** How long one caller may take to open the include before another may. */
const INCLUDE_LEASE_MS = 2 * TimeInMs.Minute;
/** How long a person's request waits for another caller opening it. */
const INCLUDE_WAIT_MS = 30 * TimeInMs.Second;

function includeLeaseKey(organizationId: string): AllowedCacheKey {
  return `${CacheKey.OpenAppaPolicyCheck}-include-lease-${organizationId}`;
}

async function openSelfServiceInclude(params: {
  organizationId: string;
  /** Who turned self-service on, named on the pull request; none for a pull. */
  requester: { name: string; email: string } | null;
  /**
   * A pull proposes it: the include pull request someone closed without
   * merging is their answer, so it opens again only when a person asks.
   */
  pull?: boolean;
}): Promise<{ number: number; url: string } | null> {
  // A connect that proposed the current policy in a setup pull request has
  // no accepted commit until it merges, and the include changes that
  // policy: it goes onto the setup pull request's branch.
  const pending = await OpenAppaGithubSyncModel.find(params.organizationId);
  if (
    pending?.interval &&
    pending.repo &&
    pending.path &&
    pending.setupPullRequestNumber &&
    !pending.sourceCommit
  ) {
    if (!selfServiceActive(pending)) throw new ApiError(409, SELF_SERVICE_OFF);
    // A setup pull request is a GitHub App's: a token source has none.
    if (!pending.githubAppConfigId) return null;
    return includeInSetupPull({
      source: {
        ...pending,
        repo: pending.repo,
        path: pending.path,
        githubAppConfigId: pending.githubAppConfigId,
      },
      number: pending.setupPullRequestNumber,
      folder: serverRulesFolderOf(pending),
    });
  }
  const source = await requireSource(params.organizationId);
  const folder = serverRulesFolderOf(source);
  const entry = serverRulesInclude(folder);
  const situation = await includeSituation({
    organizationId: params.organizationId,
    source,
    folder,
  });
  if (situation.state !== "missing") return null;
  const root = await guardrailsPolicyService.get(params.organizationId);
  const { token, api } = await githubWriter(source);
  const base = `${api}/repos/${source.repo}`;
  if (
    params.pull &&
    (await pullLeavesInclude({
      organizationId: params.organizationId,
      entry,
      repo: source.repo,
      token,
      base,
    }))
  )
    return null;
  if (situation.stale) {
    await github({
      token,
      url: `${base}/pulls/${situation.stale.number}`,
      method: "PATCH",
      body: {
        state: "closed",
        body: `Closed by ${archestraMcpBranding.appName}: the self-service folder is now \`${folder}/\`, and a new pull request includes it.`,
      },
    });
  }
  const after = await withInclude(root.content, folder);
  const { requester } = params;
  // Git keeps no empty folder: a README starts it, and says what goes there.
  const readme = repositoryPath(source, `${folder}/README.md`);
  const folderExists = await githubFetch({
    url: `${base}/contents/${repositoryPath(source, folder)}?ref=${source.sourceCommit}`,
    token,
  })
    .then((response) => response.ok)
    .catch(() => false);
  const body = [
    `Adds \`${entry}\` to \`${source.path}\`'s include list, so the rules file each MCP server keeps in \`${folder}/\` applies once merged and pulled by Git sync.${folderExists ? "" : ` Starts \`${folder}/\` with a README.`}`,
    "",
    requester
      ? `Requested in ${archestraMcpBranding.appName} by ${requester.name || "an administrator"} (${requester.email}), who turned MCP Guardrails Self-Service on.`
      : `Opened by ${archestraMcpBranding.appName}: MCP Guardrails Self-Service is on, and \`${source.path}\` does not include \`${entry}\` yet.`,
  ].join("\n");
  // A branch left by an earlier, closed pull request would refuse the new ref.
  await deleteBranch({ token, base, head: SELF_SERVICE_INCLUDE_BRANCH });
  return openGithubPull({
    source,
    title: INCLUDE_TITLE,
    message: requester
      ? withRequester(INCLUDE_TITLE, requester.email)
      : INCLUDE_TITLE,
    body,
    files: [
      { path: source.path, content: after },
      ...(folderExists
        ? []
        : [
            {
              path: readme,
              content: serverRulesReadme(folder, source.path),
            },
          ]),
    ],
    head: SELF_SERVICE_INCLUDE_BRANCH,
  });
}

const INCLUDE_TITLE = "Include each MCP server's Guardrails rules file";

/**
 * Whether a pull leaves the include to a person: the newest include pull
 * request on the repository was closed without merging while it still
 * proposed this folder's entry, so someone declined it. GitHub keeps every
 * pull request, so one an earlier version opened counts too. One for an
 * earlier folder declines nothing now, nor does one Archestra closed itself
 * when the folder moved: that close rewrites its body. A history that
 * cannot be read now proves nothing either way: the pull leaves the
 * include, and the next one reads it again.
 */
async function pullLeavesInclude(params: {
  organizationId: string;
  /** The include entry for the current folder, such as `mcp/*.toml`. */
  entry: string;
  repo: string;
  token: string;
  base: string;
}): Promise<boolean> {
  const owner = params.repo.slice(0, params.repo.indexOf("/"));
  const head = encodeURIComponent(`${owner}:${SELF_SERVICE_INCLUDE_BRANCH}`);
  try {
    // Every include pull request GitHub keeps, in whatever order it lists
    // them: the greatest number is the newest.
    let newest:
      | {
          number: number;
          state?: string;
          merged_at?: string | null;
          body?: string | null;
        }
      | undefined;
    for (let page = 1; ; page++) {
      const pulls = await github<
        Array<{
          number?: number;
          state?: string;
          merged_at?: string | null;
          body?: string | null;
        }>
      >({
        token: params.token,
        url: `${params.base}/pulls?state=all&head=${head}&per_page=100&page=${page}`,
      });
      for (const pull of pulls)
        if (
          typeof pull.number === "number" &&
          pull.number > (newest?.number ?? 0)
        )
          newest = { ...pull, number: pull.number };
      if (pulls.length < 100) break;
      if (page === INCLUDE_HISTORY_PAGES)
        throw new Error("Too many include pull requests to read");
    }
    if (
      newest?.state !== "closed" ||
      newest.merged_at ||
      !newest.body?.includes(`Adds \`${params.entry}\``)
    )
      return false;
    logger.info(
      { organizationId: params.organizationId, pull: newest.number },
      "OpenAPPA leaves the include of the self-service folder to a person: its pull request was closed without merging",
    );
    return true;
  } catch (error) {
    logger.warn(
      { organizationId: params.organizationId, error },
      "OpenAPPA could not read the include pull requests; the next pull proposes the include if it is still missing",
    );
    return true;
  }
}

/** The most pages of include pull requests a pull reads, 100 each. */
const INCLUDE_HISTORY_PAGES = 5;

/**
 * Add the include to the setup pull request's branch when the policy it
 * seeds lacks it: the setup pull request then stands for the include until
 * it merges, as it does for a connect with self-service on. Its commit names
 * the requester the setup commit names, or none when that commit names none
 * (one from an earlier version), so the check still reads one requester for
 * the whole pull request. Returns that pull request, or null when it carries
 * the include already or no longer waits.
 */
async function includeInSetupPull(params: {
  source: NonNullable<
    Awaited<ReturnType<typeof OpenAppaGithubSyncModel.find>>
  > & {
    repo: string;
    path: string;
    githubAppConfigId: string;
  };
  number: number;
  folder: string;
}): Promise<{ number: number; url: string } | null> {
  const { source, folder } = params;
  const { token, api } = await githubWriter(source);
  const base = `${api}/repos/${source.repo}`;
  const setup = await setupPullFor({ token, base, number: params.number });
  // Its branch is not on this repository (a fork): nothing to add onto.
  if (!setup?.headRef) return null;
  const seeded = await rootAt({
    token,
    base,
    path: source.path,
    ref: setup.headSha,
  });
  if (seeded === null || includesServerRulesFolder(seeded, folder)) return null;
  const after = await withInclude(seeded, folder);
  const readme = repositoryPath(source, `${folder}/README.md`);
  const folderExists = await githubFetch({
    url: `${base}/contents/${repositoryPath(source, folder)}?ref=${setup.headSha}`,
    token,
  })
    .then((response) => response.ok)
    .catch(() => false);
  const files: ChangedFile[] = [
    { path: source.path, content: after },
    ...(folderExists
      ? []
      : [{ path: readme, content: serverRulesReadme(folder, source.path) }]),
  ];
  const parent = await github<{ tree?: { sha?: string }; message?: string }>({
    token,
    url: `${base}/git/commits/${setup.headSha}`,
  });
  const requester = requesterOf(parent.message);
  const tree = await github<{ sha: string }>({
    token,
    url: `${base}/git/trees`,
    method: "POST",
    body: {
      base_tree: checkedSha(parent.tree?.sha),
      tree: files.map((file) => ({
        path: file.path,
        mode: "100644",
        type: "blob",
        content: file.content,
      })),
    },
  });
  const commit = await github<{ sha: string }>({
    token,
    url: `${base}/git/commits`,
    method: "POST",
    // No author or committer: GitHub signs the commit for the App only then.
    body: {
      message: requester
        ? withRequester(INCLUDE_TITLE, requester)
        : INCLUDE_TITLE,
      tree: checkedSha(tree.sha),
      parents: [setup.headSha],
    },
  });
  // A fast-forward of the setup branch: whoever pushed onto it meanwhile
  // keeps their commit, and this one is refused rather than written over it.
  await github({
    token,
    url: `${base}/git/refs/heads/${setup.headRef}`,
    method: "PATCH",
    body: { sha: checkedSha(commit.sha) },
  });
  await github({
    token,
    url: `${base}/pulls/${setup.number}`,
    method: "PATCH",
    body: {
      body: `${setup.body ? `${setup.body}\n\n` : ""}It also adds \`${serverRulesInclude(folder)}\` to \`${source.path}\`'s include list: MCP Guardrails Self-Service is on, so each MCP server's rules file applies once this merges.`,
    },
  }).catch((error) =>
    logger.warn(
      { organizationId: source.organizationId, error },
      "OpenAPPA could not note the include on the setup pull request",
    ),
  );
  logger.info(
    { organizationId: source.organizationId, pull: setup.number },
    "OpenAPPA added the servers' folder include to the setup pull request",
  );
  return { number: setup.number, url: setup.url };
}

/** What the servers' folder is for, for whoever opens it on GitHub. */
function serverRulesReadme(folder: string, policyPath: string): string {
  const policyFile = policyPath.slice(policyPath.lastIndexOf("/") + 1);
  return [
    "# Guardrails rules per MCP server",
    "",
    `Each MCP server's Guardrails rules live here, one \`<tool prefix>.toml\` file per tool prefix, which \`${policyFile}\` includes through \`${folder}/*.toml\`. A file holds rules only for the tools that carry its prefix, and servers whose tools share a prefix share its file. A rule in \`${policyFile}\` for the same tool wins.`,
    "",
    `The people who may edit a server in the ${archestraMcpBranding.appName} MCP registry change its file through **Edit Guardrails** there, which opens a pull request. A shared file takes edit access to each server shared with a team or the organization. The ${archestraMcpBranding.appName} policy check on each pull request confirms the change.`,
    "",
  ].join("\n");
}

/** The file at the accepted commit, or null when the repository has none. */
async function acceptedFile(params: {
  organizationId: string;
  path: string;
}): Promise<string | null> {
  try {
    const files = await openappaRepositoryIncludes.readAccepted({
      organizationId: params.organizationId,
      paths: [params.path],
    });
    return files.get(params.path) ?? null;
  } catch (error) {
    // No accepted commit yet: there is no file to read.
    if (error instanceof ApiError && error.statusCode === 409) return null;
    throw error;
  }
}

function repositoryView(
  source: Awaited<ReturnType<typeof OpenAppaGithubSyncModel.find>>,
) {
  return source?.interval && source.repo && source.path && source.sourceCommit
    ? {
        repo: source.repo,
        branch: source.ref,
        policyFile: source.path,
        commit: source.sourceCommit,
        provider: source.gitlabTokenId ? "gitlab" : "github",
      }
    : null;
}

/** The refusal every server rules tool gives while self-service is off. */
const SELF_SERVICE_OFF =
  "MCP Guardrails Self-Service is off, so server rules cannot be read or proposed here. An administrator turns it on under Settings → Guardrails → Git sync.";

async function requireSource(organizationId: string) {
  const source = await OpenAppaGithubSyncModel.find(organizationId);
  if (!source?.interval || !source.repo || !source.path || !source.sourceCommit)
    throw new ApiError(
      409,
      "Git sync is not set up, so server rules cannot be proposed. An administrator sets it up under Settings → Guardrails.",
    );
  if (!selfServiceActive(source)) throw new ApiError(409, SELF_SERVICE_OFF);
  return {
    ...source,
    repo: source.repo,
    path: source.path,
    sourceCommit: source.sourceCommit,
  };
}

/**
 * A GitHub App source that syncs and has an accepted commit, with
 * self-service or without: the one whose pull requests the App checks and
 * merges. Null otherwise.
 */
async function appSource(organizationId: string): Promise<Source | null> {
  const source = await OpenAppaGithubSyncModel.find(organizationId);
  if (
    !source?.interval ||
    !source.repo ||
    !source.path ||
    !source.sourceCommit ||
    !source.githubAppConfigId
  )
    return null;
  return {
    ...source,
    repo: source.repo,
    path: source.path,
    sourceCommit: source.sourceCommit,
  };
}

type Source = NonNullable<
  Awaited<ReturnType<typeof OpenAppaGithubSyncModel.find>>
> & { repo: string; path: string; sourceCommit: string };
/** A file the commit writes, or removes when its content is null. */
type ChangedFile = { path: string; content: string | null };

/**
 * One commit on a new branch from the accepted commit, then a pull request
 * into the source branch: the repository's review sees exactly the change.
 */
export async function openGithubPull(params: {
  source: Source;
  title: string;
  /** The commit message: the title, and who asked. */
  message: string;
  body: string;
  files: ChangedFile[];
  head: string;
}) {
  const { source } = params;
  const { token, api } = await githubWriter(source);
  const base = `${api}/repos/${source.repo}`;
  const branch =
    source.ref ??
    (await github<{ default_branch: string }>({ token, url: base }))
      .default_branch;
  const commit = await github<{ tree?: { sha?: string } }>({
    token,
    url: `${base}/git/commits/${source.sourceCommit}`,
  });
  const tree = await github<{ sha: string }>({
    token,
    url: `${base}/git/trees`,
    method: "POST",
    body: {
      base_tree: checkedSha(commit.tree?.sha),
      // A null sha removes the file from the tree.
      tree: params.files.map((file) => ({
        path: file.path,
        mode: "100644",
        type: "blob",
        ...(file.content === null ? { sha: null } : { content: file.content }),
      })),
    },
  });
  const created = await github<{ sha: string }>({
    token,
    url: `${base}/git/commits`,
    method: "POST",
    // No author or committer: GitHub signs the commit for the App only then.
    body: {
      message: params.message,
      tree: checkedSha(tree.sha),
      parents: [source.sourceCommit],
    },
  });
  await github({
    token,
    url: `${base}/git/refs`,
    method: "POST",
    body: { ref: `refs/heads/${params.head}`, sha: checkedSha(created.sha) },
  });
  let answered = false;
  try {
    const pull = await githubJson<{ number: number; html_url: string }>({
      token,
      url: `${base}/pulls`,
      method: "POST",
      body: {
        title: params.title,
        body: params.body,
        head: params.head,
        base: branch,
      },
      errors: (response) => {
        answered = true;
        return githubPolicyChangeErrors(response);
      },
    });
    return { number: pull.number, url: pull.html_url };
  } catch (error) {
    // Without GitHub's answer the pull request may have opened all the same.
    const opened = answered
      ? null
      : await openGithubPullFrom({
          token,
          base,
          repo: source.repo,
          head: params.head,
        });
    if (opened) return opened;
    // A lookup that failed too leaves the branch: it may hold a pull request.
    if (opened === null) await deleteBranch({ token, base, head: params.head });
    throw error;
  }
}

/** Remove a rules branch whose pull request did not open; a failure is logged. */
async function deleteBranch(params: {
  token: string;
  base: string;
  head: string;
}) {
  const response = await githubFetch({
    url: `${params.base}/git/refs/heads/${params.head}`,
    token: params.token,
    method: "DELETE",
  }).catch(() => null);
  if (!response?.ok)
    logger.warn(
      { status: response?.status, head: params.head },
      "OpenAPPA could not delete a rules branch whose pull request did not open",
    );
}

async function githubWriter(
  source: Pick<
    Source,
    "organizationId" | "repo" | "githubPatId" | "githubAppConfigId"
  >,
  /** What the job needs besides writing contents and pull requests. */
  more: { checks?: "read" } = {},
) {
  const { token, api } = await resolveOpenAppaGithubAccess(source, {
    contents: "write",
    pull_requests: "write",
    ...more,
  });
  if (!token)
    throw new ApiError(
      409,
      "The policy repository is read without a credential, so no pull request can be opened. An administrator connects a GitHub App in Git sync.",
    );
  return { token, api };
}

function checkedSha(sha: unknown): string {
  if (typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha))
    throw new ApiError(502, "GitHub returned an invalid object");
  return sha;
}

async function github<T = unknown>(params: {
  token: string;
  url: string;
  method?: "GET" | "POST" | "PATCH";
  body?: object;
  signal?: AbortSignal;
}): Promise<T> {
  return githubJson<T>({ ...params, errors: githubPolicyChangeErrors });
}
