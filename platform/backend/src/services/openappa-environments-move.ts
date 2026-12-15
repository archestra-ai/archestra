import { createHash } from "node:crypto";
import {
  catalogToolPrefix,
  PLAYWRIGHT_MCP_SERVER_NAME,
} from "@archestra/shared";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import { type AllowedCacheKey, CacheKey, cacheManager } from "@/cache-manager";
import { gitClient } from "@/git-hosts/git-access";
import logger from "@/logging";
import GuardrailsEnvironmentPolicyModel from "@/models/guardrails-environment-policy";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import OpenAppaGithubSyncModel from "@/models/openappa-github-sync";
import OpenAppaPolicyTestsModel from "@/models/openappa-policy-tests";
import ToolModel from "@/models/tool";
import {
  ENVIRONMENT_VALIDATIONS_FOLDER,
  ENVIRONMENTS_MOVE_BRANCH,
  type EnvironmentFolderListing,
  placedEnvironmentFolders,
} from "@/openappa/environment-folders";
import { serverAliases } from "@/openappa/environment-identities";
import {
  DEFAULT_ENVIRONMENT_KEY,
  environmentKey,
} from "@/openappa/environment-key";
import type { HeldRules } from "@/openappa/folder-carry-over";
import { heldRulesGivingWay } from "@/openappa/level-carry-over";
import {
  foldedRepositoryPaths,
  repositoryIncludePaths,
  serverRulesFolderOf,
  serverRulesNamespace,
} from "@/openappa/policy-text";
import {
  type MoveEnvironment,
  plannedRootRulesMove,
  type RootRulesMove,
  serversReached,
} from "@/openappa/root-rules-move";
import {
  type FilesMoveEnvironment,
  plannedServerFilesMove,
  type RootServerFile,
  type RuleFile,
  type ServerFileKeptReason,
  type ServerFilesMove,
} from "@/openappa/server-files-move";
import {
  plannedValidationsMove,
  VALIDATIONS_MAX_BYTES,
  VALIDATIONS_MAX_FILES,
  type ValidationKeptReason,
  type ValidationsMove,
} from "@/openappa/validations-move";
import {
  defaultEnvironmentName,
  guardrailsPolicyService,
} from "@/services/guardrails-policy";
import {
  checkFolderWrite,
  type FolderEdit,
  type FolderSource,
  type FolderWrite,
  openFolderPull,
  planFolderWrite,
} from "@/services/openappa-environment-folder-writes";
import {
  githubJson,
  githubPolicyChangeErrors,
} from "@/services/openappa-github";
import {
  openappaRepositoryIncludes,
  type RepositorySource,
  repositoryPath,
  resolveOpenAppaGithubAccess,
  resolveOpenAppaGitlabAccess,
} from "@/services/openappa-github-access";
import {
  autoMergeActive,
  liveEnvironmentNames,
  loadAppaGithubPolicyTests,
} from "@/services/openappa-github-sync";
import { withOpenAppaLease } from "@/services/openappa-leases";
import { ApiError } from "@/types";
import type { AppaEnvironmentsMove } from "@/types/openappa-github-sync";
import { PolicyTestFileSchema } from "@/types/openappa-policy-tests";

/**
 * The MCP server files beside the policy, `mcp/<prefix>.toml`, move into the
 * environments' own folders under Git sync: once an installation runs this
 * version, each pull plans the move of every one of them, and proposes what
 * moves as one pull request on a fixed branch (a merge request on GitLab).
 * The policy's own folder is the built-in environment's, so a file for a
 * server of that environment is in its place and stays. A file is copied
 * whole into the folder of each other environment that holds a server of its
 * name, and leaves the root only when every such environment holds its rules
 * and the built-in environment has no server of that name: nothing a call is
 * ruled by changes.
 * What stays, and why, is in the pull request's text. With auto-merge on,
 * the App merges it once its checks pass; with it off, people review and
 * merge it. Once someone closes it without merging, it is not proposed
 * again.
 *
 * The same reading of the repository serves a server's editors: their first
 * change to a server whose rules are still in the root's file moves that file
 * into their environment's folder in the same pull request.
 */

/** The last look for an organization's source, as the settings show it. */
export async function getEnvironmentsMoveState(
  organizationId: string,
): Promise<AppaEnvironmentsMove | undefined> {
  return (await recorded(organizationId))?.status;
}

/** Forget the last look: the source moved, so the next pull looks anew. */
export async function forgetEnvironmentsMoveState(organizationId: string) {
  await cacheManager
    .delete(stateKey(organizationId))
    .catch((error) =>
      logger.warn(
        { organizationId, error },
        "OpenAPPA could not forget where the move of the server files stands",
      ),
    );
}

/**
 * After a pull: plan the move of every root server file into the
 * environments' folders at the accepted commit, and propose it when anything
 * moves, no such pull request waits and none was declined. A waiting one is
 * replaced when the move differs, and closed when nothing is left to move.
 * Never fails: the outcome is recorded for the settings. One look runs at a
 * time across replicas; another that finds one running leaves it to it.
 */
export async function maintainEnvironmentsMove(
  organizationId: string,
): Promise<AppaEnvironmentsMove | undefined> {
  try {
    const source = syncedSource(
      await OpenAppaGithubSyncModel.find(organizationId),
    );
    if (!source) return undefined;
    const leased = await withOpenAppaLease({
      key: `${CacheKey.OpenAppaPolicyCheck}-environments-move-lease-${organizationId}`,
      ttlMs: LOOK_LEASE_MS,
      work: () => lookAndRecord(source),
    });
    return leased.ran
      ? leased.value
      : await getEnvironmentsMoveState(organizationId);
  } catch (error) {
    logger.warn(
      { organizationId, error },
      "OpenAPPA could not plan the move of the server files into the environments' folders",
    );
    return undefined;
  }
}

/**
 * Each live environment's folder at the accepted commit, as a write places
 * it. The built-in environment has none: its files are the policy's own.
 */
export type EnvironmentPlaces = {
  /** Each live environment's name, by key. */
  names: Map<string, string>;
  /**
   * Each live environment's folder, by key: the one its manifest names, or
   * the one a write would start for it (`exists` false). `level` is its
   * `appa.toml` there, or the level stored for it while it has no folder.
   */
  folders: Map<string, { folder: string; exists: boolean; level: string }>;
};

/**
 * Where each live environment's files are at `commit`, placed as
 * `planFolderWrite` places them, so a path read here is the path a write
 * changes. Without a commit, every folder is one a write would start.
 */
export async function environmentPlaces(params: {
  organizationId: string;
  source: FolderSourceLike | null;
}): Promise<EnvironmentPlaces> {
  const { organizationId, source } = params;
  const [listings, names, stored] = await Promise.all([
    source?.repo && source.sourceCommit
      ? openappaRepositoryIncludes.environmentFolders({
          source: { ...source, repo: source.repo },
          commit: source.sourceCommit,
        })
      : Promise.resolve([] as EnvironmentFolderListing[]),
    liveEnvironmentNames(organizationId),
    GuardrailsEnvironmentPolicyModel.findLatestForOrganization(organizationId),
  ]);
  const storedLevels = new Map(
    stored.map((level) => [level.environmentRef, level.content]),
  );
  const placed = placedEnvironmentFolders({
    listings,
    organizationId,
    wanted: [...names].map(([key, name]) => ({ key, name })),
  });
  const folders = new Map<
    string,
    { folder: string; exists: boolean; level: string }
  >();
  for (const [key, place] of placed) {
    const folder = place.from ?? place.folder;
    const listing = listings.find((entry) => entry.folder === folder);
    folders.set(key, {
      folder,
      exists: place.from !== null,
      level:
        place.from !== null
          ? (listing?.policy ?? "")
          : (storedLevels.get(key) ?? ""),
    });
  }
  return { names, folders };
}

