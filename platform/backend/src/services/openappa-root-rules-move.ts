import { randomUUID } from "node:crypto";
import {
  catalogToolPrefix,
  isBuiltInCatalogId,
  PLAYWRIGHT_MCP_SERVER_NAME,
} from "@archestra/shared";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import { hasAnyAgentTypeAdminPermission, userHasPermission } from "@/auth";
import GuardrailsPolicyModel, {
  revisionsStampAfter,
} from "@/models/guardrails-policy";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import OpenAppaGithubSyncModel from "@/models/openappa-github-sync";
import OpenAppaPolicyTestsModel from "@/models/openappa-policy-tests";
import ToolModel from "@/models/tool";
import UserModel from "@/models/user";
import { openappaBatteriesService } from "@/openappa/batteries";
import { environmentPolicyPath } from "@/openappa/environment-folders";
import { serverAliases } from "@/openappa/environment-identities";
import {
  DEFAULT_ENVIRONMENT_KEY,
  environmentKey,
} from "@/openappa/environment-key";
import type { HeldRules } from "@/openappa/folder-carry-over";
import { heldRulesGivingWay } from "@/openappa/level-carry-over";
import { policyChangeBranch, withRequester } from "@/openappa/policy-text";
import {
  type KeptReason,
  type MoveEnvironment,
  type MovedRule,
  plannedRootRulesMove,
} from "@/openappa/root-rules-move";
import {
  plannedServerFilesMove,
  type ServerFileMove,
} from "@/openappa/server-files-move";
import {
  localValidationFolder,
  validationPlace,
} from "@/openappa/validation-environments";
import { plannedValidationsMove } from "@/openappa/validations-move";
import {
  defaultEnvironmentName,
  GUARDRAILS_REVISION_CONFLICT,
  guardrailsPolicyService,
} from "@/services/guardrails-policy";
import {
  checkFolderWrite,
  type FolderSource,
  type FolderWrite,
  openFolderPull,
  planFolderWrite,
} from "@/services/openappa-environment-folder-writes";
import {
  environmentsList,
  keptReasonText,
  repositoryValidations,
  ruleFilePath,
  rulesMoveEdits,
  sentenceStart,
  serverFilesState,
  uncoveredUntil,
  type ValidationsOutcome,
  validationsMoveEdits,
  validationsMoveLines,
  validationsOutcome,
} from "@/services/openappa-environments-move";
import {
  openappaRepositoryIncludes,
  repositoryPath,
} from "@/services/openappa-github-access";
import {
  assertBranchAtAcceptedCommit,
  checkedPullUrl,
  pullRequestFollowUp,
  sourceChanged,
} from "@/services/openappa-policy-change";
import { ApiError } from "@/types";
import {
  type PolicyTestFile,
  PolicyTestFileSchema,
  PolicyTestFilesSchema,
} from "@/types/openappa-policy-tests";

/**
 * Moving the policy's rules for MCP servers into the other environments' own
 * policies, for every server, one environment's or one server's. The policy
 * is the built-in environment's, which every other environment follows, so
 * the rules for that environment's own servers are in their place and stay.
 * `root-rules-move.ts` says what moves and what stays: nothing a call is
 * ruled by changes.
 *
 * A preview plans the move from the policy as it stands and checks each text
 * it changes as a save would. The move plans it again, and goes ahead only
 * while every text is at the revision the preview read: it saves each
 * environment's policy, then the policy itself, and composes the policy
 * again. The environments' copies are in before the rules leave the policy,
 * so no call goes unruled in between. Whoever moves the rules may change the
 * policy of each environment the move writes to. A rule for a client's own
 * tool LLM proxy traffic has shown stays in the policy, which alone rules
 * that tool.
 *
 * With Git sync the policies are files in the policy repository, read at the
 * commit Git sync accepted: the policy's `appa.toml` and the MCP servers'
 * files it includes, and each environment's folder. The rules written in the
 * policy's `appa.toml` move as above; its servers' files move into the
 * environments' folders as `server-files-move.ts` says.
 * The move is one pull request from that commit (a merge request on GitLab),
 * so the copies and the removals apply together once it merges, and it goes
 * ahead only while Git sync is still at the commit its preview read.
 */

/** Whose rules move: one MCP server's, one environment's, or, with neither, every server's. */
export type RootRulesMoveScope = {
  mcpServerId?: string | null;
  /**
   * With `mcpServerId`: the rules move for every environment's server of
   * that server's name, so they leave the policy in the same move.
   */
  everyEnvironment?: boolean | null;
  /**
   * The environment's id. The built-in environment's rules are in the
   * policy itself, so naming it is refused: nothing moves for it.
   */
  environment?: string | null;
};

/** One policy text the move changes; with Git sync, one file of the policy repository. */
export type MovedPolicyDocument = {
  /** The environment whose own policy it is; null for the policy itself. */
  environment: { id: string; name: string } | null;
  /** With Git sync: the file's path from the repository's root. */
  path: string;
  /**
   * The revision the move replaces, or, once it moved, the one it saved.
   * With Git sync: the revision of the policy the file belongs to.
   */
  revision: number;
  /** Once it moved: the revision it replaced. */
  previousRevision?: number;
  /** With Git sync: a file the move adds to the repository, or removes from it. */
  file?: "new" | "removed";
  before: string;
  after: string;
  valid: boolean;
  errors: string[];
  warnings: string[];
};

export type RootRulesMovePlan = {
  documents: MovedPolicyDocument[];
  /**
   * The rules that leave the policy, and the environments they go to; with
   * Git sync also its servers' files that leave, by path.
   */
  moved: Array<{ rule: string; to: string[] }>;
  /** The rules (or servers' files) that stay in it, the environments that get a copy, and why each stays. */
  kept: Array<{ rule: string; copiedTo: string[]; reasons: string[] }>;
  /** With Git sync: the commit of the policy repository the move was planned on. */
  commit?: string;
  /**
   * The built-in environment's validations that call a server whose rules
   * move: those copied into the environments' own validations, those that
   * leave the built-in environment's, and those that stay and why. Without
   * Git sync,
   * `version` is the saved validations' version the move was planned on.
   */
  validations?: ValidationsOutcome & { version?: string };
};