/** What a move of the root's server files reads at the accepted commit. */
export type ServerFilesState = EnvironmentPlaces & {
  /** The servers' folder, beside the policy and in each environment's folder. */
  servers: string;
  /** The policy as written. */
  root: string;
  /** Every file the root folds in, in fold order. */
  rootFiles: RootServerFile[];
  environments: FilesMoveEnvironment[];
  /** The built-in environment's name, and its live MCP servers' tool prefixes. */
  defaultName: string;
  defaultServers: string[];
  /** The built-in servers' tool prefixes: only the root rules their calls. */
  shared: string[];
  /** The clients' own MCP tools LLM proxy traffic has shown, by full name. */
  clientTools: Set<string>;
};

/**
 * Everything `plannedServerFilesMove` reads, at the source's accepted commit:
 * the root and the files it folds in, each environment's level and the
 * server files of its folder, its MCP servers, and the clients' own tools.
 */
export async function serverFilesState(params: {
  organizationId: string;
  source: FolderSource;
  /** The places, when the caller read them already. */
  places?: EnvironmentPlaces;
  /**
   * The policy's text at the source's commit, when the caller read it: the
   * stored one is the text of the commit Git sync accepted.
   */
  root?: string;
  /** One MCP server read in the environment it is about to move to. */
  relocated?: { catalogId: string; environmentId: string | null };
}): Promise<ServerFilesState> {
  const { organizationId, source, relocated } = params;
  const commit = source.sourceCommit;
  const servers = serverRulesFolderOf(source);
  const [places, root, catalogs, clientTools, defaultName] = await Promise.all([
    params.places ?? environmentPlaces({ organizationId, source }),
    params.root === undefined
      ? guardrailsPolicyService.get(organizationId)
      : { content: params.root },
    InternalMcpCatalogModel.findWithEnvironment(organizationId),
    ToolModel.findClientToolNames(organizationId),
    defaultEnvironmentName(organizationId),
  ]);
  const included = await openappaRepositoryIncludes.read({
    source,
    commit,
    paths: repositoryIncludePaths(root.content),
  });
  const rootFiles = foldedRepositoryPaths(root.content, included.keys()).map(
    (path) => ({
      path,
      namespace: serverRulesNamespace(servers, path),
      text: included.get(path) ?? "",
    }),
  );
  // Every server file in each folder: the move reads which of them the
  // environment's level folds in itself.
  const existing = [...places.folders].filter(([, place]) => place.exists);
  const inFolders = existing.length
    ? await openappaRepositoryIncludes.read({
        source,
        commit,
        paths: existing.map(([, place]) => `${place.folder}/${servers}/*.toml`),
      })
    : new Map<string, string>();
  // The servers composition tells apart in each environment, and those it
  // cannot: a prefix that is not a namespace OpenAPPA takes.
  const told = new Map<string, Set<string>>();
  const untold = new Map<string, Set<string>>();
  // The built-in environment's servers are ruled by the root itself.
  const defaultServers = new Set<string>();
  for (const server of catalogs) {
    const key = environmentKey(
      server.id === relocated?.catalogId
        ? relocated.environmentId
        : server.environmentId,
    );
    const prefix = catalogToolPrefix(server);
    if (prefix && key === DEFAULT_ENVIRONMENT_KEY) defaultServers.add(prefix);
    if (!prefix || !places.folders.has(key)) continue;
    const kind = prefix.includes("__") || prefix.includes(".") ? untold : told;
    kind.set(key, (kind.get(key) ?? new Set()).add(prefix));
  }
  const environments = [...places.folders].map(
    ([key, place]): FilesMoveEnvironment => {
      const files = new Map<string, string>();
      if (place.exists)
        for (const [path, text] of inFolders) {
          const prefix = serverRulesNamespace(
            `${place.folder}/${servers}`,
            path,
          );
          if (prefix !== null) files.set(prefix, text);
        }
      return {
        key,
        level: place.level,
        files,
        servers: [...(told.get(key) ?? [])].sort(),
        untold: [...(untold.get(key) ?? [])].sort(),
      };
    },
  );
  return {
    ...places,
    servers,
    root: root.content,
    rootFiles,
    environments,
    defaultName,
    defaultServers: [...defaultServers].sort(),
    shared: [archestraMcpBranding.serverName, PLAYWRIGHT_MCP_SERVER_NAME],
    clientTools: new Set(clientTools),
  };
}

/**
 * The edits that write a move of the policy's rules for MCP servers into the
 * environments' folders: each environment's policy as both parts of the move
 * leave it (the second adds the servers' folder `include` to the first's
 * text), the servers' files written there, the root's files that leave, and
 * the policy itself when rules leave it.
 */
export function rulesMoveEdits(params: {
  source: { path: string };
  /** The policy as written, before the move. */
  root: string;
  inline: Pick<RootRulesMove, "root" | "levels">;
  files: Pick<ServerFilesMove, "files" | "levels" | "removed">;
}): { levels: Map<string, string>; edits: FolderEdit[] } {
  const { source, inline, files } = params;
  const levels = new Map([...inline.levels, ...files.levels]);
  const policyFile = source.path.slice(source.path.lastIndexOf("/") + 1);
  // Levels first: a server file written into a folder adds the `include`
  // to the level as the write leaves it.
  return {
    levels,
    edits: [
      ...[...levels].map(([key, text]): FolderEdit => ({
        kind: "level",
        key,
        text,
      })),
      ...[...files.files].flatMap(([key, texts]) =>
        [...texts].map(([namespace, text]): FolderEdit => ({
          kind: "serverFile",
          key,
          namespace,
          text,
        })),
      ),
      ...files.removed.map((path): FolderEdit => ({
        kind: "rootFile",
        path,
        text: null,
      })),
      ...(inline.root === params.root
        ? []
        : [
            {
              kind: "rootFile",
              path: policyFile,
              text: inline.root,
            } satisfies FolderEdit,
          ]),
    ],
  };
}

/**
 * What an MCP server that left the built-in environment takes along under
 * Git sync, as the write of one pull request planned on the source's
 * commit: the rules the policy's `appa.toml` holds for it go to the policy of
 * the environment it is in now, and the policy's file for it into that
 * environment's folder, as a move of that one server's rules does. Each
 * leaves the policy's folder unless a server elsewhere still follows it
 * there. Calls are ruled the same before and after: `root-rules-move.ts`
 * and `server-files-move.ts` say what is copied and what leaves.
 *
 * Where the environment's folder holds rules of its own for one of the
 * server's tools, in its policy or its file for the server, that the policy
 * rules another way, `choice` is set: whoever moves the server says which
 * stand there (`held`). Not where a line binds the server's name to another
 * server, whose rules those are, nor where they are written in a way they
 * could not be taken out of. Kept, or unanswered, the environment's own are read
 * first there, as before the move. Replaced, they give way to the policy's,
 * so its calls are ruled as they were in the built-in environment; the
 * rules for its other tools stay.
 *
 * `write` is null when nothing is the server's to take. The whole is null
 * for a policy laid out in a way its rules cannot be taken out of, or a
 * server file beside it that is not valid TOML. It asks for no permission of
 * its own: whoever moves the server carries its guardrails along.
 */
export async function plannedServerLeavingDefault(params: {
  organizationId: string;
  source: FolderSource;
  /** The environment the server is in now, by its key. */
  environment: string;
  /** The server's tool prefix. */
  prefix: string;
  /** The policy's text at the source's commit, when that is not the accepted one. */
  root?: string;
  /** The server by its id, while it is still in the built-in environment: the move is planned as if made. */
  before?: string;
  /** Which rules stand where the environment's folder holds its own for the server's tools. */
  held?: HeldRules;
}): Promise<{
  write: FolderWrite | null;
  /** The folder of the environment the server is in now, and whether the write makes it. */
  folder: { path: string; created: boolean };
  /** Whether the environment's folder holds rules for its tools that the policy rules another way. */
  choice: boolean;
} | null> {
  const { organizationId, source, prefix } = params;
  const state = await serverFilesState({
    organizationId,
    source,
    root: params.root,
    ...(params.before
      ? {
          relocated: {
            catalogId: params.before,
            environmentId: params.environment,
          },
        }
      : {}),
  });
  // What the environment holds for the server, and what the policy brings:
  // its policy against the policy's `appa.toml`, its file against the
  // policy's file for the server.
  const target = state.environments.find(
    (environment) => environment.key === params.environment,
  );
  const ownLevel = target?.level ?? "";
  const ownFile = target?.files.get(prefix) ?? null;
  // A name a line binds there stands for another server, whose rules are
  // not this one's to replace; and rules that could not be taken out could
  // not give way. Either way, its own are read first there, as before.
  const giving =
    serverAliases(ownLevel).has(prefix) || serverAliases(state.root).has(prefix)
      ? null
      : heldRulesGivingWay({
          held: [ownLevel, ownFile],
          brought: [
            state.root,
            state.rootFiles.find((file) => file.namespace === prefix)?.text ??
              null,
          ],
          prefix,
        });
  const choice = giving?.changed === true;
  const replacing = params.held === "replace" && choice;
  const level = replacing ? (giving?.held[0] ?? ownLevel) : ownLevel;
  const file = replacing ? (giving?.held[1] ?? null) : ownFile;
  const environments = state.environments.map((environment) =>
    environment.key === params.environment
      ? {
          ...environment,
          level,
          files:
            file === null
              ? environment.files
              : new Map([...environment.files, [prefix, file]]),
        }
      : environment,
  );
  const scope = [{ key: params.environment, prefix }];
  const moved = {
    defaultServers: state.defaultServers,
    defaultName: state.defaultName,
    scope,
    shared: state.shared,
    clientTools: state.clientTools,
  };
  const inline = plannedRootRulesMove({
    ...moved,
    root: state.root,
    environments: environments.map(
      ({ key, level, servers, untold }): MoveEnvironment => ({
        key,
        level,
        servers,
        untold,
      }),
    ),
  });
  if (inline === null) return null;
  const files = await plannedServerFilesMove({
    ...moved,
    root: inline.root,
    rootFiles: state.rootFiles,
    folder: state.servers,
    environments: environments.map((environment) => ({
      ...environment,
      level: inline.levels.get(environment.key) ?? environment.level,
    })),
  });
  if (files === null) return null;
  const { levels, edits } = rulesMoveEdits({
    source,
    root: state.root,
    inline,
    files,
  });
  // The rules that gave way are taken out even where nothing is copied in.
  const cleared: FolderEdit[] = [
    ...(level !== ownLevel && !levels.has(params.environment)
      ? [{ kind: "level" as const, key: params.environment, text: level }]
      : []),
  ];
  const clearedFile: FolderEdit[] =
    file !== null &&
    file !== ownFile &&
    !files.files.get(params.environment)?.has(prefix)
      ? [
          {
            kind: "serverFile",
            key: params.environment,
            namespace: prefix,
            text: file,
          },
        ]
      : [];
  const all = [...cleared, ...edits, ...clearedFile];
  const place = state.folders.get(params.environment);
  const write =
    all.length === 0
      ? null
      : await planFolderWrite({ organizationId, source, edits: all });
  return {
    write: write && write.files.length > 0 ? write : null,
    folder: {
      path: write?.folders.get(params.environment) ?? place?.folder ?? "",
      created: place?.exists === false,
    },
    choice,
  };
}

/**
 * The policy files a pull request that carries the guardrails of a server
 * out of the built-in environment writes, by path from the policy's folder
 * (null for a file that leaves): `plannedServerLeavingDefault` made again on
 * `parent`, the commit the pull request was made on, with the policy as that
 * commit holds it. Null when nothing could be planned there. Throws when the
 * repository could not be read; an `ApiError` under 500 is its answer.
 */
export async function serverLeavingDefaultDocuments(params: {
  organizationId: string;
  parent: string;
  environment: string;
  prefix: string;
  /** The answer its commit names; without one, the environment's own rules stand. */
  held?: HeldRules;
}): Promise<Map<string, string | null> | null> {
  const { organizationId, parent } = params;
  const row = await OpenAppaGithubSyncModel.find(organizationId);
  if (!row?.repo || !row.path) return null;
  const source: FolderSource = {
    ...row,
    repo: row.repo,
    path: row.path,
    sourceCommit: parent,
  };
  const rootName = source.path.slice(source.path.lastIndexOf("/") + 1);
  const root = (
    await openappaRepositoryIncludes.read({
      source,
      commit: parent,
      paths: [rootName],
    })
  ).get(rootName);
  if (root === undefined) return null;
  const planned = await plannedServerLeavingDefault({
    organizationId,
    source,
    environment: params.environment,
    prefix: params.prefix,
    root,
    ...(params.held ? { held: params.held } : {}),
  });
  if (planned === null) return null;
  return planned.write?.documents ?? new Map();
}

/** What a move reads of the validations, at the commit it is planned on. */
export type ValidationsState = {
  /**
   * The built-in environment's validations, by path: those kept directly in
   * the validations' directory.
   */
  root: Array<{ path: string; content: string }>;
  /** Each environment's own validations, by key: each one's text, by file name. */
  held: Map<string, Map<string, string>>;
  /**
   * The folder each environment's own validations are kept in, by key, as a
   * path from the repository's root; absent without Git sync, where a copy
   * is saved under the environment's id.
   */
  folders?: Map<string, string>;
  /** How many validations there are in all, and their size together. */
  collection: { files: number; bytes: number };
};

/**
 * The validations at the source's accepted commit: the built-in
 * environment's, read from the validations' directory, and each other
 * environment's own in its folder.
 * Null where there are none to take along: validations are turned off, the
 * directory holds none, or it holds what no collection may (too many files,
 * too large), and then a move leaves them alone. Throws when the repository
 * could not be read now: what a move takes along is not known then, and a
 * move planned without it would differ from the one planned a minute later.
 */
export async function repositoryValidations(params: {
  organizationId: string;
  source: FolderSource;
  places: EnvironmentPlaces;
}): Promise<ValidationsState | null> {
  const { organizationId, source, places } = params;
  const directory =
    (await OpenAppaPolicyTestsModel.find(organizationId))?.directory ??
    "traces";
  if (directory === "") return null;
  try {
    const root = await loadAppaGithubPolicyTests({
      source,
      directory,
      allowEmpty: true,
    });
    if (root.length === 0) return null;
    const held = new Map<string, Map<string, string>>();
    const folders = new Map<string, string>();
    const sizes = root.map((file) => Buffer.byteLength(file.content));
    for (const [key, place] of places.folders) {
      const folder = `${place.folder}/${ENVIRONMENT_VALIDATIONS_FOLDER}`;
      folders.set(key, repositoryPath(source, folder));
      if (!place.exists) continue;
      const files = await openappaRepositoryIncludes.filesDirectlyIn({
        source,
        commit: source.sourceCommit,
        folder,
        suffix: ".appa",
      });
      held.set(
        key,
        new Map(
          [...files].map(([path, text]) => [
            path.slice(folder.length + 1),
            text,
          ]),
        ),
      );
      for (const text of files.values()) sizes.push(Buffer.byteLength(text));
    }
    return {
      root,
      held,
      folders,
      collection: {
        files: sizes.length,
        bytes: sizes.reduce((sum, size) => sum + size, 0),
      },
    };
  } catch (error) {
    // What the directory holds is refused as no collection: it stays as it
    // is. Anything else is a read that did not happen.
    if (!(error instanceof ApiError) || error.statusCode >= 500) throw error;
    logger.warn(
      { organizationId, error },
      "OpenAPPA leaves the validations alone in a move of server rules: they are not a collection it reads",
    );
    return null;
  }
}