/** A move with Git sync: the pull request that carries it. */
type RootRulesMovePull = RootRulesMovePlan & {
  delivery: "pull_request";
  number: number;
  url: string;
  autoMerge: boolean;
  instruction: string;
};

type Caller = { organizationId: string; userId: string };

/** What moving these rules would change, each text checked as its save checks it. Saves nothing. */
export async function previewRootRulesMove(
  params: Caller & { scope: RootRulesMoveScope },
): Promise<RootRulesMovePlan> {
  const source = await gitSyncSource(params.organizationId);
  if (!source) {
    const { suite: _suite, ...plan } = await plannedMove(params);
    return plan;
  }
  const { write: _write, ...plan } = await plannedRepositoryMove({
    ...params,
    source,
  });
  return plan;
}

/**
 * Move the rules as previewed. `revisions` are the documents' revisions the
 * preview returned: the move refuses to go ahead once any text changed since.
 * With Git sync, `commit` is the commit the preview returned, and the move is
 * one pull request from it.
 */
export async function moveRootRules(
  params: Caller & {
    scope: RootRulesMoveScope;
    revisions: ReadonlyArray<{ environment: string | null; revision: number }>;
    commit?: string | null;
    /** Without Git sync: the preview's `validations.version`, when it had one. */
    validationsVersion?: string | null;
  },
): Promise<RootRulesMovePlan | RootRulesMovePull> {
  const { organizationId, userId } = params;
  const source = await gitSyncSource(organizationId);
  if (source) return moveThroughRepository({ ...params, source });
  // Previewed with Git sync, which has stopped since.
  if (params.commit) throw new ApiError(409, STALE);
  // Taken before the move is planned, and kept current with the move's own
  // writes: a document anyone else writes meanwhile stops the move, also one
  // the move has saved already, so the rules never leave the policy while an
  // environment's copy of them has changed.
  let stamp = await GuardrailsPolicyModel.revisionsStamp(organizationId);
  const { suite, ...plan } = await plannedMove(params);
  assertPreviewed(plan.documents, params.revisions);
  // The validations the preview showed are the ones that go along.
  if ((params.validationsVersion ?? null) !== (suite?.version ?? null))
    throw new ApiError(409, STALE_VALIDATIONS);
  const errors = plan.documents.flatMap((document) =>
    document.errors.map((error) => `${document.path}: ${error}`),
  );
  if (errors.length > 0) throw new ApiError(400, errors.join("\n"));

  const saved: MovedPolicyDocument[] = [];
  // The validations are saved last, with the policy itself when it changes:
  // a move that stops before leaves them where they were, as the rules that
  // stayed still need.
  const validation = suite
    ? { expectedVersion: suite.version, files: suite.files }
    : undefined;
  try {
    // The environments' copies first: the rules leave the policy last.
    for (const document of [
      ...plan.documents.filter((each) => each.environment !== null),
      ...plan.documents.filter((each) => each.environment === null),
    ]) {
      const written = document.environment
        ? await guardrailsPolicyService.saveLevel({
            organizationId,
            userId,
            environment: document.environment.id,
            content: document.after,
            expectedRevision: document.revision,
            revisionsStamp: stamp,
          })
        : await guardrailsPolicyService.update({
            organizationId,
            userId,
            content: document.after,
            expectedRevision: document.revision,
            validation,
            revisionsStamp: stamp,
          });
      stamp = revisionsStampAfter(stamp, {
        environmentRef:
          "environmentRef" in written ? written.environmentRef : null,
        revision: written.revision,
      });
      saved.push({
        ...document,
        revision: written.revision,
        previousRevision: document.revision,
        warnings: written.warnings,
      });
    }
    if (
      suite &&
      !plan.documents.some((document) => document.environment === null) &&
      !(await OpenAppaPolicyTestsModel.saveLocal({
        organizationId,
        files: suite.files,
        expectedVersion: suite.version,
      }))
    )
      throw new ApiError(
        409,
        saved.length > 0 ? STOPPED_AT_VALIDATIONS : STALE_VALIDATIONS,
      );
  } catch (error) {
    if (
      error instanceof ApiError &&
      error.internalCode === GUARDRAILS_REVISION_CONFLICT
    )
      throw new ApiError(409, saved.length > 0 ? STOPPED : STALE);
    throw error;
  } finally {
    if (saved.length > 0)
      await openappaBatteriesService.recompileOrganizations([organizationId]);
  }
  // The version the preview named is the one the move replaced.
  if (!plan.validations) return { ...plan, documents: saved };
  const { version: _replaced, ...validations } = plan.validations;
  return { ...plan, validations, documents: saved };
}

/** One policy text as a server's move leaves it, beside the text it replaces. */
type MovedText = { content: string; previous: string; revision: number };

/**
 * What an MCP server that left the built-in environment takes along, as the
 * move of that one server's rules: the policy of the environment it is in
 * now with the rules the policy itself holds for it, and the policy itself
 * without those no other server still follows there. Either is null when it
 * stays as it is, as is the whole of it for a policy written in a way its
 * rules cannot be taken out of. `root-rules-move.ts` says which rule is
 * copied and which one leaves.
 *
 * Where the environment's policy holds rules of its own for one of the
 * server's tools that the policy itself rules another way, `choice` is set:
 * whoever moves the server says which stand there (`held`). Not where a
 * line binds the server's name to another server, whose rules those are,
 * nor where they are written in a way they could not be taken out of. Kept,
 * or unanswered, the environment's own are read first there, as before the
 * move. Replaced, they give way to the policy's, so its calls are ruled as
 * they were in the built-in environment; the rules for its other tools stay.
 *
 * It asks for no permission of its own: whoever moves the server carries
 * its guardrails along, as with a move between two other environments.
 */