/**
 * The validations a move of servers' rules takes along, and the edits that
 * write them: see `plannedValidationsMove`.
 */
export function validationsMoveEdits(params: {
  validations: ValidationsState | null;
  /** Every environment with a folder, with its policy's text once the rules are in. */
  environments: ReadonlyArray<{
    key: string;
    level: string;
    servers: readonly string[];
  }>;
  /** The built-in environment's live MCP servers' tool prefixes. */
  defaultServers: readonly string[];
  carried: ReadonlyArray<{ key: string; prefix: string }>;
  /** The policy's text once the move is in, and the files it still folds in. */
  root: string;
  rootFiles: ReadonlyArray<{ text: string; namespace: string | null }>;
}): { move: ValidationsMove; edits: FolderEdit[] } | null {
  const { validations } = params;
  if (!validations) return null;
  const move = plannedValidationsMove({
    validations: validations.root,
    defaultServers: params.defaultServers,
    environments: params.environments.map((environment) => {
      const folder = validations.folders?.get(environment.key);
      return {
        ...environment,
        held: validations.held.get(environment.key) ?? new Map(),
        // A copy the collection would not read is not made.
        ...(folder === undefined
          ? {}
          : {
              holds: (name: string) =>
                PolicyTestFileSchema.shape.path.safeParse(`${folder}/${name}`)
                  .success,
            }),
      };
    }),
    carried: params.carried,
    root: params.root,
    rootFiles: params.rootFiles,
    collection: validations.collection,
  });
  if (move.validations.length === 0) return null;
  return {
    move,
    edits: [
      ...[...move.copies].flatMap(([key, texts]) =>
        [...texts].map(([name, text]): FolderEdit => ({
          kind: "validation",
          key,
          name,
          text,
        })),
      ),
      ...move.removed.map((path): FolderEdit => ({
        kind: "rootValidation",
        path,
      })),
    ],
  };
}

/** What a move does with the built-in environment's validations, as its result tells it. */
export type ValidationsOutcome = {
  /** The validations copied into environments' own, and the environments each goes to, by name. */
  copied: Array<{ file: string; to: string }>;
  /** The built-in environment's validations that leave: every environment that needs them holds them. */
  removed: string[];
  /** Those that stay the built-in environment's, and why each stays. */
  kept: Array<{ file: string; reasons: string[] }>;
  /** Why nothing is copied, when the copies would not fit. */
  notCopied?: string;
};

/** A validations move as its result tells it, with the environments named. */
export function validationsOutcome(params: {
  move: ValidationsMove;
  /** An environment's name; null for one the reader cannot read. */
  named: (key: string) => string | null;
  /** The built-in environment's name. */
  defaultName: string;
}): ValidationsOutcome {
  const { move, named, defaultName } = params;
  // By name, so a sentence reads the same whatever the environments' ids.
  const list = (keys: readonly string[]) =>
    environmentsList({
      keys: [...keys].sort((a, b) =>
        (named(a) ?? "").localeCompare(named(b) ?? ""),
      ),
      named,
    });
  if (move.overLimit)
    return {
      copied: [],
      removed: [],
      kept: [],
      notCopied: `The validations that call these servers stay ${defaultName}'s, checked there as before: with a copy in each environment ${
        move.overLimit.files > VALIDATIONS_MAX_FILES
          ? `there would be ${move.overLimit.files} validation files, and at most ${VALIDATIONS_MAX_FILES} are kept`
          : `the validations would take ${Math.ceil(move.overLimit.bytes / 1024)} KiB together, and at most ${VALIDATIONS_MAX_BYTES / 1024} KiB are kept`
      }.`,
    };
  return {
    copied: move.validations.flatMap((file) =>
      file.copiedTo.length === 0
        ? []
        : [{ file: file.path, to: list(file.copiedTo) }],
    ),
    removed: move.removed,
    kept: move.validations.flatMap((file) =>
      file.kept.length === 0
        ? []
        : [
            {
              file: file.path,
              reasons: file.kept.map((reason) =>
                validationKeptSentence({ reason, list, defaultName }),
              ),
            },
          ],
    ),
  };
}

/** The lines a pull request's text says about the validations it takes along. */
export function validationsMoveLines(
  outcome: ValidationsOutcome,
  /** The built-in environment's name. */
  defaultName: string,
): string[] {
  if (outcome.notCopied) return [outcome.notCopied];
  const lines: string[] = [];
  if (outcome.copied.length > 0)
    lines.push(
      "Validations that call these servers go along, each copied into the environment's own `traces/`, where it is checked as that environment's servers:",
      "",
      ...outcome.copied.map(({ file, to }) => `- \`${file}\` into ${to}`),
    );
  if (outcome.removed.length > 0)
    lines.push(
      ...(lines.length > 0 ? [""] : []),
      `Removed from ${defaultName}'s validations, since every environment with a server they call now holds them:`,
      "",
      ...outcome.removed.map((file) => `- \`${file}\``),
    );
  if (outcome.kept.length > 0)
    lines.push(
      ...(lines.length > 0 ? [""] : []),
      `Kept as ${defaultName}'s validations, checked there as before:`,
      "",
      ...outcome.kept.map(
        ({ file, reasons }) => `- \`${file}\`: ${reasons.join("; ")}`,
      ),
    );
  return lines;
}

/**
 * Environments by name, as a sentence lists them; those the reader cannot
 * read are counted, not named.
 */
export function environmentsList(params: {
  keys: readonly string[];
  named: (key: string) => string | null;
}): string {
  const shown = params.keys.flatMap((key) => params.named(key) ?? []);
  const hidden = params.keys.length - shown.length;
  return LIST.format([
    ...shown,
    ...(hidden === 0
      ? []
      : [
          hidden === 1
            ? "an environment you cannot see"
            : `${hidden} environments you cannot see`,
        ]),
  ]);
}

/** A text as a sentence starts it. */
export function sentenceStart(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * What takes out a rule or a file kept for environments outside the move:
 * a move that covers the one outside, or, where more than one environment
 * rules these calls its own way, one move that covers them together, since
 * a move of one always leaves another outside.
 */
export function uncoveredUntil(params: {
  reason: { environments: readonly string[]; covered: readonly string[] };
  named: (key: string) => string | null;
}): string {
  const together = [...params.reason.covered, ...params.reason.environments];
  return together.length === 1
    ? "a move covers that environment too"
    : `one move covers ${environmentsList({ keys: together, named: params.named })} together`;
}

/**
 * Why a root server file stays, in plain words. `named` gives an
 * environment's name, or null for one the reader may not see; `shown` the
 * clients' own tools the reader may see by name, the rest counted (none
 * named when not given).
 */
export function keptReasonText(params: {
  reason: ServerFileKeptReason;
  named: (key: string) => string | null;
  /** A rule file's path from the policy's folder. */
  pathOf: (file: RuleFile) => string;
  /** The built-in environment's name. */
  defaultName: string;
  shown?: ReadonlySet<string>;
}): string {
  const { reason, named, pathOf, defaultName } = params;
  // The policy itself is the built-in environment's.
  const environment = (key: string | null) =>
    key === null ? defaultName : (named(key) ?? "an environment");
  switch (reason.kind) {
    case "order":
      return `In ${environment(reason.environment)}, ${reason.after} in ${pathOf(reason.file)} is read before a copy would be and could decide the same calls of ${reason.server}${reason.tool ? `'s ${reason.tool}` : ""}, so a copy there would change which rule decides them.`;
    case "annotator":
      if (reason.routed)
        return `A rule of ${environment(reason.environment)}${reason.file ? ` in ${pathOf(reason.file)}` : ""} sends calls to the annotator ${reason.annotator}, which only this file declares.`;
      if (reason.environment === null)
        return `appa.toml declares the annotator ${reason.annotator} another way, and this file's rules use that one now; a copy would use the file's own.`;
      return `${reason.file ? pathOf(reason.file) : `${environment(reason.environment)}'s appa.toml`} declares the annotator ${reason.annotator} another way.`;
    case "aliased":
      return `appa.toml's [aliases.mcp] binds its name to ${reason.targets.join(", ")}, so it stands for those servers in every environment.`;
    case "refused":
      return `${environment(reason.environment)}'s policy cannot hold it: ${reason.errors.join(" ")}`;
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
      ].join(", ")} still follow it from here.`;
    }
    case "uncovered": {
      const one = reason.environments.length === 1;
      return `${sentenceStart(environmentsList({ keys: reason.environments, named }))} ${one ? "is" : "are"} outside this move, and ${one ? "its file rules" : "their files rule"} some of these calls another way. The file stays here until ${uncoveredUntil({ reason, named })}.`;
    }
    case "default":
      return `It rules ${reason.servers.join(", ")} in the ${defaultName} environment, whose files are the ones beside the policy.`;
    case "untold":
      return `It also rules ${reason.servers.join(", ")}, whose tools only ${defaultName}'s policy can rule.`;
    case "unreached":
      return "No MCP server in any environment answers to its name.";
    case "client_tool": {
      const shown = reason.tools.filter((tool) => params.shown?.has(tool));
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

/** A rule file's path from the policy's folder: an environment's is in its folder. */
export function ruleFilePath(
  places: EnvironmentPlaces,
  file: RuleFile,
): string {
  if (file.environment === null) return file.path;
  const folder = places.folders.get(file.environment)?.folder;
  return folder ? `${folder}/${file.path}` : file.path;
}

/**
 * Why a pull request on the move's branch is not the move Archestra would
 * propose on the commit it was made on, or null when it is exactly that:
 * the same files, each with the same text, and nothing more. `paths` are the
 * files it changes, from the repository's root. Throws when the repository
 * could not be read; an `ApiError` under 500 is the repository's answer.
 */
export async function environmentsMoveRefusal(params: {
  organizationId: string;
  /** The commit the pull request was made on, and its head. */
  parent: string;
  head: string;
  paths: ReadonlySet<string>;
}): Promise<string | null> {
  const { organizationId, parent, head, paths } = params;
  const row = await OpenAppaGithubSyncModel.find(organizationId);
  if (!row?.repo || !row.path)
    return "No policy repository is connected, so there is no move to compare it with.";
  const source: FolderSource = {
    ...row,
    repo: row.repo,
    path: row.path,
    sourceCommit: parent,
  };
  const planned = await plannedEnvironmentsMove(source);
  if (planned === null)
    return "A server file beside the policy is not valid TOML, so the move cannot read it.";
  const documents =
    planned.write?.documents ?? new Map<string, string | null>();
  const validations =
    planned.write?.validations ?? new Map<string, string | null>();
  const written = new Set(
    (planned.write?.files ?? []).map((file) => file.path),
  );
  const extra = [...paths].find((path) => !written.has(path));
  if (extra !== undefined)
    return `It changes ${extra}, which the move of the servers' rules into the environments' folders does not change.`;
  const missing = [...written].find((path) => !paths.has(path));
  if (missing !== undefined)
    return `It leaves out ${missing}, which the move of the servers' rules into the environments' folders changes.`;
  const after = await openappaRepositoryIncludes.read({
    source,
    commit: head,
    paths: [...documents.keys()],
  });
  for (const [path, text] of documents)
    if ((after.get(path) ?? null) !== text)
      return `${path} is not what the move of the servers' rules into the environments' folders writes there.`;
  if (validations.size > 0) {
    const held = await validationTextsAt({
      organizationId,
      source: { ...source, sourceCommit: head },
      paths: [...validations.keys()],
    });
    for (const [path, text] of validations)
      if ((held.get(path) ?? null) !== text)
        return `${path} is not what the move of the servers' rules into the environments' folders leaves there.`;
  }
  return null;
}

/**
 * Which of `paths`, root server files a pull request removes, some call
 * would still be ruled by: the first one, or null when none. A file may
 * leave once every environment with a server it governs holds all its rules
 * in its own folder at `head`, read first, and nothing else keeps it at the
 * root, as a server of the built-in environment under its name does (see
 * `plannedServerFilesMove`): the move of every root file, planned
 * on the root's files at `parent` and the environments' folders at `head`,
 * removes it and copies it nowhere. Throws when the repository could not be
 * read; an `ApiError` under 500 is the repository's answer.
 */
export async function unshadowedRootFile(params: {
  organizationId: string;
  parent: string;
  head: string;
  paths: readonly string[];
}): Promise<string | null> {
  const { organizationId, parent, head, paths } = params;
  if (paths.length === 0) return null;
  const row = await OpenAppaGithubSyncModel.find(organizationId);
  if (!row?.repo || !row.path) return paths[0] ?? null;
  const at = (commit: string): FolderSource => ({
    ...row,
    repo: row.repo as string,
    path: row.path as string,
    sourceCommit: commit,
  });
  const [before, after] = await Promise.all([
    serverFilesState({ organizationId, source: at(parent) }),
    serverFilesState({ organizationId, source: at(head) }),
  ]);
  const move = await plannedServerFilesMove({
    root: before.root,
    rootFiles: before.rootFiles,
    folder: after.servers,
    environments: after.environments,
    defaultServers: after.defaultServers,
    defaultName: after.defaultName,
    scope: after.environments.flatMap((environment) =>
      environment.servers.map((prefix) => ({ key: environment.key, prefix })),
    ),
    everything: true,
    unasked: true,
    shared: after.shared,
    clientTools: after.clientTools,
  });
  if (move === null) return paths[0] ?? null;
  return (
    paths.find(
      (path) =>
        !move.removed.includes(path) ||
        (move.moves.find((entry) => entry.path === path)?.copiedTo.length ??
          0) > 0,
    ) ?? null
  );
}

/**
 * Which of `paths`, validations a pull request writes into environments'
 * folders or removes from the built-in environment's, go along with the
 * servers' rules it moves: exactly what `plannedValidationsMove` takes along
 * for the server files it brings into environments' folders, each copy the
 * same bytes as the built-in environment's validation at `parent`. All of
 * them or none: a validation leaves the built-in environment's only with its
 * copies in. A path it
 * does not name is judged as any change to a validation. Throws when the
 * repository could not be read; an `ApiError` under 500 is its answer.
 */
export async function validationsTakenAlong(params: {
  organizationId: string;
  parent: string;
  head: string;
  /** From the repository's root. */
  paths: readonly string[];
}): Promise<Set<string>> {
  const { organizationId, parent, head, paths } = params;
  const none = new Set<string>();
  if (paths.length === 0) return none;
  const row = await OpenAppaGithubSyncModel.find(organizationId);
  if (!row?.repo || !row.path) return none;
  const at = (commit: string): FolderSource => ({
    ...row,
    repo: row.repo as string,
    path: row.path as string,
    sourceCommit: commit,
  });
  const [before, after] = await Promise.all([
    serverFilesState({ organizationId, source: at(parent) }),
    serverFilesState({ organizationId, source: at(head) }),
  ]);
  // The servers whose rules the pull request brings into an environment's
  // folder: a server file there that the parent did not hold, or held with
  // fewer rules, for a name whose file sat beside the policy. A file
  // the move only adds the missing rules to carries its validations too.
  const rootAliases = serverAliases(after.root);
  const carried = after.environments.flatMap((environment) => {
    const was = before.environments.find(
      (candidate) => candidate.key === environment.key,
    );
    return [...environment.files.keys()]
      .filter(
        (namespace) =>
          was?.files.get(namespace) !== environment.files.get(namespace) &&
          before.rootFiles.some((file) => file.namespace === namespace),
      )
      .flatMap((namespace) =>
        serversReached({
          namespace,
          servers: environment.servers,
          aliases: serverAliases(environment.level),
          rootAliases,
        }).map((prefix) => ({ key: environment.key, prefix })),
      );
  });
  // Nothing is brought in, so nothing goes along: the validations are
  // read only for a pull request that could take some.
  if (carried.length === 0) return none;
  const validations = await repositoryValidations({
    organizationId,
    source: at(parent),
    places: before,
  });
  if (!validations) return none;
  const planned = validationsMoveEdits({
    validations,
    environments: after.environments,
    defaultServers: after.defaultServers,
    carried,
    root: after.root,
    rootFiles: after.rootFiles,
  });
  if (!planned) return none;
  const expected = new Map<string, string | null>();
  for (const [key, texts] of planned.move.copies) {
    const folder = after.folders.get(key)?.folder;
    if (!folder) return none;
    for (const [name, text] of texts)
      expected.set(
        repositoryPath(
          at(head),
          `${folder}/${ENVIRONMENT_VALIDATIONS_FOLDER}/${name}`,
        ),
        text,
      );
  }
  for (const path of planned.move.removed) expected.set(path, null);
  if ([...expected.keys()].some((path) => !paths.includes(path))) return none;
  const held = await validationTextsAt({
    organizationId,
    source: at(head),
    paths: [...expected.keys()],
  });
  for (const [path, text] of expected)
    if ((held.get(path) ?? null) !== text) return none;
  return new Set(expected.keys());
}

// ===

/** How long one look may take to plan and propose before another may. */
const LOOK_LEASE_MS = 2 * 60_000;

/** How long the last look stands, past any sync interval. */
const STATE_TTL = 30 * 24 * 60 * 60_000;

/** The most pages of move pull requests a look reads, 100 each. */
const HISTORY_PAGES = 5;

/**
 * The pull request's title, for what it does: a move takes a file away from
 * beside the policy, and one that only writes copies says so.
 */
function pullTitle(moved: AppaEnvironmentsMove["moved"]): string {
  return moved.some((entry) => entry.removed)
    ? "Move the MCP servers' Guardrails rules into the environments' folders"
    : "Copy the MCP servers' Guardrails rules into the environments' folders";
}

/** The fields of a Git sync source a read of its folders needs. */
type FolderSourceLike = Omit<RepositorySource, "repo"> & {
  repo: string | null;
  sourceCommit: string | null;
};

type Recorded = {
  status: AppaEnvironmentsMove;
  /** What the open pull request writes, as a hash: one that differs replaces it. */
  written?: string;
};

/** A Git sync source with an accepted commit, or null. */
function syncedSource(
  row: Awaited<ReturnType<typeof OpenAppaGithubSyncModel.find>>,
): FolderSource | null {
  if (!row?.interval || !row.repo || !row.path || !row.sourceCommit)
    return null;
  return {
    ...row,
    repo: row.repo,
    path: row.path,
    sourceCommit: row.sourceCommit,
  };
}

async function lookAndRecord(
  source: FolderSource,
): Promise<AppaEnvironmentsMove> {
  const { organizationId } = source;
  const previous = await recorded(organizationId);
  let next: Recorded;
  try {
    next = await planAndPropose(source, previous);
  } catch (error) {
    logger.warn(
      { organizationId, error },
      "OpenAPPA could not propose the move of the server files into the environments' folders",
    );
    // The pull request already open stays known: the next look updates or
    // closes it, and the settings keep pointing at it meanwhile.
    next = {
      ...previous,
      status: {
        state: "unavailable",
        moved: previous?.status.moved ?? [],
        kept: previous?.status.kept ?? [],
        ...(previous?.status.pull ? { pull: previous.status.pull } : {}),
        detail:
          error instanceof ApiError
            ? error.message
            : "Could not reach the policy repository",
        checkedAt: new Date().toISOString(),
      },
    };
  }
  await cacheManager
    .set(stateKey(organizationId), next, STATE_TTL)
    .catch((error) =>
      logger.warn(
        { organizationId, error },
        "OpenAPPA could not record where the move of the server files stands",
      ),
    );
  return next.status;
}

async function planAndPropose(
  source: FolderSource,
  previous: Recorded | undefined,
): Promise<Recorded> {
  const { organizationId } = source;
  const checkedAt = new Date().toISOString();
  const host = await repositoryHost(source);
  if (!host)
    return {
      status: {
        state: "unavailable",
        moved: [],
        kept: [],
        detail:
          "The policy repository is read without a credential that can open pull requests, so the move of the MCP servers' rules into the environments' folders is not proposed.",
        checkedAt,
      },
    };
  // Our earlier pull request: still waiting, merged, or closed.
  const earlier = previous?.status.pull
    ? await host.pull(previous.status.pull.number)
    : null;
  const open = earlier?.state === "open" ? earlier.pull : null;
  // Merged after the commit this look reads: the pull it starts reads the
  // folders it wrote, and looks again then.
  if (
    earlier?.state === "merged" &&
    !(await host.contains(source.sourceCommit, earlier.mergeCommit))
  )
    return {
      status: { state: "current", moved: [], kept: [], checkedAt },
    };
  const planned = await plannedEnvironmentsMove(source);
  if (planned === null)
    return {
      status: {
        state: "unavailable",
        moved: [],
        kept: [],
        detail:
          "A server file beside the policy is not valid TOML, so the move cannot read it.",
        checkedAt,
      },
    };
  // The status the settings show tells of the servers' files alone; the
  // pull request's text tells of the validations that go along.
  const { validations, ...outcome } = planned.outcome;
  const { write } = planned;
  if (!write || write.files.length === 0) {
    if (open)
      await host.closePull(
        open.number,
        "nothing is left to move into the environments' folders",
      );
    return {
      status: {
        state: "current",
        moved: [],
        kept: outcome.kept,
        checkedAt,
      },
    };
  }
  // Someone closed the move without merging: their answer stands.
  if (
    !open &&
    (previous?.status.state === "declined" ||
      earlier?.state === "closed" ||
      (await host.declined()))
  )
    return {
      status: {
        state: "declined",
        ...outcome,
        ...(previous?.status.pull ? { pull: previous.status.pull } : {}),
        checkedAt,
      },
    };
  const written = writeHash(write.files);
  // The waiting pull request stands while it writes the same.
  if (open && previous?.written === written)
    return {
      status: { state: "pull_open", ...outcome, pull: open, checkedAt },
      written,
    };
  // A pull that would refuse the folders as written is not proposed.
  const checked = await checkFolderWrite({ organizationId, source, write });
  if (!checked.valid) {
    if (open)
      await host.closePull(
        open.number,
        "the repository changed, and Git sync could not read the folders as this would write them",
      );
    return {
      status: {
        state: "unavailable",
        ...outcome,
        detail: `Git sync could not read the folders as the move would write them: ${checked.errors.join(" ")}`,
        checkedAt,
      },
    };
  }
  const pull = await openFolderPull({
    organizationId,
    source,
    write,
    title: pullTitle(outcome.moved),
    body: pullBody({
      source,
      outcome: { ...outcome, validations },
      defaultName: planned.defaultName,
    }),
    message: pullTitle(outcome.moved),
    head: ENVIRONMENTS_MOVE_BRANCH,
    fixedHead: true,
    replacing: open,
  });
  logger.info(
    {
      organizationId,
      repo: source.repo,
      pull: pull.number,
      moved: outcome.moved.length,
      kept: outcome.kept.length,
      updated: open?.number === pull.number,
    },
    "OpenAPPA proposed moving the MCP servers' rules into the environments' folders",
  );
  return {
    status: { state: "pull_open", ...outcome, pull, checkedAt },
    written,
  };
}

/**
 * The move of every root server file into the environments' folders, planned
 * on the source's accepted commit: what it copies and removes, and the write
 * that carries it (null when it changes nothing). Null when a root server
 * file is not valid TOML.
 */
async function plannedEnvironmentsMove(source: FolderSource): Promise<{
  outcome: Pick<AppaEnvironmentsMove, "moved" | "kept"> & {
    validations?: ValidationsOutcome;
  };
  write: Awaited<ReturnType<typeof planFolderWrite>> | null;
  /** The built-in environment's name, for the pull request's text. */
  defaultName: string;
} | null> {
  const { organizationId } = source;
  const state = await serverFilesState({ organizationId, source });
  const { defaultName, defaultServers } = state;
  const move = await plannedServerFilesMove({
    root: state.root,
    rootFiles: state.rootFiles,
    folder: state.servers,
    environments: state.environments,
    defaultServers,
    defaultName,
    scope: state.environments.flatMap((environment) =>
      environment.servers.map((prefix) => ({ key: environment.key, prefix })),
    ),
    everything: true,
    unasked: true,
    shared: state.shared,
    clientTools: state.clientTools,
  });
  if (move === null) return null;
  // A server file written makes its folder's level include the servers'
  // files, as the move's own plan does.
  const edits: FolderEdit[] = [
    ...[...move.files].flatMap(([key, files]) =>
      [...files].map(([namespace, text]): FolderEdit => ({
        kind: "serverFile",
        key,
        namespace,
        text,
      })),
    ),
    ...move.removed.map((path): FolderEdit => ({
      kind: "rootFile",
      path,
      text: null,
    })),
  ];
  // The built-in environment's validations that call a server whose rules
  // move go along, into that environment's own.
  const validations = validationsMoveEdits({
    // Read only when some go along: a collection that cannot be read
    // stops no move that takes none.
    validations:
      move.carried.length === 0
        ? null
        : await repositoryValidations({
            organizationId,
            source,
            places: state,
          }),
    environments: state.environments.map((environment) => ({
      key: environment.key,
      level: move.levels.get(environment.key) ?? environment.level,
      servers: environment.servers,
    })),
    defaultServers,
    carried: move.carried,
    root: state.root,
    rootFiles: state.rootFiles.filter(
      (file) => !move.removed.includes(file.path),
    ),
  });
  edits.push(...(validations?.edits ?? []));
  return {
    outcome: {
      ...described(state, move),
      ...(validations
        ? {
            validations: validationsOutcome({
              move: validations.move,
              named: (key) => state.names.get(key) ?? null,
              defaultName,
            }),
          }
        : {}),
    },
    write:
      edits.length === 0
        ? null
        : await planFolderWrite({ organizationId, source, edits }),
    defaultName,
  };
}

/** What the move copies and removes, and what stays and why, with environments by name. */
function described(
  state: ServerFilesState,
  move: ServerFilesMove,
): Pick<AppaEnvironmentsMove, "moved" | "kept"> {
  const named = (key: string) => state.names.get(key) ?? null;
  return {
    moved: move.moves
      .filter((entry) => entry.copiedTo.length > 0)
      .map((entry) => ({
        path: entry.path,
        to: entry.copiedTo.map((key) => named(key) ?? key),
        removed: move.removed.includes(entry.path),
      })),
    kept: move.moves
      .filter((entry) => entry.kept.length > 0)
      .map((entry) => ({
        path: entry.path,
        reasons: entry.kept.map((reason) =>
          keptReasonText({
            reason,
            named,
            pathOf: (file) => ruleFilePath(state, file),
            defaultName: state.defaultName,
          }),
        ),
      })),
  };
}

function pullBody(params: {
  source: FolderSource;
  outcome: Pick<AppaEnvironmentsMove, "moved" | "kept"> & {
    validations?: ValidationsOutcome;
  };
  /** The built-in environment's name. */
  defaultName: string;
}): string {
  const { source, outcome, defaultName } = params;
  const appName = archestraMcpBranding.appName;
  const policyFile = source.path.slice(source.path.lastIndexOf("/") + 1);
  const removed = outcome.moved.filter((entry) => entry.removed);
  const copied = outcome.moved.filter((entry) => !entry.removed);
  const kept = outcome.kept.filter(
    (entry) => !outcome.moved.some((moved) => moved.path === entry.path),
  );
  const reasonsOf = (path: string) =>
    outcome.kept.find((entry) => entry.path === path)?.reasons ?? [];
  return [
    `\`${policyFile}\` and the files beside it are the ${defaultName} environment's policy, which every other environment follows. Each other environment now keeps its MCP servers' Guardrails rules in its own folder under \`environments/\`. ${removed.length > 0 ? "This moves" : "This copies"} the server files beside \`${policyFile}\` there: each is copied whole into the folder of every such environment with a server of its name, and leaves only once every one of them holds its rules. A file for a server in ${defaultName} is that server's own: it stays where it is and is not copied. Nothing a call is ruled by changes: each copy is read where the file was read before.`,
    ...(removed.length > 0
      ? [
          "",
          "Moved, and removed from beside the policy:",
          ...removed.map(
            (entry) => `- \`${entry.path}\` into ${entry.to.join(", ")}`,
          ),
        ]
      : []),
    ...(copied.length > 0
      ? [
          "",
          "Copied, and kept beside the policy for now:",
          ...copied.flatMap((entry) => [
            `- \`${entry.path}\` into ${entry.to.join(", ")}. It stays because:`,
            ...reasonsOf(entry.path).map((reason) => `  - ${reason}`),
          ]),
        ]
      : []),
    ...(kept.length > 0
      ? [
          "",
          "Kept beside the policy:",
          ...kept.flatMap((entry) => [
            `- \`${entry.path}\`:`,
            ...entry.reasons.map((reason) => `  - ${reason}`),
          ]),
        ]
      : []),
    ...(outcome.validations
      ? ["", ...validationsMoveLines(outcome.validations, defaultName)]
      : []),
    "",
    `\`${policyFile}\` itself does not change. ${
      autoMergeActive(source)
        ? `${appName} merges this pull request once its checks pass, because auto-merge is on.`
        : `Review the copies and merge this pull request; ${appName} does not merge it by itself.`
    } Git sync applies it once merged. Closing it without merging leaves the files where they are, and ${appName} does not propose the move again.`,
  ].join("\n");
}

function writeHash(
  files: ReadonlyArray<{ path: string; content: string | null }>,
): string {
  return createHash("sha256").update(JSON.stringify(files)).digest("hex");
}

async function recorded(organizationId: string): Promise<Recorded | undefined> {
  try {
    return await cacheManager.get<Recorded>(stateKey(organizationId));
  } catch (error) {
    logger.warn(
      { organizationId, error },
      "OpenAPPA could not read where the move of the server files stands",
    );
    return undefined;
  }
}

function stateKey(organizationId: string): AllowedCacheKey {
  return `${CacheKey.OpenAppaPolicyCheck}-environments-move-${organizationId}`;
}

/** Where a pull request of ours stands: a merge names the commit it left. */
type PullState =
  | { state: "open"; pull: { number: number; url: string } }
  | { state: "merged"; mergeCommit: string }
  | { state: "closed" };

type RepositoryHost = {
  /** Our pull request by number: open, merged, or closed unmerged. */
  pull(number: number): Promise<PullState>;
  /** Whether `commit` has `ancestor` in its history. */
  contains(commit: string, ancestor: string): Promise<boolean>;
  /** Close a pull request of ours, saying why; a failure is logged. */
  closePull(number: number, why: string): Promise<void>;
  /**
   * Whether someone declined the move: the newest pull request on its
   * branch was closed without merging, and not by Archestra. A history that
   * cannot be read now proves nothing either way: it throws, and the next
   * look reads it again.
   */
  declined(): Promise<boolean>;
};

/** Archestra's own close of a move pull request, which declines nothing. */
function closedBody(why: string): string {
  return `Closed by ${archestraMcpBranding.appName}: ${why}.`;
}

async function repositoryHost(
  source: FolderSource,
): Promise<RepositoryHost | null> {
  if (source.gitlabTokenId) {
    const access = await resolveOpenAppaGitlabAccess({
      organizationId: source.organizationId,
      gitlabTokenId: source.gitlabTokenId,
    });
    const client = gitClient(access);
    return {
      async pull(number) {
        const request = await client.gitlabMergeRequest(source.repo, number);
        if (request.state === "open")
          return {
            state: "open",
            pull: { number: request.iid, url: request.webUrl },
          };
        return request.state === "merged" && request.mergeCommitSha
          ? { state: "merged", mergeCommit: request.mergeCommitSha }
          : { state: "closed" };
      },
      contains: (commit, ancestor) =>
        client.gitlabContains(source.repo, commit, ancestor),
      async closePull(number, why) {
        await client
          .json(`${client.repoApi(source.repo)}/merge_requests/${number}`, {
            method: "PUT",
            body: { state_event: "close", description: closedBody(why) },
          })
          .catch((error: unknown) =>
            logger.warn(
              { repo: source.repo, number, error },
              "OpenAPPA could not close a merge request that moves the server files",
            ),
          );
      },
      // Each merge request has a branch of its own: the one this look
      // recorded is the history, and its close is read through `pull`.
      declined: async () => false,
    };
  }
  const { token, api } = await resolveOpenAppaGithubAccess(source, {
    contents: "write",
    pull_requests: "write",
  });
  if (!token) return null;
  const base = `${api}/repos/${source.repo}`;
  const github = <T>(request: {
    url: string;
    method?: "GET" | "PATCH";
    body?: object;
  }) => githubJson<T>({ ...request, token, errors: githubPolicyChangeErrors });
  return {
    async pull(number) {
      const pull = await github<{
        number?: number;
        html_url?: string;
        state?: string;
        merged?: boolean;
        merge_commit_sha?: string | null;
      }>({ url: `${base}/pulls/${number}` });
      if (pull.state === "open" && pull.number && pull.html_url)
        return {
          state: "open",
          pull: { number: pull.number, url: pull.html_url },
        };
      return pull.merged && pull.merge_commit_sha
        ? { state: "merged", mergeCommit: pull.merge_commit_sha }
        : { state: "closed" };
    },
    async contains(commit, ancestor) {
      if (commit === ancestor) return true;
      const compared = await github<{ status?: string }>({
        url: `${base}/compare/${ancestor}...${commit}`,
      });
      return compared.status === "ahead" || compared.status === "identical";
    },
    async closePull(number, why) {
      await github({
        url: `${base}/pulls/${number}`,
        method: "PATCH",
        body: { state: "closed", body: closedBody(why) },
      }).catch((error: unknown) =>
        logger.warn(
          { repo: source.repo, number, error },
          "OpenAPPA could not close a pull request that moves the server files",
        ),
      );
    },
    async declined() {
      const owner = source.repo.slice(0, source.repo.indexOf("/"));
      const head = encodeURIComponent(`${owner}:${ENVIRONMENTS_MOVE_BRANCH}`);
      // Every move pull request GitHub keeps, in whatever order it lists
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
          url: `${base}/pulls?state=all&head=${head}&per_page=100&page=${page}`,
        });
        for (const pull of pulls)
          if (
            typeof pull.number === "number" &&
            pull.number > (newest?.number ?? 0)
          )
            newest = { ...pull, number: pull.number };
        if (pulls.length < 100) break;
        if (page === HISTORY_PAGES)
          throw new ApiError(
            502,
            "Too many pull requests on the move's branch to read",
          );
      }
      const declined =
        newest?.state === "closed" &&
        !newest.merged_at &&
        !newest.body?.startsWith(closedBody("").slice(0, -2));
      if (declined)
        logger.info(
          { organizationId: source.organizationId, pull: newest?.number },
          "OpenAPPA leaves the move of the server files to people: its pull request was closed without merging",
        );
      return declined;
    },
  };
}