export async function plannedRulesOfServerLeavingDefault(params: {
  organizationId: string;
  /** The environment the server is in now, by its key. */
  environment: string;
  /** The server's tool prefix. */
  prefix: string;
  /** The server by its id, while it is still in the built-in environment: the move is planned as if made. */
  before?: string;
  /** Which rules stand where the environment's policy holds its own for the server's tools. */
  held?: HeldRules;
}): Promise<{
  level: MovedText | null;
  root: MovedText | null;
  /** Whether the environment's policy holds rules for its tools that the policy rules another way. */
  choice: boolean;
} | null> {
  const { organizationId, environment, prefix } = params;
  const state = await policiesAsMoved(
    organizationId,
    params.before ? { catalogId: params.before, environment } : undefined,
  );
  const stored = state.stored[state.keys.indexOf(environment)];
  const own = stored?.content ?? "";
  // A name a line binds there stands for another server, whose rules are
  // not this one's to replace; and rules that could not be taken out could
  // not give way. Either way, its own are read first there, as before.
  const giving =
    serverAliases(own).has(prefix) ||
    serverAliases(state.root.content).has(prefix)
      ? null
      : heldRulesGivingWay({
          held: [own],
          brought: [state.root.content],
          prefix,
        });
  const choice = giving?.changed === true;
  const level =
    params.held === "replace" && choice ? (giving?.held[0] ?? own) : own;
  const move = plannedRootRulesMove({
    root: state.root.content,
    environments: state.environments.map((each) =>
      each.key === environment ? { ...each, level } : each,
    ),
    defaultServers: state.defaultServers,
    defaultName: state.defaultName,
    scope: [{ key: environment, prefix }],
    shared: SHARED_SERVERS,
    clientTools: state.clientTools,
  });
  if (move === null) return null;
  // The rules that gave way are taken out even where nothing is copied in.
  const after = move.levels.get(environment) ?? level;
  return {
    level:
      after === own || !stored
        ? null
        : {
            content: after,
            previous: stored.content,
            revision: stored.revision,
          },
    root:
      move.root === state.root.content
        ? null
        : {
            content: move.root,
            previous: state.root.content,
            revision: state.root.revision,
          },
    choice,
  };
}

// ===

const STALE_VALIDATIONS =
  "The saved validations are not the ones the move was previewed with: they changed since, or the preview's `validations.version` was not passed as `move.validationsVersion`. Preview the move again and pass it.";

const STALE =
  "The Guardrails policy changed since the move was previewed. Preview the move again.";

const STOPPED =
  "The Guardrails policy changed while the rules were being moved, so the move stopped. The environments' policies saved so far hold copies of the rules, which rule calls as before. Preview the move again to finish it.";

const STOPPED_AT_VALIDATIONS =
  "The saved validations changed while the rules were being moved, so the move stopped before it copied them. The environments' policies saved so far hold copies of the rules, which rule calls as before, and the validations are where they were. Preview the move again to finish it.";

const UNMOVABLE =
  "The policy is written in a way the move cannot take its rules out of. Move them by changing each environment's policy instead.";

const PULL_TITLE =
  "Move the policy's MCP server rules into the environments' own policies";

/**
 * Next steps for a GitLab merge request, which carries no policy check to
 * follow, as a change to the policy itself there.
 */
const MERGED_BY_PEOPLE =
  "Give the user the link. The change applies once someone with write access merges it on GitLab and Git sync pulls it.";

/**
 * The organization's Git sync source with the commit it accepted, or null
 * without Git sync. Refused while it has no repository file or accepted
 * commit to plan on.
 */
async function gitSyncSource(
  organizationId: string,
): Promise<FolderSource | null> {
  const row = await OpenAppaGithubSyncModel.find(organizationId);
  if (!row?.interval) return null;
  if (!row.repo || !row.path)
    throw new ApiError(
      409,
      "Connect a Git credential and policy file before proposing changes.",
    );
  if (!row.sourceCommit)
    throw new ApiError(
      409,
      `${row.gitlabTokenId ? "GitLab" : "GitHub"} has changed since the last policy sync. Sync the policy, then review the new revision.`,
    );
  return {
    ...row,
    repo: row.repo,
    path: row.path,
    sourceCommit: row.sourceCommit,
  };
}

/**
 * Refuse a move whose documents are not those the preview returned: each
 * policy a document belongs to, at the same revision, and no other.
 */
function assertPreviewed(
  documents: readonly MovedPolicyDocument[],
  revisions: ReadonlyArray<{ environment: string | null; revision: number }>,
) {
  const previewed = new Map(
    revisions.map((entry) => [
      entry.environment === null ? null : environmentKey(entry.environment),
      entry.revision,
    ]),
  );
  const policies = new Set(
    documents.map((document) => document.environment?.id ?? null),
  );
  if (
    previewed.size !== policies.size ||
    documents.some(
      (document) =>
        previewed.get(document.environment?.id ?? null) !== document.revision,
    )
  )
    throw new ApiError(409, STALE);
}

/** The move from the policy as it stands: the texts it changes, checked, and what becomes of each rule. */
async function plannedMove(
  params: Caller & { scope: RootRulesMoveScope },
): Promise<
  RootRulesMovePlan & {
    /** The saved validations as the move leaves them, when it changes them. */
    suite: { version: string; files: PolicyTestFile[] } | null;
  }