/** A list as a sentence writes it: "A and B", "A, B, and C". */
const LIST = new Intl.ListFormat("en", { style: "long", type: "conjunction" });

/** Why one of the built-in environment's validations stays, as a sentence part. */
function validationKeptSentence(params: {
  reason: ValidationKeptReason;
  list: (keys: readonly string[]) => string;
  /** The built-in environment's name. */
  defaultName: string;
}): string {
  const { reason, defaultName } = params;
  switch (reason.kind) {
    case "other_calls":
      return `it calls ${LIST.format(reason.calls.map((call) => `\`${call}\``))}, which ${defaultName}'s policy rules`;
    case "uncopied":
      return `${params.list(reason.environments)} ${reason.environments.length === 1 ? "has" : "have"} a server it calls and ${reason.environments.length === 1 ? "holds" : "hold"} no validation of its name`;
    case "root_rule":
      return `${defaultName}'s policy keeps a rule${reason.rule ? `, \`${reason.rule}\`,` : ""} for ${reason.server}'s ${reason.tool}`;
    case "different":
      return `${params.list(reason.environments)} ${reason.environments.length === 1 ? "holds" : "hold"} another validation under its name`;
    case "unreadable_copy":
      return `a copy in the folder of ${params.list(reason.environments)} would not be read: its path would be longer than 240 characters, or hold a character other than letters, digits, \`.\`, \`_\` and \`-\``;
    case "same_name":
      return `\`${reason.path}\` has the same file name and says something else, and an environment holds one validation of a name`;
  }
}