> {
  const { organizationId, userId } = params;
  const [
    {
      root,
      catalogs,
      told,
      defaultServers,
      keys,
      stored,
      environments,
      clientTools,
      defaultName,
    },
    readable,
  ] = await Promise.all([
    policiesAsMoved(organizationId),
    guardrailsPolicyService.listEnvironments({ organizationId, userId }),
  ]);
  const names = new Map(readable.map(({ id, name }) => [id, name]));
  const scope = await scopeOf({
    ...params,
    catalogs,
    told,
    readable: names,
    defaultName,
  });

  const move = plannedRootRulesMove({
    root: root.content,
    environments,
    defaultServers,
    defaultName,
    scope: scope.servers,
    everything: scope.everything,
    shared: SHARED_SERVERS,
    clientTools,
  });
  if (move === null) throw new ApiError(409, UNMOVABLE);
  for (const key of move.levels.keys())
    await guardrailsPolicyService.requireEnvironment({
      organizationId,
      userId,
      environment: key,
      change: true,
    });

  const changed = [
    ...readable.flatMap(({ id, name }) => {
      const after = move.levels.get(id);
      const level = stored[keys.indexOf(id)];
      return after === undefined || !level
        ? []
        : [
            {
              environment: { id, name },
              path: environmentPolicyPath(name),
              revision: level.revision,
              before: level.content,
              after,
            },
          ];
    }),
    ...(move.root === root.content
      ? []
      : [
          {
            environment: null,
            path: ROOT_PATH,
            revision: root.revision,
            before: root.content,
            after: move.root,
          },
        ]),
  ];
  const documents = await Promise.all(
    changed.map(async (document) => ({
      ...document,
      ...(document.environment
        ? await guardrailsPolicyService.validateLevel(document.after, {
            organizationId,
            environment: document.environment.id,
            previous: document.before,
          })
        : await guardrailsPolicyService.validate(document.after, {
            organizationId,
            previous: document.before,
            lineWarnings: false,
          })),
    })),
  );

  const named = (key: string) => names.get(key) ?? null;
  const shown = await clientToolsShown({
    organizationId,
    userId,
    tools: clientToolsKept(move.rules),
  });
  const validations = await localValidationsMove({
    organizationId,
    environments: environments.map((environment) => ({
      key: environment.key,
      level: move.levels.get(environment.key) ?? environment.level,
      servers: environment.servers,
    })),
    defaultServers,
    carried: carriedWhereChangeable(move.carried, readable),
    root: move.root,
    named,
    defaultName,
  });
  return {
    documents,
    ...rulesOutcome({ rules: move.rules, named, shown, defaultName }),
    ...(validations ? { validations: validations.outcome } : {}),
    suite: validations?.suite ?? null,
  };
}

const ROOT_PATH = "organization.appa.toml";

/** The built-in servers, which serve every environment: only the policy itself rules their calls. */
const SHARED_SERVERS = [
  archestraMcpBranding.serverName,
  PLAYWRIGHT_MCP_SERVER_NAME,
];

/**
 * The policy and every other environment's own policy with its live MCP
 * servers, as a move of the policy's rules reads them.
 */
async function policiesAsMoved(
  organizationId: string,
  /** One MCP server read in the environment it is about to move to. */
  relocated?: { catalogId: string; environment: string },
) {
  const root = await guardrailsPolicyService.get(organizationId);
  const [{ levels }, catalogs, clientTools, defaultName] = await Promise.all([
    guardrailsPolicyService.levels({
      organizationId,
    }),
    InternalMcpCatalogModel.findWithEnvironment(organizationId),
    ToolModel.findClientToolNames(organizationId),
    defaultEnvironmentName(organizationId),
  ]);
  const told = new Map(levels.map((level) => [level.key, level.servers]));
  // The built-in environment's servers are ruled by the policy itself. So
  // is a server whose prefix composition cannot tell apart, wherever it is.
  const defaultServers: string[] = [];
  const untold = new Map<string, string[]>();
  for (const server of catalogs) {
    const moving = server.id === relocated?.catalogId;
    const key = moving
      ? relocated.environment
      : environmentKey(server.environmentId);
    const prefix = catalogToolPrefix(server);
    if (!prefix) continue;
    if (key === DEFAULT_ENVIRONMENT_KEY) defaultServers.push(prefix);
    // Composition has not read it there yet: it will tell it by its prefix,
    // unless the prefix reads as a tool's or an environment's server's name.
    else if (moving && !prefix.includes("__") && !prefix.includes("."))
      told.set(key, [...new Set([...(told.get(key) ?? []), prefix])]);
    else if (!told.get(key)?.includes(prefix))
      untold.set(key, [...(untold.get(key) ?? []), prefix]);
  }
  const keys = [...new Set([...told.keys(), ...untold.keys()])].sort();
  const stored = await Promise.all(
    keys.map((key) =>
      guardrailsPolicyService.getLevel({ organizationId, environment: key }),
    ),
  );
  const environments: MoveEnvironment[] = keys.map((key, index) => ({
    key,
    level: stored[index]?.content ?? "",
    servers: told.get(key) ?? [],
    untold: untold.get(key) ?? [],
  }));
  return {
    root,
    catalogs,
    told,
    defaultServers,
    keys,
    stored,
    environments,
    clientTools: new Set(clientTools),
    defaultName,
  };
}

/**
 * The pairs whose validations go along: those of environments the caller
 * may change. A rule can leave the policy for a copy an environment the
 * caller only reads held already; a validation is a file of that
 * environment's own, so none is written there, and the built-in
 * environment's stays where it is.
 */
function carriedWhereChangeable(
  carried: ReadonlyArray<{ key: string; prefix: string }>,
  readable: ReadonlyArray<{ id: string; canUpdate: boolean }>,
): Array<{ key: string; prefix: string }> {
  const changeable = new Set(
    readable.filter((environment) => environment.canUpdate).map(({ id }) => id),
  );
  return carried.filter(({ key }) => changeable.has(key));
}

/**
 * With Git sync: move the rules as previewed, as one pull request from the
 * commit the preview read. It takes what a change to the policy itself
 * takes there, a Git credential and the permission to read it, and a
 * branch still at that commit; and, as the move without Git sync, the
 * permission to change each environment whose folder it writes to.
 */
async function moveThroughRepository(
  params: Caller & {
    scope: RootRulesMoveScope;
    revisions: ReadonlyArray<{ environment: string | null; revision: number }>;
    commit?: string | null;
    source: FolderSource;
  },
): Promise<RootRulesMovePull> {
  const { organizationId, userId, source } = params;
  if (!(source.githubAppConfigId || source.githubPatId || source.gitlabTokenId))
    throw new ApiError(
      409,
      "Connect a Git credential and policy file before proposing changes.",
    );
  if (!(await userHasPermission(userId, organizationId, "credential", "read")))
    throw new ApiError(403, "GitHub credential read permission is required");
  // A pull since the preview brought another commit: what the preview
  // showed is not what the pull request would change.
  if (params.commit !== source.sourceCommit) throw new ApiError(409, STALE);
  const web = await assertBranchAtAcceptedCommit(source);
  const { write, ...plan } = await plannedRepositoryMove(params);
  assertPreviewed(plan.documents, params.revisions);
  const errors = plan.documents.flatMap((document) =>
    document.errors.map((error) => `${document.path}: ${error}`),
  );
  if (errors.length > 0) throw new ApiError(400, errors.join("\n"));
  if (!write || write.files.length === 0)
    throw new ApiError(
      400,
      "Nothing is left to move, so the policy repository stays as it is.",
    );
  // Planning read the repository: a pull meanwhile would leave the pull
  // request on files nobody previewed.
  if (sourceChanged(await OpenAppaGithubSyncModel.find(organizationId), source))
    throw new ApiError(409, STALE);
  // The commit names the person who asked, as one on the policy itself
  // does.
  const requester = await UserModel.getById(userId);
  const pull = await openFolderPull({
    organizationId,
    source,
    write,
    title: PULL_TITLE,
    body: pullBody(plan, await defaultEnvironmentName(organizationId)),
    message: requester
      ? withRequester(PULL_TITLE, requester.email)
      : PULL_TITLE,
    head: policyChangeBranch(randomUUID()),
  });
  return {
    ...plan,
    delivery: "pull_request",
    number: pull.number,
    url:
      web === null
        ? pull.url
        : checkedPullUrl({
            url: pull.url,
            web,
            repo: source.repo,
            number: pull.number,
          }),
    ...(source.gitlabTokenId
      ? { autoMerge: false, instruction: MERGED_BY_PEOPLE }
      : pullRequestFollowUp({ organizationId, source })),
  };
}

/**
 * The move with Git sync, from the policy repository at the commit Git sync
 * accepted: the rules written in the policy's `appa.toml` move into the
 * environments' own as without Git sync, then its servers' files into
 * the environments' folders, read as the first part leaves them. The
 * documents are the files the write changes, by their repository paths,
 * checked as the pull after its merge will check them.
 */
async function plannedRepositoryMove(
  params: Caller & { scope: RootRulesMoveScope; source: FolderSource },
): Promise<RootRulesMovePlan & { commit: string; write: FolderWrite | null }> {
  const { organizationId, userId, source } = params;
  const [state, root, catalogs, readable] = await Promise.all([
    serverFilesState({ organizationId, source }),
    guardrailsPolicyService.get(organizationId),
    InternalMcpCatalogModel.findWithEnvironment(organizationId),
    guardrailsPolicyService.listEnvironments({ organizationId, userId }),
  ]);
  const told = new Map(
    state.environments.map((environment) => [
      environment.key,
      environment.servers,
    ]),
  );
  const names = new Map(readable.map(({ id, name }) => [id, name]));
  const { defaultName, defaultServers } = state;
  const scope = await scopeOf({
    ...params,
    catalogs,
    told,
    readable: names,
    defaultName,
  });

  const inline = plannedRootRulesMove({
    root: state.root,
    environments: state.environments.map(
      ({ key, level, servers, untold }): MoveEnvironment => ({
        key,
        level,
        servers,
        untold,
      }),
    ),
    defaultServers,
    defaultName,
    scope: scope.servers,
    everything: scope.everything,
    shared: state.shared,
    clientTools: state.clientTools,
  });
  if (inline === null) throw new ApiError(409, UNMOVABLE);
  const files = await plannedServerFilesMove({
    root: inline.root,
    rootFiles: state.rootFiles,
    folder: state.servers,
    environments: state.environments.map((environment) => ({
      ...environment,
      level: inline.levels.get(environment.key) ?? environment.level,
    })),
    defaultServers,
    defaultName,
    scope: scope.servers,
    everything: scope.everything,
    shared: state.shared,
    clientTools: state.clientTools,
  });
  if (files === null)
    throw new ApiError(
      409,
      "An MCP server's rules file the policy includes is not valid TOML, so the move cannot read it. Fix the file, then preview the move again.",
    );
  // Each environment's policy as both parts leave it, and every file the
  // move writes or removes.
  const { levels, edits } = rulesMoveEdits({
    source,
    root: state.root,
    inline,
    files,
  });
  for (const key of [...new Set([...levels.keys(), ...files.files.keys()])])
    await guardrailsPolicyService.requireEnvironment({
      organizationId,
      userId,
      environment: key,
      change: true,
    });

  // The built-in environment's validations that call a server whose rules
  // move go along, into that environment's own.
  const carried = carriedWhereChangeable(
    [...inline.carried, ...files.carried],
    readable,
  );
  const validations = validationsMoveEdits({
    // Read only when some go along: a collection that cannot be read
    // stops no move that takes none.
    validations:
      carried.length === 0
        ? null
        : await repositoryValidations({
            organizationId,
            source,
            places: state,
          }),
    environments: state.environments.map((environment) => ({
      key: environment.key,
      level: levels.get(environment.key) ?? environment.level,
      servers: environment.servers,
    })),
    defaultServers,
    carried,
    root: inline.root,
    rootFiles: state.rootFiles.filter(
      (file) => !files.removed.includes(file.path),
    ),
  });
  edits.push(...(validations?.edits ?? []));
  const write =
    edits.length === 0
      ? null
      : await planFolderWrite({ organizationId, source, edits });
  const documents = write
    ? await writtenDocuments({
        organizationId,
        source,
        write,
        rootRevision: root.revision,
        named: (key) => names.get(key) ?? state.names.get(key) ?? key,
      })
    : [];

  const named = (key: string) => names.get(key) ?? null;
  const shown = await clientToolsShown({
    organizationId,
    userId,
    tools: [...clientToolsKept(inline.rules), ...clientToolsKept(files.moves)],
  });
  const rules = rulesOutcome({
    rules: inline.rules,
    named,
    shown,
    defaultName,
  });
  const pathOf = (path: string) => repositoryPath(source, path);
  const filesOutcome = serverFilesOutcome({
    moves: files.moves,
    removed: files.removed,
    named,
    pathOf,
    reasonText: (reason) =>
      keptReasonText({
        reason,
        named,
        pathOf: (file) => pathOf(ruleFilePath(state, file)),
        defaultName,
        shown,
      }),
  });
  return {
    documents,
    moved: [...rules.moved, ...filesOutcome.moved],
    kept: [...rules.kept, ...filesOutcome.kept],
    commit: source.sourceCommit,
    ...(validations
      ? {
          validations: validationsOutcome({
            move: validations.move,
            named,
            defaultName,
          }),
        }
      : {}),
    write,
  };
}