/**
 * The validations at these repository paths at the source's commit, by
 * path: the built-in environment's, in the validations' directory, and
 * those in environments' folders. One the commit does not hold is left out.
 */
async function validationTextsAt(params: {
  organizationId: string;
  source: FolderSource;
  paths: readonly string[];
}): Promise<Map<string, string>> {
  const { organizationId, source } = params;
  const texts = new Map<string, string>();
  const directory =
    (await OpenAppaPolicyTestsModel.find(organizationId))?.directory ??
    "traces";
  const root = params.paths.filter(
    (path) =>
      directory !== "" &&
      path.startsWith(`${directory}/`) &&
      !path.slice(directory.length + 1).includes("/"),
  );
  if (root.length > 0)
    for (const file of await loadAppaGithubPolicyTests({
      source,
      directory,
      allowEmpty: true,
    }))
      if (root.includes(file.path)) texts.set(file.path, file.content);
  // The rest are in environments' folders, read from the policy's folder.
  const folder = repositoryPath(source, "");
  const inPolicy = new Map(
    params.paths.flatMap((path) =>
      root.includes(path)
        ? []
        : folder === ""
          ? [[path, path] as const]
          : path.startsWith(`${folder}/`)
            ? [[path.slice(folder.length + 1), path] as const]
            : [],
    ),
  );
  if (inPolicy.size > 0)
    for (const [path, text] of await openappaRepositoryIncludes.read({
      source,
      commit: source.sourceCommit,
      paths: [...inPolicy.keys()],
    }))
      texts.set(inPolicy.get(path) ?? path, text);
  return texts;
}