/**
 * The files a write changes, as the move's documents: each by its path from
 * the repository's root, with its text at the commit the write was planned
 * on and after it, and the revision of the policy it belongs to. The whole
 * write is checked as the pull after its merge will check it; an error goes
 * to the document whose path it names, else to the first.
 */
async function writtenDocuments(params: {
  organizationId: string;
  source: FolderSource;
  write: FolderWrite;
  rootRevision: number;
  named: (key: string) => string;
}): Promise<MovedPolicyDocument[]> {
  const { organizationId, source, write } = params;
  const changed = [...write.documents];
  if (changed.length === 0) return [];
  const folders = [...write.folders];
  const environmentOf = (path: string) =>
    folders.find(([, folder]) => path.startsWith(`${folder}/`))?.[0] ?? null;
  // The environments' files first, then the policy's own: the copies are
  // what the removals rely on.
  const ordered = [
    ...changed.filter(([path]) => environmentOf(path) !== null),
    ...changed.filter(([path]) => environmentOf(path) === null),
  ];
  const [before, levelRevisions, checked] = await Promise.all([
    openappaRepositoryIncludes.read({
      source,
      commit: write.commit,
      paths: ordered.map(([path]) => path),
    }),
    Promise.all(
      folders.map(async ([key]) => {
        const level = await guardrailsPolicyService.getLevel({
          organizationId,
          environment: key,
        });
        return [key, level.revision] as const;
      }),
    ).then((entries) => new Map(entries)),
    checkFolderWrite({ organizationId, source, write }),
  ]);
  const paths = ordered.map(([path]) => repositoryPath(source, path));
  // The document an error names: the longest path it mentions.
  const namedBy = (error: string) => {
    let found = -1;
    for (const [index, path] of paths.entries())
      if (
        error.includes(path) &&
        path.length > (found === -1 ? 0 : (paths[found]?.length ?? 0))
      )
        found = index;
    return found;
  };
  const errorsOf = (index: number) =>
    checked.errors.filter((error) => {
      const at = namedBy(error);
      return at === index || (at === -1 && index === 0);
    });
  return ordered.map(([path, after], index) => {
    const key = environmentOf(path);
    const errors = errorsOf(index);
    const existed = before.has(path);
    return {
      environment: key === null ? null : { id: key, name: params.named(key) },
      path: paths[index] as string,
      revision:
        key === null ? params.rootRevision : (levelRevisions.get(key) ?? 0),
      ...(!existed ? { file: "new" as const } : {}),
      ...(existed && after === null ? { file: "removed" as const } : {}),
      before: before.get(path) ?? "",
      after: after ?? "",
      valid: errors.length === 0,
      errors,
      warnings: [],
    };
  });
}

/** What becomes of the policy's rules, as a move's result names them. */
function rulesOutcome(params: {
  rules: readonly MovedRule[];
  named: (key: string) => string | null;
  shown: ReadonlySet<string>;
  /** The built-in environment's name. */
  defaultName: string;
}): Pick<RootRulesMovePlan, "moved" | "kept"> {
  const { named, shown, defaultName } = params;
  return {
    moved: params.rules.flatMap((rule) =>
      rule.kept.length > 0
        ? []
        : [
            {
              rule: ruleLabel(rule),
              to: rule.copiedTo.flatMap((key) => named(key) ?? []),
            },
          ],
    ),
    kept: params.rules.flatMap((rule) =>
      rule.kept.length === 0
        ? []
        : [
            {
              rule: ruleLabel(rule),
              copiedTo: rule.copiedTo.flatMap((key) => named(key) ?? []),
              reasons: rule.kept.map((reason) =>
                reasonText({ reason, named, shown, defaultName }),
              ),
            },
          ],
    ),
  };
}

/**
 * What becomes of the servers' files beside the policy, by path: those that
 * leave, and those that stay with why. A file the move leaves alone,
 * neither copied nor kept for a reason, is not named.
 */
function serverFilesOutcome(params: {
  moves: readonly ServerFileMove[];
  removed: readonly string[];
  named: (key: string) => string | null;
  pathOf: (path: string) => string;
  reasonText: (reason: ServerFileMove["kept"][number]) => string;
}): Pick<RootRulesMovePlan, "moved" | "kept"> {
  const { named, pathOf } = params;
  return {
    moved: params.moves.flatMap((move) =>
      params.removed.includes(move.path)
        ? [
            {
              rule: pathOf(move.path),
              to: move.copiedTo.flatMap((key) => named(key) ?? []),
            },
          ]
        : [],
    ),
    kept: params.moves.flatMap((move) =>
      move.kept.length === 0
        ? []
        : [
            {
              rule: pathOf(move.path),
              copiedTo: move.copiedTo.flatMap((key) => named(key) ?? []),
              reasons: move.kept.map(params.reasonText),
            },
          ],
    ),
  };
}

/** The clients' own tools the reasons a rule or a file stays name. */
function clientToolsKept(
  entries: ReadonlyArray<{
    kept: ReadonlyArray<{ kind: string; tools?: readonly string[] }>;
  }>,
): string[] {
  return entries.flatMap((entry) =>
    entry.kept.flatMap((reason) =>
      reason.kind === "client_tool" ? (reason.tools ?? []) : [],
    ),
  );
}

/** The move's pull request text: what moves, and what stays and why. */
function pullBody(
  plan: Pick<RootRulesMovePlan, "moved" | "kept" | "validations">,
  /** The built-in environment's name. */
  defaultName: string,
): string {
  const into = (to: readonly string[]) =>
    to.length === 0 ? "" : ` into ${to.join(", ")}`;
  return [
    `Moves rules for MCP servers out of ${defaultName}'s policy, which every other environment follows, into the own policies of the environments those servers are in, as asked in chat. Rules for the servers in ${defaultName} stay where they are. Nothing a call is ruled by changes: each copy is read where the rule was read before.`,
    ...(plan.moved.length > 0
      ? [
          "",
          "Moved:",
          ...plan.moved.map((entry) => `- ${entry.rule}${into(entry.to)}`),
        ]
      : []),
    ...(plan.kept.length > 0
      ? [
          "",
          `Kept in ${defaultName}'s policy:`,
          ...plan.kept.flatMap((entry) => [
            `- ${entry.rule}${entry.copiedTo.length > 0 ? ` (copied${into(entry.copiedTo)})` : ""}:`,
            ...entry.reasons.map((reason) => `  - ${reason}`),
          ]),
        ]
      : []),
    ...(plan.validations
      ? ["", ...validationsMoveLines(plan.validations, defaultName)]
      : []),
    "",
    "Git sync applies it once merged.",
  ].join("\n");
}

/**
 * The servers whose rules move, once the caller may read the environment
 * the scope names. Every server's are those of the environments the caller
 * may read; the others keep following the rules where they are. A server of
 * the built-in environment, and that environment itself, are refused: the
 * policy the rules are in is that environment's own. With `everyEnvironment`
 * the named server may be in any environment: it names whose rules move, and
 * they move for each environment's server of its name.
 */
async function scopeOf(
  params: Caller & {
    scope: RootRulesMoveScope;
    catalogs: ReadonlyArray<{
      id: string;
      name: string;
      toolPrefix: string | null;
      environmentId: string | null;
    }>;
    told: ReadonlyMap<string, readonly string[]>;
    readable: ReadonlyMap<string, string>;
    /** The built-in environment's name. */
    defaultName: string;
  },
): Promise<{
  servers: Array<{ key: string; prefix: string }>;
  everything: boolean;
}> {
  const { organizationId, userId, scope, told, defaultName } = params;
  if (scope.mcpServerId) {
    const catalog = await InternalMcpCatalogModel.findById(scope.mcpServerId, {
      organizationId,
      userId,
      expandSecrets: false,
    });
    if (!catalog) throw new ApiError(404, "MCP server not found");
    if (isBuiltInCatalogId(catalog.id))
      throw new ApiError(
        400,
        `${catalog.name} is built in and serves every environment, so its rules stay in ${defaultName}'s policy, which every environment follows.`,
      );
    // The environment as the policy reads it: one that is gone is the built-in one.
    const row = params.catalogs.find((entry) => entry.id === catalog.id);
    const key = await guardrailsPolicyService.requireEnvironment({
      organizationId,
      userId,
      environment: environmentKey(row?.environmentId),
    });
    // The server names whose rules move; the environments are those with a
    // server of its name the caller may read, as for every server's.
    if (scope.everyEnvironment) {
      const prefix = catalogToolPrefix(row ?? catalog);
      return {
        servers: [...told].flatMap(([each, prefixes]) =>
          params.readable.has(each) && prefixes.includes(prefix)
            ? [{ key: each, prefix }]
            : [],
        ),
        everything: false,
      };
    }
    if (key === DEFAULT_ENVIRONMENT_KEY)
      throw new ApiError(
        400,
        `${catalog.name} is in the ${defaultName} environment, and its rules are in ${defaultName}'s policy, which is where they belong: there is nothing to move.`,
      );
    const prefix = catalogToolPrefix(row ?? catalog);
    if (!told.get(key)?.includes(prefix))
      throw new ApiError(
        400,
        `${catalog.name}'s tools carry the prefix ${prefix}__, which an environment's own policy cannot name, so its rules stay in ${defaultName}'s policy.`,
      );
    return { servers: [{ key, prefix }], everything: false };
  }
  if (scope.environment) {
    const key = await guardrailsPolicyService.requireEnvironment({
      organizationId,
      userId,
      environment: scope.environment,
    });
    if (key === DEFAULT_ENVIRONMENT_KEY)
      throw new ApiError(
        400,
        `The rules for the MCP servers in the ${defaultName} environment are in ${defaultName}'s policy, which is where they belong: there is nothing to move. Name another environment, or none to move the rules of every other environment's servers.`,
      );
    return {
      servers: (told.get(key) ?? []).map((prefix) => ({ key, prefix })),
      everything: false,
    };
  }
  return {
    servers: [...told].flatMap(([key, prefixes]) =>
      params.readable.has(key)
        ? prefixes.map((prefix) => ({ key, prefix }))
        : [],
    ),
    everything: true,
  };
}

/** A rule as the result names it: its name, and its `server` qualifier. */
function ruleLabel(rule: { name: string; server: string | null }): string {
  return rule.server === null
    ? rule.name
    : `${rule.name} (server ${rule.server})`;
}

/**
 * The clients' own tools among `tools` the caller may know of: an admin of
 * any agent type knows every member's, anyone else their own.
 */
async function clientToolsShown(
  params: Caller & { tools: readonly string[] },
): Promise<ReadonlySet<string>> {
  const { organizationId, userId } = params;
  if (params.tools.length === 0) return new Set();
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
 * Why a rule stays, in plain words; an environment the caller cannot read,
 * or a client's tool the caller has not seen, is not named.
 */
function reasonText(params: {
  reason: KeptReason;
  named: (key: string) => string | null;
  shown: ReadonlySet<string>;
  /** The built-in environment's name. */
  defaultName: string;
}): string {
  const { reason, named, defaultName } = params;
  switch (reason.kind) {
    case "order":
      return `In ${named(reason.environment) ?? "its environment"}, ${reason.after} stays in ${defaultName}'s policy and is read before it for the same calls of ${reason.server}, so it stays too.`;
    case "refused":
      return `The policy of ${named(reason.environment) ?? "its environment"} cannot hold it: ${reason.errors.join(" ")}`;
    case "followed": {
      const shown = reason.environments.flatMap((key) => named(key) ?? []);
      const hidden = reason.environments.length - shown.length;
      return `MCP servers in ${[
        ...shown,
        ...(hidden === 0
          ? []
          : [
              hidden === 1
                ? "an environment you cannot see"
                : `${hidden} environments you cannot see`,
            ]),
      ].join(", ")} still follow it from ${defaultName}'s policy.`;
    }
    case "uncovered": {
      const one = reason.environments.length === 1;
      return `${sentenceStart(environmentsList({ keys: reason.environments, named }))} ${one ? "is" : "are"} outside this move and ${one ? "has its own rule" : "have their own rules"} for these calls. The rule stays in ${defaultName}'s policy until ${uncoveredUntil({ reason, named })}.`;
    }
    case "default":
      return `It rules ${reason.servers.join(", ")} in the ${defaultName} environment, whose own policy this is.`;
    case "untold":
      return `It also rules ${reason.servers.join(", ")}, whose tools only ${defaultName}'s policy can rule.`;
    case "unreached":
      return "No MCP server in any environment answers to its name.";
    case "client_tool": {
      const shown = reason.tools.filter((tool) => params.shown.has(tool));
      const hidden = reason.tools.length - shown.length;
      if (shown.length === 0)
        return `LLM proxy traffic has shown ${hidden === 1 ? "a client's own tool" : `${hidden} clients' own tools`} it rules, which only ${defaultName}'s policy can rule.`;
      const listed = [
        ...shown,
        ...(hidden === 0 ? [] : [`${hidden} more you cannot see`]),
      ].join(", ");
      return `LLM proxy traffic has shown ${listed}, ${reason.tools.length === 1 ? "a client's own tool" : "clients' own tools"} that only ${defaultName}'s policy can rule.`;
    }
  }
}

/**
 * Without Git sync: the saved validations a move of servers' rules takes
 * along, and the collection as it leaves them. An environment's own are
 * saved under its key. Null when the move concerns none.
 */
async function localValidationsMove(params: {
  organizationId: string;
  environments: ReadonlyArray<{
    key: string;
    level: string;
    servers: readonly string[];
  }>;
  /** The built-in environment's live MCP servers' tool prefixes, and its name. */
  defaultServers: readonly string[];
  defaultName: string;
  carried: ReadonlyArray<{ key: string; prefix: string }>;
  root: string;
  named: (key: string) => string | null;
}): Promise<{
  outcome: ValidationsOutcome & { version?: string };
  suite: { version: string; files: PolicyTestFile[] } | null;
} | null> {
  if (params.carried.length === 0) return null;
  const saved = await OpenAppaPolicyTestsModel.find(params.organizationId);
  const files = saved?.files ?? [];
  if (files.length === 0) return null;
  const kept = params.environments.map(({ key }) => ({
    environment: key,
    folder: localValidationFolder(key),
  }));
  // A file outside every other environment's folder is the built-in one's.
  const own: PolicyTestFile[] = [];
  const held = new Map<string, Map<string, string>>();
  for (const file of files) {
    const place = validationPlace({
      path: file.path,
      source: "local",
      directory: "",
      environments: kept,
    });
    if ("error" in place) continue;
    if (place.environment === null) own.push(file);
    else
      held.set(
        place.environment,
        (held.get(place.environment) ?? new Map()).set(
          file.path.slice(file.path.lastIndexOf("/") + 1),
          file.content,
        ),
      );
  }
  const move = plannedValidationsMove({
    validations: own,
    defaultServers: params.defaultServers,
    environments: params.environments.map((environment) => ({
      ...environment,
      held: held.get(environment.key) ?? new Map(),
      // A copy the saved validations would not hold is not made.
      holds: (name: string) =>
        PolicyTestFileSchema.shape.path.safeParse(
          `${localValidationFolder(environment.key)}/${name}`,
        ).success,
    })),
    carried: params.carried,
    root: params.root,
    rootFiles: [],
    collection: {
      files: files.length,
      bytes: files.reduce(
        (sum, file) => sum + Buffer.byteLength(file.content),
        0,
      ),
    },
  });
  if (move.validations.length === 0) return null;
  const outcome = validationsOutcome({
    move,
    named: params.named,
    defaultName: params.defaultName,
  });
  const version = saved?.version ?? "empty";
  if (move.copies.size === 0 && move.removed.length === 0)
    return { outcome, suite: null };
  const after = PolicyTestFilesSchema.safeParse(
    [
      ...files.filter((file) => !move.removed.includes(file.path)),
      ...[...move.copies].flatMap(([key, texts]) =>
        [...texts].map(([name, content]) => ({
          path: `${localValidationFolder(key)}/${name}`,
          content,
        })),
      ),
    ].sort((a, b) => a.path.localeCompare(b.path)),
  );
  // A collection the copies would not fit in stays as it is.
  if (!after.success)
    return {
      outcome: {
        copied: [],
        removed: [],
        kept: [],
        notCopied: `The validations that call these servers stay ${params.defaultName}'s, checked there as before: the saved validations cannot hold a copy for each environment.`,
      },
      suite: null,
    };
  return {
    outcome: { ...outcome, version },
    suite: { version, files: after.data },
  };
}
