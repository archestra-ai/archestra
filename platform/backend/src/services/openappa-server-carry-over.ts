import { randomUUID } from "node:crypto";
import { catalogToolPrefix } from "@archestra/shared";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import { userHasPermission } from "@/auth";
import { type AllowedCacheKey, CacheKey, cacheManager } from "@/cache-manager";
import { enterpriseTier } from "@/enterprise-tier";
import logger from "@/logging";
import EnvironmentModel from "@/models/environment";
import GuardrailsPolicyModel, {
  revisionsStampAfter,
} from "@/models/guardrails-policy";
import InternalMcpCatalogModel, {
  catalogNameAudienceOf,
} from "@/models/internal-mcp-catalog";
import McpCatalogTeamModel from "@/models/mcp-catalog-team";
import OpenAppaGithubSyncModel from "@/models/openappa-github-sync";
import OrganizationModel from "@/models/organization";
import UserModel from "@/models/user";
import {
  catalogToolPrefixes,
  openappaBatteriesService,
} from "@/openappa/batteries";
import {
  ENVIRONMENT_MANIFEST_FILE,
  ENVIRONMENT_POLICY_FILE,
  ENVIRONMENTS_FOLDER,
  placedEnvironmentFolders,
  resolveEnvironmentFolders,
} from "@/openappa/environment-folders";
import { bundledEntry, openappaDeclarations } from "@/openappa/declarations";
import { serverAliases } from "@/openappa/environment-identities";
import { levelBatteries, levelTargets } from "@/openappa/environment-levels";
import {
  DEFAULT_ENVIRONMENT_KEY,
  environmentIdOf,
  environmentKey,
} from "@/openappa/environment-key";
import {
  carriedFolderFiles,
  type FolderCarryOver,
  rootCarriedOver,
  withFolderCarryOver,
} from "@/openappa/folder-carry-over";
import {
  clonedServerLevel,
  movedServerLevels,
  movedServerLevelsReplacing,
  nameBoundElsewhere,
  nameHeld,
  ownNames,
  renamedServerBindings,
  restoredServerGuardrails,
  type ServerBinding,
  unreachedRootNames,
  withNamesRemoved,
  withoutServerGuardrails,
} from "@/openappa/level-carry-over";
import {
  type CarryOver,
  type CarryOverMode,
  carriedPolicyText,
  carryOverBranch,
  deletedServerLabel,
  deletionNote,
  type GuardrailsDeletion,
  includedFileErrors,
  isServerRulesFile,
  lastDeletionOf,
  namesServerGuardrails,
  repositoryIncludePaths,
  serverFileHoldsRules,
  serverGuardrailsOf,
  serverRulesFolderOf,
  serverRulesPath,
  withCarryOver,
  withGuardrailsDeletion,
  withIncludeEntry,
  withoutIncludeEntry,
  withRequester,
  withServerGuardrailsRemoved,
  withServerGuardrailsRestored,
} from "@/openappa/policy-text";
import {
  GUARDRAILS_REVISION_CONFLICT,
  guardrailsPolicyService,
} from "@/services/guardrails-policy";
import { policyDiff } from "@/services/guardrails-policy-proposal";
import { catalogToolPrefixAfterRename } from "@/services/mcp-tool-names";
import { plannedServerLeavingDefault } from "@/services/openappa-environments-move";
import { githubJson, githubSyncErrors } from "@/services/openappa-github";
import {
  openappaRepositoryIncludes,
  repositoryPath,
  resolveOpenAppaGithubAccess,
} from "@/services/openappa-github-access";
import {
  checkAppaPullRequestsSoon,
  checkWrittenPolicy,
  liveEnvironmentNames,
  POLICY_CHECK_NAME,
  stuckMergeReasons,
  syncAppaGithubPolicy,
} from "@/services/openappa-github-sync";
import { plannedRulesOfServerLeavingDefault } from "@/services/openappa-root-rules-move";
import { openGithubPull } from "@/services/openappa-server-rules";
import { ApiError } from "@/types";
import type {
  CarriedGuardrails,
  ServerRulesMovePreview,
  ServerRulesMoveProgress,
} from "@/types/openappa-github-sync";

/**
 * An MCP server's Guardrails follow it when it is cloned, renamed, moved to
 * another environment or deleted: every rule for its tools and the batteries
 * its tools are bound to. A clone gets the same guardrails as its source,
 * which keeps its own; a rename binds them to the new name; a move takes
 * them to the server's new environment; a deletion comments them out under a
 * note that says who deleted the server and when, and a restore brings them
 * back. `level-carry-over.ts` says what each writes at which level of the
 * policy.
 *
 * Whoever may do that to the server carries its guardrails along, whatever
 * they may change in the policy otherwise: what is carried is the policy as
 * it was, for the clone, under the new name or where the server is now.
 * Without Git sync the policy is rewritten at once, in the level of the
 * server's environment. With Git sync, the deployment's GitHub App opens a
 * pull request that the policy check confirms is that carry-over and nothing
 * more, merges it as soon as its checks pass, with auto-merge on or off, and
 * Git sync pulls the policy right after. A change its guardrails could not
 * follow is refused before anything changes.
 */

/**
 * What a move does with the rules the policy of the environment the server
 * goes to already holds under its name: `replace` writes the server's own
 * over those for the same tools, `keep` leaves that policy as it is and
 * takes the server's own out of the policy of the environment it leaves.
 */
export type HeldRulesChoice = "replace" | "keep";

/**
 * The `internal_code` of a move refused until its caller says which rules
 * the server follows where it goes: the form asks, and saves again with the
 * answer.
 */
const GUARDRAILS_MOVE_CHOICE = "guardrails_move_choice";

type Caller = { organizationId: string; userId: string };
type Server = {
  prefix: string;
  name: string;
  /** The environment it is in; null or absent for the Default one. */
  environmentId?: string | null;
};

/**
 * Refuse a clone or a rename the server's Guardrails could not follow, before
 * anything changes, so that neither stands without them. A server with none
 * of its own is never refused. Otherwise the other name may not be one the
 * policy already has rules for where the server will be, which they would
 * mix with, nor one another server there carries; the rules must stay valid
 * under it; and with Git sync only the App carries them, once Git sync has
 * pulled the policy. A refusal of the name carries the name conflict's code,
 * so the form shows it on the Name field.
 */
export async function assertServerGuardrailsCanFollow(
  params: Caller & {
    kind: "clone" | "rename";
    from: Server & { catalogId: string };
    /** The clone's name, or the new one, and the tool prefix it gives. */
    to: Server;
  },
): Promise<void> {
  if (!enterpriseTier.isOpenappaActive()) return;
  const { organizationId, kind, from, to } = params;
  const source = await OpenAppaGithubSyncModel.find(organizationId);
  const syncing = source?.interval ? source : null;
  if (!syncing) {
    await assertLevelsCanFollow(params);
    return;
  }
  // The root's rules for a tool prefix are every environment's: under the
  // same one, only what the source's environment holds for it goes along,
  // to another environment.
  const samePrefix = from.prefix === to.prefix;
  if (
    samePrefix &&
    environmentKey(from.environmentId) === environmentKey(to.environmentId)
  )
    return;
  const refuse = refusals(params);
  const unread = (error: unknown): never => {
    if (error instanceof ApiError)
      throw new ApiError(error.statusCode, refuse.unread(error.message));
    throw error;
  };
  const environmentHas = (server: Server) =>
    environmentHolds({
      organizationId,
      source: syncing,
      environmentId: server.environmentId,
      prefix: server.prefix,
    }).catch(unread);
  const own = await environmentHas(from);
  const { repo, path, sourceCommit } = syncing;
  // Until Git sync has pulled the policy, the deployment's own policy is in
  // force, and a setup pull request carries it as it was: a carry-over has
  // nowhere to go.
  if (!repo || !path || !sourceCommit) {
    const { content } = await guardrailsPolicyService.get(organizationId);
    if (
      own ||
      (!samePrefix && namesServerGuardrails({ content, prefix: from.prefix }))
    )
      throw new ApiError(
        409,
        syncing.setupPullRequestNumber ? refuse.settingUp : refuse.notPulled,
      );
    return;
  }
  const folder = serverRulesFolderOf(source);
  const holds = samePrefix
    ? null
    : await guardrailsHeld({
        organizationId,
        path,
        folder,
        prefixes: [from.prefix, to.prefix],
      }).catch(unread);
  // A name rules are written under, bound to another server by an alias,
  // is that server's: rules written for this one would reach the other.
  if (holds?.aliases.has(to.prefix) && holds.rules(to.prefix))
    throw new ApiError(409, refuse.held, NAME_CONFLICT);
  if (!own && !holds?.(from.prefix)) return;
  if (!syncing.githubAppConfigId || syncing.gitlabTokenId)
    throw new ApiError(409, refuse.withoutApp);
  if (holds) {
    if (
      await anotherServerCarries({
        organizationId,
        prefix: to.prefix,
        except: kind === "rename" ? from.catalogId : null,
      })
    )
      throw new ApiError(409, refuse.shared, NAME_CONFLICT);
    if (holds(to.prefix) || holds.aliases.has(to.prefix))
      throw new ApiError(409, refuse.held, NAME_CONFLICT);
  }
  // The policy of the environment the clone or the new name is in may not
  // have rules for that name already: its own would mix with them.
  if (await environmentHas(to))
    throw new ApiError(409, refuse.held, NAME_CONFLICT);
  // A rename copies what a server of the old name elsewhere still shares.
  const mode: CarryOverMode =
    kind === "clone" ||
    (await anotherServerCarries({
      organizationId,
      prefix: from.prefix,
      except: from.catalogId,
    }))
      ? "copy"
      : "move";
  const access = await resolveOpenAppaGithubAccess(syncing, {
    contents: "write",
    pull_requests: "write",
  }).catch((error: unknown) => {
    if (error instanceof ApiError)
      throw new ApiError(409, refuse.appAccess(error.message));
    throw error;
  });
  if (!access.token) throw new ApiError(409, refuse.withoutApp);
  const plan = await plannedCarryOver({
    organizationId,
    source: { ...syncing, repo, path, sourceCommit },
    kind,
    mode,
    from,
    to,
  }).catch(unread);
  if (plan.refusal?.kind === "conflict")
    throw new ApiError(409, refuse.annotator(plan.refusal.annotator));
  if (plan.refusal?.kind === "unfollowable")
    throw new ApiError(409, refuse.unfollowable);
  if (plan.refusal?.kind === "followed")
    throw new ApiError(409, refuse.followed(plan.here, plan.there));
  if (plan.errors.length > 0)
    throw new ApiError(409, refuse.invalid(plan.errors), NAME_CONFLICT);
}

/**
 * Refuse a new MCP server a name the policy's rules are written under while
 * an alias binds that name to another server where it will be: rules written
 * for the new one would reach the other. A clone or a rename is checked for
 * it with the rest.
 */
export async function assertServerNameUnbound(params: {
  organizationId: string;
  name: string;
  prefix: string;
  /** The environment the server will be in; null for the Default one. */
  environmentId: string | null;
}): Promise<void> {
  if (!enterpriseTier.isOpenappaActive()) return;
  const { organizationId, prefix } = params;
  const refused = new ApiError(
    409,
    `Guardrails policy rules exist for server name ${params.name} and would collide. Choose another name.`,
    NAME_CONFLICT,
  );
  const source = await OpenAppaGithubSyncModel.find(organizationId);
  const syncing = source?.interval ? source : null;
  if (!syncing) {
    const [root, level] = await Promise.all([
      guardrailsPolicyService.get(organizationId),
      guardrailsPolicyService.getLevel({
        organizationId,
        environment: environmentKey(params.environmentId),
      }),
    ]);
    if (
      nameBoundElsewhere({
        root: root.content,
        level: level.content,
        name: prefix,
      })
    )
      throw refused;
    return;
  }
  const settingUp = !syncing.repo || !syncing.path || !syncing.sourceCommit;
  // A repository that cannot be read now refuses nothing.
  const holds = await guardrailsHeld({
    organizationId,
    path: settingUp ? null : syncing.path,
    folder: serverRulesFolderOf(source),
    prefixes: [prefix],
  }).catch((error: unknown) => {
    if (error instanceof ApiError) return null;
    throw error;
  });
  if (holds?.aliases.has(prefix) && holds.rules(prefix)) throw refused;
}

/**
 * Carry a server's guardrails over to its clone (`clone`) or its new name
 * (`rename`). Null when nothing in the policy is the server's. Never throws:
 * what could not be carried is a `failed` outcome, and the clone or the
 * rename stands either way. `assertServerGuardrailsCanFollow` refused what
 * it could foresee; what is left is a race or an outage.
 */
export async function carryServerGuardrails(
  params: Caller & {
    kind: "clone" | "rename";
    from: Server;
    /** The clone, or the server under its new name. */
    to: Server & { catalogId: string };
  },
): Promise<CarriedGuardrails | null> {
  if (!enterpriseTier.isOpenappaActive()) return null;
  try {
    const source = await OpenAppaGithubSyncModel.find(params.organizationId);
    const syncing = source?.interval ? source : null;
    if (!syncing) return await carryInLevels(params);
    const { from, to } = params;
    // The root's rules for a tool prefix are every environment's: under the
    // same one, only what the source's environment holds for it goes along,
    // to another environment.
    const samePrefix = from.prefix === to.prefix;
    if (
      samePrefix &&
      environmentKey(from.environmentId) === environmentKey(to.environmentId)
    )
      return null;
    // A server with no Guardrails of its own has nothing to carry, whatever
    // its new name or Git sync's state.
    const settingUp = !syncing.repo || !syncing.path || !syncing.sourceCommit;
    const holds = samePrefix
      ? null
      : await guardrailsHeld({
          organizationId: params.organizationId,
          path: settingUp ? null : syncing.path,
          folder: serverRulesFolderOf(source),
          prefixes: [from.prefix],
        });
    const own = await environmentHolds({
      organizationId: params.organizationId,
      source: syncing,
      environmentId: from.environmentId,
      prefix: from.prefix,
    });
    if (!own && !holds?.(from.prefix)) return null;
    const mode = samePrefix ? "copy" : await carryOverMode(params);
    return await carryThroughRepository({
      ...params,
      mode,
      source: syncing,
      // The form that renamed it, or made the clone, follows the pull
      // request by the server's id.
      catalogId: to.catalogId,
    });
  } catch (error) {
    if (!(error instanceof ApiError))
      logger.warn(
        { organizationId: params.organizationId, error },
        "OpenAPPA could not carry an MCP server's Guardrails over",
      );
    return {
      state: "failed",
      reason:
        error instanceof ApiError
          ? error.message
          : `${params.to.name} has no Guardrails of its own yet: they could not be carried over from ${params.from.name}.`,
    };
  }
}

/**
 * Refuse moving a server to another environment when its Guardrails could
 * not go with it, before anything changes: they would not be valid in the
 * level of the environment it goes to, or that level already has rules for
 * its name and the caller has not said which ones the server follows there
 * (`held`). That last refusal carries `GUARDRAILS_MOVE_CHOICE`. A server
 * with no rules of its own in the level it leaves is never refused.
 */
export async function assertServerGuardrailsCanMove(
  params: Caller & {
    server: Server & { catalogId: string };
    /** The environment it goes to; null for the Default one. */
    environmentId: string | null;
    held?: HeldRulesChoice;
  },
): Promise<void> {
  const refusal = await moveRefusal(params);
  if (refusal === null) return;
  if (refusal.choice)
    throw new ApiError(409, refusal.reason, GUARDRAILS_MOVE_CHOICE);
  const to = await environmentName(params.organizationId, params.environmentId);
  throw new ApiError(
    409,
    `${params.server.name} can't be moved to ${to}. ${refusal.reason}`,
  );
}

/**
 * Why a server's Guardrails could not go with it to another environment, as
 * a sentence of its own, or null when they can, or it has none to take. For
 * a move that asks no one which rules the server follows where it goes, as
 * the one out of an environment being deleted.
 */
export async function serverGuardrailsMoveRefusal(params: {
  organizationId: string;
  server: Server & { catalogId: string };
  environmentId: string | null;
}): Promise<string | null> {
  const refusal = await moveRefusal(params);
  if (refusal === null) return null;
  return refusal.choice
    ? `${refusal.reason}. Move ${params.server.name} there on its own first, to choose which rules it follows.`
    : refusal.reason;
}

/**
 * What renaming the server, or moving it to another environment, does with
 * its Guardrails rules, for the form to show before the change is made: each
 * policy text it writes, before and after, for either answer where the
 * policy a move goes to already holds rules for its name; that nothing
 * changes; or why the change is refused. A rename whose rules follow the new
 * name is not also moved in the same save: each plans from the policy as it
 * stands, which the other has not changed yet. It changes nothing.
 */
export async function previewServerGuardrailsMove(
  params: Parameters<typeof previewServerRulesMove>[0],
): Promise<ServerRulesMovePreview> {
  const preview = await previewServerRulesMove(params);
  if (preview.outcome === "refused" || params.clone || params.deleting)
    return preview;
  // What the batteries its environment connects for itself read where it
  // goes: shown beside the rules, since no credential moves by itself.
  const batteries = await openappaBatteriesService.connectionsFollowing(params);
  return batteries.length > 0 ? { ...preview, batteries } : preview;
}

async function previewServerRulesMove(
  params: Caller & {
    catalogId: string;
    /** The environment it would be in; null for the built-in one. */
    environmentId: string | null;
    /** The name it would have; left out when it keeps its own. */
    name?: string;
    /**
     * Asked for a clone of the server, named `name`, in `environmentId`,
     * rather than for the server itself.
     */
    clone?: boolean;
    /** Asked for deleting the server: its rules are deleted. */
    deleting?: boolean;
  },
): Promise<ServerRulesMovePreview> {
  const { organizationId, userId } = params;
  const catalog = await InternalMcpCatalogModel.findById(params.catalogId, {
    organizationId,
    userId,
    expandSecrets: false,
  });
  if (!catalog)
    throw new ApiError(404, "MCP server not found or you don't have access");
  const server = {
    prefix: catalogToolPrefix(catalog),
    name: catalog.name,
    catalogId: catalog.id,
    environmentId: catalog.environmentId ?? null,
  };
  const source = await OpenAppaGithubSyncModel.find(organizationId);
  const [from, to] = await Promise.all([
    environmentName(organizationId, server.environmentId),
    environmentName(organizationId, params.environmentId),
  ]);
  const base = {
    from,
    to,
    delivery: source?.interval
      ? ("pull_request" as const)
      : ("policy" as const),
  };
  const name = params.name?.trim();
  const refused = (error: unknown) => {
    if (!(error instanceof ApiError)) throw error;
    return {
      ...base,
      outcome: "refused" as const,
      reason: error.message,
      ...(error.internalCode === NAME_CONFLICT ? { nameConflict: true } : {}),
    };
  };
  if (params.deleting) {
    if (!enterpriseTier.isOpenappaActive()) return { ...base, outcome: "none" };
    const documents = await deletedPreview({
      organizationId,
      userId,
      catalog,
    }).catch(refused);
    if (!Array.isArray(documents)) return documents;
    return documents.length > 0
      ? { ...base, outcome: "moves", documents }
      : { ...base, outcome: "none" };
  }
  if (params.clone) {
    if (!enterpriseTier.isOpenappaActive() || !name)
      return { ...base, outcome: "none" };
    const documents = await clonedPreview({
      organizationId,
      userId,
      server,
      clone: {
        name,
        prefix: catalogToolPrefix({ name }),
        environmentId: params.environmentId,
      },
    }).catch(refused);
    if (!Array.isArray(documents)) return documents;
    return documents.length > 0
      ? { ...base, outcome: "moves", documents }
      : { ...base, outcome: "none" };
  }
  const moving =
    environmentKey(server.environmentId) !==
    environmentKey(params.environmentId);
  const renaming = name !== undefined && name !== "" && name !== catalog.name;
  if (!enterpriseTier.isOpenappaActive() || (!moving && !renaming))
    return { ...base, outcome: "none" };
  if (renaming) {
    const renamed = {
      ...server,
      name,
      prefix: await catalogToolPrefixAfterRename({
        catalogId: catalog.id,
        name,
      }),
    };
    const followed = await renamedPreview({
      organizationId,
      userId,
      catalog,
      server,
      renamed,
    }).catch(refused);
    if (followed.outcome === "refused") return followed;
    if (followed.documents.length > 0) {
      if (moving)
        return {
          ...base,
          outcome: "refused",
          reason: oneChangeAtATime(name, to),
        };
      return { ...base, outcome: "moves", documents: followed.documents };
    }
    if (!moving) return { ...base, outcome: "none" };
  }
  // A name the environment already has refuses the move before its rules
  // are looked at: there is nothing to choose between then.
  const taken = await InternalMcpCatalogModel.assertRootNameAvailable({
    name: catalog.name,
    organizationId,
    environmentId: params.environmentId,
    audience: await catalogNameAudienceOf(catalog),
    excludeId: catalog.id,
    toolPrefix: catalog.toolPrefix,
  }).then(
    () => null,
    (error: unknown) => {
      if (error instanceof ApiError) return error.message;
      throw error;
    },
  );
  if (taken !== null) return { ...base, outcome: "refused", reason: taken };
  const move = { organizationId, server, environmentId: params.environmentId };
  const refusal = await moveRefusal(move);
  if (refusal && !refusal.choice)
    return { ...base, outcome: "refused", reason: refusal.reason };
  const shown = { ...move, userId };
  if (refusal) {
    const [replace, keep] = await Promise.all([
      movedDocuments({ ...shown, held: "replace" }),
      movedDocuments({ ...shown, held: "keep" }),
    ]);
    return {
      ...base,
      outcome: "choice",
      reason: refusal.reason,
      choices: { replace, keep },
    };
  }
  const documents = await movedDocuments(shown);
  if (documents.length > 0) return { ...base, outcome: "moves", documents };
  // Nothing is written: rules it has where it is stay there.
  const stay = await holdsRulesWhereItIs({
    organizationId,
    source: source?.interval ? source : null,
    server,
  });
  return { ...base, outcome: "none", ...(stay ? { rulesStay: true } : {}) };
}

/** What a rename and a move asked for at once are told, where the rules follow the new name. */
function oneChangeAtATime(name: string, to: string): string {
  return `Its Guardrails rules follow one change at a time. Save the new name first, then move ${name} to ${to}.`;
}

/**
 * Refuse a rename and a move asked for in one save where the server's rules
 * follow its new name, as the form's preview does: the move is planned from
 * the policy the rename leaves, so a move refused after the rename would
 * leave the server renamed. Before anything changes.
 */
export async function assertGuardrailsFollowOneChange(
  params: Caller & {
    catalogId: string;
    /** The name it would have. */
    name: string;
    /** The environment it would be in; null for the built-in one. */
    environmentId: string | null;
  },
): Promise<void> {
  const preview = await previewServerGuardrailsMove(params);
  if (
    preview.outcome === "refused" &&
    preview.reason === oneChangeAtATime(params.name.trim(), preview.to)
  )
    throw new ApiError(409, preview.reason);
}

/**
 * How far the pull request that carries a moved server's Guardrails rules
 * has come, for the form that follows it: read as recorded, and while it
 * still waits, checked, merged and pulled now rather than at the minute's
 * round. Null when no move of the server opened one.
 */
export async function followServerGuardrailsMove(
  params: Caller & { catalogId: string },
): Promise<ServerRulesMoveProgress | null> {
  const { organizationId, userId, catalogId } = params;
  const [catalog, recorded] = await Promise.all([
    InternalMcpCatalogModel.findById(catalogId, {
      organizationId,
      userId,
      expandSecrets: false,
    }),
    cacheManager
      .get<ServerRulesMoveProgress>(moveProgressKey(organizationId, catalogId))
      .catch(() => undefined),
  ]);
  // A deleted server's own deletion is still followed by whoever could
  // reach it.
  const deleted =
    !catalog &&
    recorded?.change?.kind === "delete" &&
    (await McpCatalogTeamModel.userHasCatalogAccess({
      userId,
      catalogId,
      organizationId,
    }));
  if (!catalog && !deleted)
    throw new ApiError(404, "MCP server not found or you don't have access");
  const known = recorded;
  if (!known) return null;
  if (known.state === "applied" || known.state === "closed") return known;
  const source = await OpenAppaGithubSyncModel.find(organizationId);
  if (!source?.interval || !source.repo) return known;
  const repo = source.repo;
  const landed = await landCarryOver({
    organizationId,
    source: { ...source, repo },
    number: known.pullRequest.number,
    wait: 0,
  }).catch((error: unknown) => {
    if (error instanceof ApiError) return null;
    throw error;
  });
  if (landed === null) return known;
  const held =
    landed.state === "open"
      ? (await stuckMergeReasons({ organizationId, repo }))[
          String(known.pullRequest.number)
        ]
      : undefined;
  const next: ServerRulesMoveProgress = {
    pullRequest: known.pullRequest,
    ...(known.change ? { change: known.change } : {}),
    state: landed.state === "open" ? "opened" : landed.state,
    ...(held ? { held } : {}),
    ...(landed.state === "merged" && landed.syncError
      ? { syncError: landed.syncError }
      : {}),
  };
  await recordMoveProgress({ organizationId, catalogId, progress: next });
  return next;
}

/**
 * Why a move is refused, or null when it is not. With `choice`, the reason
 * is that the policy where the server goes holds rules under its name, and
 * the move goes ahead once its caller says which ones it follows (`held`).
 */
async function moveRefusal(params: {
  organizationId: string;
  server: Server & { catalogId: string };
  environmentId: string | null;
  held?: HeldRulesChoice;
}): Promise<{ reason: string; choice: boolean } | null> {
  if (!enterpriseTier.isOpenappaActive()) return null;
  const { organizationId, server } = params;
  const refused = (reason: string | null) =>
    reason === null ? null : { reason, choice: false };
  const source = await OpenAppaGithubSyncModel.find(organizationId);
  if (source?.interval) return repositoryMoveRefusal({ ...params, source });
  const plan = await plannedMove(params);
  const to = await environmentName(organizationId, params.environmentId);
  if (plan.refusal?.kind === "held")
    return plan.refusal.choice
      ? { reason: heldRules(to, server.name), choice: true }
      : refused(
          `${heldRules(to, server.name)}, and a line of that policy binds the name to another server. Change the policy first.`,
        );
  if (plan.refusal?.kind === "followed")
    return refused(
      `Its Guardrails rules would go to the policy of ${to}, which every other environment follows, and another MCP server named ${server.name} would follow them too. Move them in the policy first.`,
    );
  if (plan.refusal?.kind === "conflict")
    return refused(
      `Its Guardrails rules use the annotator ${plan.refusal.annotator}, and the Guardrails policy of ${to} has another one of that name. Rename one of the two first.`,
    );
  if (plan.refusal?.kind === "unfollowable")
    return refused(
      "Its Guardrails rules are written in a way they could not be moved along. Move them in the policy first.",
    );
  const errors = await levelErrors({ organizationId, changes: plan.changes });
  return refused(
    errors.length > 0
      ? `Its Guardrails rules would not be valid there: ${errors.join("; ")}. Change the policy first.`
      : null,
  );
}

/** One policy text a move writes, as the form shows it. */
type MovedDocument = NonNullable<ServerRulesMovePreview["documents"]>[number];

/**
 * The policy texts a move that is not refused writes, before and after: the
 * policies of the two environments without Git sync, the repository's files
 * with it. None when the server has no rules to take. A policy the caller
 * may not read is shown as the rules it holds for the server's tools alone
 * (`partial`), and left out when the move changes none of those: moving a
 * server shows nobody a policy they could not open.
 */
async function movedDocuments(params: {
  organizationId: string;
  userId: string;
  server: Server & { catalogId: string };
  environmentId: string | null;
  held?: HeldRulesChoice;
  /**
   * The server under its new name, for a rename, which stays where it is;
   * or its clone, in the environment `environmentId` names.
   */
  followed?: { kind: "clone" | "rename"; to: Server };
}): Promise<MovedDocument[]> {
  const { organizationId, userId, server } = params;
  const nothing: MovedDocument[] = [];
  const here = environmentKey(server.environmentId);
  const there = environmentKey(params.environmentId);
  const documents = (texts: readonly WrittenText[]) =>
    shownDocuments({ organizationId, userId, server, texts });
  const source = await OpenAppaGithubSyncModel.find(organizationId);
  if (source?.interval) {
    const { repo, path, sourceCommit } = source;
    if (!repo || !path || !sourceCommit) return nothing;
    const accepted = { ...source, repo, path, sourceCommit };
    const { followed } = params;
    if (
      !followed &&
      !(await holdsWhereItLeaves({
        organizationId,
        source,
        server,
        environmentId: params.environmentId,
        pending: server.catalogId,
      }))
    )
      return nothing;
    const planned = followed
      ? await plannedCarryOver({
          organizationId,
          source: accepted,
          kind: followed.kind,
          // A clone copies; a rename copies what a server of the old name
          // elsewhere still shares.
          mode:
            followed.kind === "clone" ||
            (await anotherServerCarries({
              organizationId,
              prefix: server.prefix,
              except: server.catalogId,
            }))
              ? "copy"
              : "move",
          from: server,
          to: followed.to,
        })
      : await plannedCarryOver({
          organizationId,
          source: accepted,
          kind: "move",
          mode: "move",
          from: server,
          to: { ...server, environmentId: params.environmentId },
          pending: server.catalogId,
          ...(params.held ? { held: params.held } : {}),
        });
    if (planned.refusal) return nothing;
    const before = await openappaRepositoryIncludes.readAccepted({
      organizationId,
      paths: planned.files.map((file) => file.path),
    });
    const servers = serverRulesFolderOf(source);
    const rootName = path.slice(path.lastIndexOf("/") + 1);
    /** What a file is, and which environment's: by its folder, or the root's. */
    const described = (file: string) => {
      const folders = [
        { folder: planned.folders?.target ?? "", key: there },
        { folder: planned.folders?.source ?? "", key: here },
      ];
      const inFolder = folders.find(
        ({ folder }) => folder !== "" && file.startsWith(`${folder}/`),
      );
      const inner = inFolder ? file.slice(inFolder.folder.length + 1) : file;
      const kind: MovedDocument["kind"] =
        inFolder && inner === ENVIRONMENT_MANIFEST_FILE
          ? "manifest"
          : inner !== (inFolder ? ENVIRONMENT_POLICY_FILE : rootName) &&
              isServerRulesFile(servers, inner)
            ? "server_rules"
            : "policy";
      return { kind, environment: inFolder?.key ?? DEFAULT_ENVIRONMENT_KEY };
    };
    return documents(
      planned.files.map((file) => ({
        path: repositoryPath(source, file.path),
        before: before.get(file.path) ?? null,
        after: file.content,
        ...described(file.path),
      })),
    );
  }
  const policies = (changes: Parameters<typeof shownPolicies>[0]["changes"]) =>
    shownPolicies({ organizationId, userId, server, changes });
  if (params.followed) {
    const { kind, to } = params.followed;
    const plan = await plannedFollow({
      organizationId,
      kind,
      from: server,
      to,
      except: kind === "rename" ? server.catalogId : null,
      asking: true,
    });
    return plan.refusal !== null || !plan.change
      ? nothing
      : policies([plan.change]);
  }
  const plan = await plannedMove(params);
  return plan.refusal ? nothing : policies(plan.changes);
}

/** One policy text a change of a server writes, before and after. */
type WrittenText = {
  path: string;
  before: string | null;
  after: string | null;
  kind: MovedDocument["kind"];
  /** The key of the environment the text is of. */
  environment: string;
};

/**
 * The policy texts a change of the server writes, as the form shows them: a
 * policy the caller may not read is shown as the rules it holds for the
 * server's tools alone (`partial`), and left out when the change touches
 * none of those, so a change shows nobody a policy they could not open.
 */
async function shownDocuments(params: {
  organizationId: string;
  userId: string;
  server: Server;
  texts: readonly WrittenText[];
}): Promise<MovedDocument[]> {
  const { organizationId, userId, server, texts } = params;
  const reads = new Map<string, Promise<boolean>>();
  /** Whether the caller may read the policy of this environment, by its key. */
  const mayRead = (key: string) => {
    const known = reads.get(key);
    if (known) return known;
    const asked = Promise.all([
      userHasPermission(userId, organizationId, "guardrailsPolicy", "read"),
      guardrailsPolicyService
        .requireEnvironment({ organizationId, userId, environment: key })
        .then(
          () => true,
          (error: unknown) => {
            if (error instanceof ApiError) return false;
            throw error;
          },
        ),
    ]).then((allowed) => allowed.every(Boolean));
    reads.set(key, asked);
    return asked;
  };
  /** A policy's rules for the server's tools alone, with their comments. */
  const own = (text: string | null) =>
    text === null
      ? ""
      : serverGuardrailsOf({
          content: text,
          from: [server.prefix],
          to: null,
          annotators: false,
        });
  const listed = await Promise.all(
    texts.map(async (text): Promise<MovedDocument[]> => {
      const environment = await environmentName(
        organizationId,
        text.environment === DEFAULT_ENVIRONMENT_KEY ? null : text.environment,
      );
      const whole = text.kind !== "policy" || (await mayRead(text.environment));
      const before = whole ? text.before : own(text.before);
      const after = whole ? text.after : own(text.after);
      if (!whole && before === after) return [];
      return [
        {
          path: text.path,
          change: !whole
            ? "changed"
            : before === null
              ? "added"
              : after === null
                ? "removed"
                : "changed",
          before: before ?? "",
          after: after ?? "",
          diff: policyDiff({
            before: before ?? "",
            after: after ?? "",
            path: text.path,
          }).diff,
          kind: text.kind,
          environment,
          ...(whole ? {} : { partial: true }),
        },
      ];
    }),
  );
  return listed.flat();
}

/** The policy's own texts a change writes without Git sync, as the form shows them. */
function shownPolicies(params: {
  organizationId: string;
  userId: string;
  server: Server;
  changes: ReadonlyArray<{
    environment: string | null;
    previous: string;
    content: string;
  }>;
}): Promise<MovedDocument[]> {
  const { organizationId, changes } = params;
  return Promise.all(
    changes.map(async (change) => ({
      path: `Policy of ${await environmentName(organizationId, change.environment)}`,
      before: change.previous,
      after: change.content,
      kind: "policy" as const,
      environment: change.environment ?? DEFAULT_ENVIRONMENT_KEY,
    })),
  ).then((texts) => shownDocuments({ ...params, texts }));
}

/**
 * What deleting the server writes in the policy, for the form to show before
 * it is deleted: its own Guardrails rules deleted from each policy text that
 * has them. None when it has no rules
 * of its own, or another server's tools still carry its prefix. A deletion
 * its rules could not follow is refused as the deletion would be.
 */
async function deletedPreview(
  params: Caller & {
    catalog: {
      id: string;
      name: string;
      toolPrefix?: string | null;
      environmentId?: string | null;
    };
  },
): Promise<MovedDocument[]> {
  const { organizationId, userId } = params;
  const removal = await serverRemovalBy({
    organizationId,
    userId,
    catalogItem: params.catalog,
  });
  await assertServerGuardrailsCanBeCommentedOut(removal);
  const { server } = removal;
  const change = { ...removal, kind: "delete" as const };
  const source = await OpenAppaGithubSyncModel.find(organizationId);
  if (!source?.interval) {
    const plan = await plannedDeletionChange(change);
    return "unfollowable" in plan
      ? []
      : shownPolicies({
          organizationId,
          userId,
          server,
          changes: plan.changes,
        });
  }
  const { repo, path, sourceCommit } = source;
  if (!repo || !path || !sourceCommit) return [];
  const folder = serverRulesFolderOf(source);
  const holds = await guardrailsHeld({
    organizationId,
    path,
    folder,
    prefixes: [server.prefix],
  });
  const scope = await deletionScope({ ...change, holds, source });
  if (scope.names.length === 0 && !scope.environment) return [];
  const planned = await plannedRepositoryDeletionChange({
    ...change,
    ...scope,
    path,
    folder,
    source,
  });
  if (planned.unfollowable || planned.files.length === 0) return [];
  const [before, listings] = await Promise.all([
    openappaRepositoryIncludes.readAccepted({
      organizationId,
      paths: planned.files.map((file) => file.path),
    }),
    openappaRepositoryIncludes.environmentFolders({
      source: { ...source, repo, path },
      commit: sourceCommit,
    }),
  ]);
  const { folders } = resolveEnvironmentFolders({ listings, organizationId });
  const rootName = path.slice(path.lastIndexOf("/") + 1);
  return shownDocuments({
    organizationId,
    userId,
    server,
    texts: planned.files.map((file) => {
      // Which environment's a file is: by its folder, or the root's.
      const placed = [...folders].find(([, listing]) =>
        file.path.startsWith(`${listing.folder}/`),
      );
      const inner = placed
        ? file.path.slice(placed[1].folder.length + 1)
        : file.path;
      return {
        path: repositoryPath(source, file.path),
        before: before.get(file.path) ?? null,
        after: file.content,
        kind:
          inner !== (placed ? ENVIRONMENT_POLICY_FILE : rootName) &&
          isServerRulesFile(folder, inner)
            ? ("server_rules" as const)
            : ("policy" as const),
        environment: placed?.[0] ?? DEFAULT_ENVIRONMENT_KEY,
      };
    }),
  });
}

/**
 * What renaming the server writes in the policy for its Guardrails rules to
 * follow the new name, for the form to show before the rename: none when the
 * tool prefix stays, or it has no rules of its own. A name its rules could
 * not follow, or one taken where it is, is refused as the rename would be.
 */
async function renamedPreview(
  params: Caller & {
    catalog: NonNullable<
      Awaited<ReturnType<typeof InternalMcpCatalogModel.findById>>
    >;
    server: Server & { catalogId: string };
    renamed: Server;
  },
): Promise<{ outcome: "follows"; documents: MovedDocument[] }> {
  const { organizationId, userId, catalog, server, renamed } = params;
  await InternalMcpCatalogModel.assertRootNameAvailable({
    name: renamed.name,
    organizationId,
    environmentId: server.environmentId ?? null,
    audience: await catalogNameAudienceOf(catalog),
    excludeId: catalog.id,
  });
  if (renamed.prefix === server.prefix)
    return { outcome: "follows", documents: [] };
  await assertServerGuardrailsCanFollow({
    organizationId,
    userId,
    kind: "rename",
    from: server,
    to: renamed,
  });
  return {
    outcome: "follows",
    documents: await movedDocuments({
      organizationId,
      userId,
      server,
      environmentId: server.environmentId ?? null,
      followed: { kind: "rename", to: renamed },
    }),
  };
}

/**
 * What cloning the server writes in the policy for its Guardrails rules to
 * be copied to the clone, for the form to show before the clone is made:
 * none when it has no rules of its own. A name its rules could not follow
 * is refused as the clone would be. Whether the name is free where the clone
 * goes is the clone's own check: it depends on who the clone is shared with.
 */
async function clonedPreview(
  params: Caller & {
    server: Server & { catalogId: string };
    clone: Server;
  },
): Promise<MovedDocument[]> {
  const { organizationId, userId, server, clone } = params;
  if (
    server.prefix === clone.prefix &&
    environmentKey(server.environmentId) === environmentKey(clone.environmentId)
  )
    return [];
  await assertServerGuardrailsCanFollow({
    organizationId,
    userId,
    kind: "clone",
    from: server,
    to: clone,
  });
  return movedDocuments({
    organizationId,
    userId,
    server,
    environmentId: clone.environmentId ?? null,
    followed: { kind: "clone", to: clone },
  });
}

/** Where the progress of a moved server's pull request is kept. */
function moveProgressKey(
  organizationId: string,
  catalogId: string,
): AllowedCacheKey {
  return `${CacheKey.OpenAppaPolicyCheck}-server-move-${organizationId}-${catalogId}`;
}

/** How long the progress of a moved server's pull request is kept for its form. */
const MOVE_PROGRESS_TTL = 60 * 60 * 1000;

async function recordMoveProgress(params: {
  organizationId: string;
  catalogId: string;
  progress: ServerRulesMoveProgress;
}) {
  await cacheManager
    .set(
      moveProgressKey(params.organizationId, params.catalogId),
      params.progress,
      MOVE_PROGRESS_TTL,
    )
    .catch((error) =>
      logger.warn(
        { organizationId: params.organizationId, error },
        "OpenAPPA could not record how far a moved server's pull request has come",
      ),
    );
}

/** A server whose rules a pull request carries out of an environment's folder. */
type RulesLeaving = {
  catalogId: string;
  name: string;
  prefix: string;
  /** The pull request that carries them. */
  number: number;
};

/**
 * An environment's list is kept until each pull request on it has landed or
 * its server is back: a pull request can wait longer than any set time.
 */
const RULES_LEAVING_KEPT = 0;

/** How often a note that could not be written is tried again. */
const RULES_LEAVING_TRIES = 3;

/** Where the servers whose rules are leaving an environment's folder are listed. */
function rulesLeavingKey(
  organizationId: string,
  environmentId: string,
): AllowedCacheKey {
  return `${CacheKey.OpenAppaPolicyCheck}-rules-leaving-${organizationId}-${environmentKey(environmentId)}`;
}

/**
 * List a server whose rules a pull request carries out of an environment's
 * folder. Written under the list's lock, so that two moves noted at once
 * both stay listed.
 *
 * @public — exported for testability
 */
export async function noteRulesLeaving(params: {
  organizationId: string;
  environmentId: string;
  leaving: RulesLeaving;
}) {
  const key = rulesLeavingKey(params.organizationId, params.environmentId);
  for (let tried = 1; ; tried++)
    try {
      await cacheManager.withLock(key, async (cache) => {
        const listed = (await cache.get<RulesLeaving[]>(key)) ?? [];
        await cache.set(
          key,
          [
            ...listed.filter(
              (entry) => entry.catalogId !== params.leaving.catalogId,
            ),
            params.leaving,
          ],
          RULES_LEAVING_KEPT,
        );
      });
      return;
    } catch (error) {
      if (tried < RULES_LEAVING_TRIES) continue;
      // The move stands and its pull request is open: nothing here can
      // take either back.
      logger.error(
        {
          organizationId: params.organizationId,
          pullRequest: params.leaving.number,
          error,
        },
        "OpenAPPA could not note a pull request that carries rules out of an environment's folder",
      );
      return;
    }
}

/**
 * Why an environment cannot be deleted yet, under Git sync: a pull request
 * still carries a moved server's Guardrails rules out of its folder, which
 * goes with the environment. Null once each has merged, or its server is
 * back, or the folder holds none of its rules any more. Each pull request is
 * checked, merged and pulled now, as a form that follows it would. A list
 * that cannot be read refuses the delete: it may name one.
 */
export async function environmentRulesLeaving(params: {
  organizationId: string;
  environmentId: string;
}): Promise<string | null> {
  if (!enterpriseTier.isOpenappaActive()) return null;
  const { organizationId, environmentId } = params;
  // Without Git sync no folder goes with the environment.
  const source = await OpenAppaGithubSyncModel.find(organizationId);
  const repo = source?.interval ? source.repo : null;
  if (!source || !repo) return null;
  const key = rulesLeavingKey(organizationId, environmentId);
  let listed: RulesLeaving[];
  try {
    listed =
      (await cacheManager.readMany<RulesLeaving[]>([key])).get(key) ?? [];
  } catch (error) {
    logger.warn(
      { organizationId, error },
      "OpenAPPA could not read the pull requests that carry rules out of an environment's folder",
    );
    throw new ApiError(
      409,
      "Could not check whether a pull request still carries Guardrails rules out of this environment's folder. Try again in a moment.",
    );
  }
  if (listed.length === 0) return null;
  let reason: string | null = null;
  const settled: RulesLeaving[] = [];
  for (const entry of listed) {
    const catalog = await InternalMcpCatalogModel.findById(entry.catalogId, {
      expandSecrets: false,
    });
    // Deleted, or back in this environment, it takes nothing out of it.
    if (
      !catalog ||
      environmentKey(catalog.environmentId) === environmentKey(environmentId)
    ) {
      settled.push(entry);
      continue;
    }
    const landed = await landCarryOver({
      organizationId,
      source: { ...source, repo },
      number: entry.number,
      wait: 0,
    }).catch(() => null);
    if (
      landed?.state === "merged" ||
      landed?.state === "applied" ||
      (landed?.state === "closed" &&
        !(await environmentHolds({
          organizationId,
          source,
          environmentId,
          prefix: entry.prefix,
        }).catch(() => true)))
    ) {
      settled.push(entry);
      continue;
    }
    reason ??=
      landed?.state === "closed"
        ? `Pull request #${entry.number}, which carried ${entry.name}'s Guardrails rules out of this environment's folder, was closed without merging, so they are still there. Move ${entry.name} back to this environment, or move its rules in the policy repository, then delete the environment.`
        : `Pull request #${entry.number} carries ${entry.name}'s Guardrails rules out of this environment's folder, which goes with the environment. Delete the environment once it has merged.`;
  }
  // Only what was looked at leaves the list, under its lock: a move noted
  // meanwhile stays on it.
  if (settled.length > 0)
    await cacheManager
      .withLock(key, async (cache) => {
        const now = (await cache.get<RulesLeaving[]>(key)) ?? [];
        const left = now.filter(
          (entry) =>
            !settled.some(
              (done) =>
                done.catalogId === entry.catalogId &&
                done.number === entry.number,
            ),
        );
        if (left.length > 0) await cache.set(key, left, RULES_LEAVING_KEPT);
        else await cache.delete(key);
      })
      .catch((error: unknown) => {
        logger.warn(
          { organizationId, error },
          "OpenAPPA could not clear the pull requests that carried rules out of an environment's folder",
        );
      });
  return reason;
}

/** Where the servers whose deletion opened a pull request lately are listed. */
function serverDeletionsKey(organizationId: string): AllowedCacheKey {
  return `${CacheKey.OpenAppaPolicyCheck}-server-deletions-${organizationId}`;
}

/** List a deleted server whose pull request the registry shows until it lands. */
async function noteServerDeletion(params: {
  organizationId: string;
  catalogId: string;
}) {
  const key = serverDeletionsKey(params.organizationId);
  try {
    // Appended in one statement, so that two deletions noted at once both
    // stay listed.
    await cacheManager.appendToList({
      key,
      value: params.catalogId,
      ttl: MOVE_PROGRESS_TTL,
    });
  } catch (error) {
    logger.warn(
      { organizationId: params.organizationId, error },
      "OpenAPPA could not list a deleted server's pull request",
    );
  }
}

/**
 * The pull requests that delete deleted servers' Guardrails rules,
 * still on their way, for the registry to show again: each by the deleted
 * server's id, as far as it has come, for the servers the caller could reach.
 */
export async function pendingServerDeletions(
  params: Caller,
): Promise<Array<{ catalogId: string; progress: ServerRulesMoveProgress }>> {
  const { organizationId } = params;
  const key = serverDeletionsKey(organizationId);
  const listed = await cacheManager.get<string[]>(key).catch(() => undefined);
  if (!listed?.length) return [];
  const followed = await Promise.all(
    [...new Set(listed)].map(async (catalogId) => ({
      catalogId,
      progress: await followServerGuardrailsMove({
        ...params,
        catalogId,
      }).catch((error: unknown) => {
        if (error instanceof ApiError) return null;
        throw error;
      }),
    })),
  );
  const pending = followed.flatMap(({ catalogId, progress }) =>
    progress?.change?.kind === "delete" &&
    (progress.state === "opened" || progress.state === "merged")
      ? [{ catalogId, progress }]
      : [],
  );
  return pending;
}

/** What a move says when the policy where the server goes holds rules under its name. */
function heldRules(environment: string, server: string): string {
  return `${environment} environment policy already defines guardrails for ${server}`;
}

/**
 * Take a moved server's guardrails to the level of the environment it is in
 * now, out of the level of the one it left. Null when that level held none.
 * A server that left the built-in environment takes the rules the policy
 * itself holds for it: `plannedRulesOfServerLeavingDefault` says which.
 * Never throws: what could not be moved is a `failed` outcome, and the move
 * stands either way.
 */
export async function moveServerGuardrails(
  params: Caller & {
    /** The server as it was, in the environment it left. */
    server: Server & { catalogId: string };
    /** The environment it is in now; null for the Default one. */
    environmentId: string | null;
    /** Which rules it follows where the policy already held some under its name. */
    held?: HeldRulesChoice;
  },
): Promise<CarriedGuardrails | null> {
  if (!enterpriseTier.isOpenappaActive()) return null;
  const { organizationId, server } = params;
  try {
    const source = await OpenAppaGithubSyncModel.find(organizationId);
    if (source?.interval) {
      // The root's rules reach it by its name where it is now; what the
      // policy of the environment it left holds for it goes along. Out of
      // the built-in environment, that policy is the root itself.
      const to = { ...server, environmentId: params.environmentId };
      if (
        environmentKey(server.environmentId) ===
          environmentKey(params.environmentId) ||
        !(await holdsWhereItLeaves({
          organizationId,
          source,
          server,
          environmentId: params.environmentId,
        }))
      )
        return null;
      const carried = await carryThroughRepository({
        ...params,
        kind: "move",
        mode: "move",
        from: server,
        to,
        source,
        catalogId: server.catalogId,
      });
      // Until its pull request merges, the rules are in the folder of the
      // environment it left: that one is not deleted meanwhile.
      if (carried?.state === "pending" && server.environmentId)
        await noteRulesLeaving({
          organizationId,
          environmentId: server.environmentId,
          leaving: {
            catalogId: server.catalogId,
            name: server.name,
            prefix: server.prefix,
            number: carried.pullRequest.number,
          },
        });
      return carried;
    }
    const here = environmentKey(server.environmentId);
    const there = environmentKey(params.environmentId);
    const stays = `${server.name}'s Guardrails rules stay in the policy of the environment it left`;
    if (here === DEFAULT_ENVIRONMENT_KEY && there !== here) {
      // Its rules are in the policy itself. They are copied into the policy
      // of the environment it is in now, then leave the policy, unless a
      // server of its name elsewhere still follows them there. Where that
      // environment's policy held its own for the same tools, the answer
      // says which stand: replaced, its own give way to the copies.
      const planned = async () => {
        const plan = await plannedRulesOfServerLeavingDefault({
          organizationId,
          environment: there,
          prefix: server.prefix,
          ...(params.held ? { held: params.held } : {}),
        });
        if (plan === null)
          throw new ApiError(
            409,
            `${stays}, which the one it is in now follows: they are written in a way they could not be moved along. Move them in the policy.`,
          );
        return plan;
      };
      return await savedSteps({
        ...params,
        steps: [
          async () => {
            const { level } = await planned();
            return level && { environment: there, ...level };
          },
          // Planned again: the copy the environment holds now lets them go.
          async () => {
            const { root } = await planned();
            return root && { environment: null, ...root };
          },
        ],
        changing: `${server.name}'s Guardrails rules were moved along. Move them in the policy.`,
        copying: true,
      });
    }
    return await savedSteps({
      ...params,
      steps: [
        async () => {
          const plan = await plannedMove(params);
          if (plan.refusal)
            throw new ApiError(
              409,
              `${stays}: ${
                plan.refusal.kind === "held"
                  ? "the policy of the environment it is in now already has rules for its name"
                  : plan.refusal.kind === "followed"
                    ? "every other environment follows the policy of the one it is in now, where another server of its name would follow them too"
                    : plan.refusal.kind === "conflict"
                      ? `both policies have an annotator named ${plan.refusal.annotator}`
                      : "they are written in a way they could not be moved along"
              }. Move them in the policy.`,
            );
          return (
            plan.changes.find((change) => change.environment !== here) ?? null
          );
        },
        // Written where the server is now, they leave where it was.
        async () => {
          const [root, level] = await Promise.all([
            guardrailsPolicyService.get(organizationId),
            guardrailsPolicyService.getLevel({
              organizationId,
              environment: here,
            }),
          ]);
          const without = withoutServerGuardrails({
            root: root.content,
            level: level.content,
            prefix: server.prefix,
          });
          if (without === null)
            throw new ApiError(
              409,
              `${server.name}'s Guardrails rules were copied to the policy of the environment it is in now, and stay in the policy of the one it left as well: they are written in a way they could not be taken out. Remove them there in the policy.`,
            );
          // A battery the environment connects for itself leaves with the
          // last server it was bound to there.
          const { source: content } = await withConnectionsCarried({
            organizationId,
            root: root.content,
            left: level.content,
            prefix: server.prefix,
            named: true,
            leaving: here,
            written: { target: "", source: without },
          });
          return content === level.content
            ? null
            : {
                environment: here,
                content,
                previous: level.content,
                revision: level.revision,
              };
        },
      ],
      changing: `${server.name}'s Guardrails rules were moved along. Move them in the policy.`,
      copying: true,
    });
  } catch (error) {
    if (!(error instanceof ApiError))
      logger.warn(
        { organizationId, error },
        "OpenAPPA could not move an MCP server's Guardrails along",
      );
    return {
      state: "failed",
      reason:
        error instanceof ApiError
          ? error.message
          : `${server.name}'s Guardrails rules stay in the policy of the environment it left: they could not be moved along.`,
    };
  }
}

/**
 * Whether cloning the server carries Guardrails over, and how: for the clone
 * form, which says so before the clone is made.
 */
export async function getServerRulesCarryOver(
  params: Caller & { catalogId: string },
): Promise<{ carried: boolean; delivery: "policy" | "pull_request" }> {
  const source = await OpenAppaGithubSyncModel.find(params.organizationId);
  const delivery = source?.interval ? "pull_request" : "policy";
  if (!enterpriseTier.isOpenappaActive()) return { carried: false, delivery };
  const catalog = await InternalMcpCatalogModel.findById(params.catalogId, {
    organizationId: params.organizationId,
    userId: params.userId,
    expandSecrets: false,
  });
  if (!catalog)
    throw new ApiError(404, "MCP server not found or you don't have access");
  const prefix = catalogToolPrefix(catalog);
  if (!source?.interval) {
    const [root, level] = await Promise.all([
      guardrailsPolicyService.get(params.organizationId),
      guardrailsPolicyService.getLevel({
        organizationId: params.organizationId,
        environment: environmentKey(catalog.environmentId),
      }),
    ]);
    return {
      carried: [root.content, level.content].some((content) =>
        namesServerGuardrails({ content, prefix }),
      ),
      delivery,
    };
  }
  // Only the App opens the pull request that carries them.
  if (!source.githubAppConfigId || !source.repo || !source.path)
    return { carried: false, delivery };
  try {
    const holds = await guardrailsHeld({
      organizationId: params.organizationId,
      path: source.path,
      folder: serverRulesFolderOf(source),
      prefixes: [prefix],
    });
    // What the policy of its environment holds for it goes along too.
    const carried =
      holds(prefix) ||
      (await environmentHolds({
        organizationId: params.organizationId,
        source,
        environmentId: catalog.environmentId,
        prefix,
      }));
    return { carried, delivery };
  } catch (error) {
    // A repository that cannot be read now promises nothing.
    if (error instanceof ApiError) return { carried: false, delivery };
    throw error;
  }
}

/**
 * Refuse deleting an MCP server whose Guardrails could not be deleted,
 * before anything changes, so that they never outlive it in force. Only the
 * last server whose tools carry the prefix takes them along, so one that
 * shares its prefix with another is never refused, nor one with none of its
 * own. With Git sync only the App comments them out, once Git sync has pulled
 * the policy.
 */
export async function assertServerGuardrailsCanBeCommentedOut(
  params: Caller & {
    server: Server & { catalogId: string };
    deletion: Deletion;
  },
): Promise<void> {
  await assertDeletionChange({ ...params, kind: "delete" });
}

/**
 * Refuse restoring a deleted MCP server whose Guardrails, commented out when
 * it was deleted, could not come back, before anything changes, so that it
 * never runs without them. One with none commented out is never refused, nor
 * one whose tool prefix has rules in force already, which it shares.
 */
export async function assertServerGuardrailsCanBeRestored(
  params: Caller & { server: Server & { catalogId: string } },
): Promise<void> {
  await assertDeletionChange({ ...params, kind: "restore", deletion: null });
}

/**
 * Delete a deleted MCP server's Guardrails, unless another server's tools
 * still carry its prefix. Null when nothing in the policy is its own. Never
 * throws: what could not be deleted is a `failed` outcome, and the deletion
 * stands either way.
 */
export async function deleteServerGuardrails(
  params: Caller & {
    server: Server & { catalogId: string };
    deletion: Deletion;
  },
): Promise<CarriedGuardrails | null> {
  return changeServerGuardrails({ ...params, kind: "delete" });
}

/**
 * Uncomment the Guardrails a restored MCP server's deletion commented out.
 * Null when there are none, or its tool prefix has rules in force already.
 * Never throws: what could not come back is a `failed` outcome, and the
 * restore stands either way.
 */
export async function restoreServerGuardrails(
  params: Caller & { server: Server & { catalogId: string } },
): Promise<CarriedGuardrails | null> {
  return changeServerGuardrails({ ...params, kind: "restore", deletion: null });
}

/**
 * The server a deletion or a restore takes away or brings back, for its
 * Guardrails, and who deletes it and when, as the audit log records the
 * deletion: the note its rules are commented out under says so.
 */
export async function serverRemovalBy(params: {
  organizationId: string;
  userId: string;
  catalogItem: {
    id: string;
    name: string;
    toolPrefix?: string | null;
    environmentId?: string | null;
  };
  /** When the request began, as its audit record says; now when absent. */
  at?: Date;
}) {
  const { catalogItem } = params;
  const actor = await UserModel.getById(params.userId);
  return {
    organizationId: params.organizationId,
    userId: params.userId,
    server: {
      prefix: catalogToolPrefix(catalogItem),
      name: catalogItem.name,
      catalogId: catalogItem.id,
      environmentId: catalogItem.environmentId ?? null,
    },
    deletion: {
      actor: { name: actor?.name ?? null, email: actor?.email ?? "" },
      at: params.at ?? new Date(),
    },
  };
}

// ===

/** How many times a write that lost the race for the policy is redone. */
const SAVE_ATTEMPTS = 3;

/**
 * How long a clone or a rename waits for its pull request to merge and the
 * policy to be pulled. Past it, the minute's round of checks merges it and
 * Git sync applies it within seconds.
 */
const LAND_WAIT = 12 * 1000;
const LAND_POLL = 2 * 1000;

/**
 * A clone copies. A rename moves, unless another server still carries the
 * old prefix (a server of the same name in another environment): that one
 * keeps the rules it shares, and the new name gets the same. Nothing is
 * carried to a prefix another server's tools carry too: rules for it govern
 * that server as well, which neither a clone nor a rename may change.
 */
async function carryOverMode(params: {
  organizationId: string;
  kind: "clone" | "rename";
  from: Server;
  to: Server & { catalogId: string };
}): Promise<CarryOverMode> {
  const { organizationId, from, to } = params;
  // Refused beforehand; another server could have taken the prefix since.
  if (
    await anotherServerCarries({
      organizationId,
      prefix: to.prefix,
      except: to.catalogId,
    })
  )
    throw new ApiError(
      409,
      params.kind === "clone"
        ? `Another MCP server's tools carry the prefix ${to.prefix}__ too, so ${from.name}'s Guardrails rules were not copied to ${to.name}: they would govern that server as well.`
        : `Another MCP server's tools carry the prefix ${to.prefix}__ too, so the Guardrails rules stay under ${from.prefix}__: under the new name they would govern that server as well.`,
    );
  if (params.kind === "clone") return "copy";
  return (await anotherServerCarries({
    organizationId,
    prefix: from.prefix,
    except: to.catalogId,
  }))
    ? "copy"
    : "move";
}

// --- Without Git sync: the policy's own levels, rewritten at once ---

/** One text of the policy as a carry-over leaves it. */
type PolicyChange = {
  /** The environment whose level it is; null for the root. */
  environment: string | null;
  content: string;
  /** The text it replaces, and the revision that was read at. */
  previous: string;
  revision: number;
};

/**
 * What a clone or a rename changes in the level of the environment the
 * server will be in, or why its guardrails could not follow there.
 */
async function plannedFollow(params: {
  organizationId: string;
  kind: "clone" | "rename";
  from: Server;
  to: Server;
  /** The server itself, which carries the name already once it is made. */
  except: string | null;
  /** Whether the name is asked for still: a made server holds it itself. */
  asking: boolean;
}): Promise<
  | { refusal: "held" | "shared" }
  | { refusal: "conflict"; annotator: string }
  | { refusal: null; change: PolicyChange | null }
> {
  const { organizationId, kind, from, to } = params;
  const here = environmentKey(from.environmentId);
  const there = environmentKey(to.environmentId);
  // The same tools in the same environment share every rule already.
  if (here === there && from.prefix === to.prefix)
    return { refusal: null, change: null };
  // The built-in environment's own text is the policy itself, which every
  // other environment follows: what a server there gets is written in it.
  const inRoot = there === DEFAULT_ENVIRONMENT_KEY;
  const [root, source, other] = await Promise.all([
    guardrailsPolicyService.get(organizationId),
    guardrailsPolicyService.getLevel({ organizationId, environment: here }),
    here === there || inRoot
      ? null
      : guardrailsPolicyService.getLevel({
          organizationId,
          environment: there,
        }),
  ]);
  const target = inRoot ? root : (other ?? source);
  // A name rules are written under, bound to another server there, is that
  // server's: rules written for this one would reach the other.
  if (
    params.asking &&
    nameBoundElsewhere({
      root: root.content,
      level: inRoot ? "" : target.content,
      name: to.prefix,
    })
  )
    return { refusal: "held" };
  let content: string;
  if (kind === "rename")
    content = inRoot
      ? // An `[aliases.mcp]` line there would rename the server in every
        // environment, so its rules are written under the new name instead,
        // and stay under the old one for a server elsewhere that carries it.
        carriedPolicyText({
          content: root.content,
          mode: (await anotherServerCarries({
            organizationId,
            prefix: from.prefix,
            except: params.except,
          }))
            ? "copy"
            : "move",
          from: from.prefix,
          to: to.prefix,
          folder: serverRulesFolderOf(null),
          serverFile: false,
        })
      : await withBoundServers(
          source.content,
          renamedServerBindings({
            root: root.content,
            level: source.content,
            from: from.prefix,
            to: to.prefix,
          }),
        );
  else {
    const cloned = clonedServerLevel({
      root: root.content,
      source: source.content,
      target: target.content,
      from: from.prefix,
      to: to.prefix,
      rootRules: "copy",
    });
    if ("conflict" in cloned)
      return { refusal: "conflict", annotator: cloned.conflict };
    content = await withBoundServers(cloned.content, cloned.bindings);
  }
  if (content === target.content) return { refusal: null, change: null };
  if (
    await anotherServerThere({
      organizationId,
      environment: inRoot ? null : there,
      prefix: to.prefix,
      except: params.except,
    })
  )
    return { refusal: "shared" };
  // Rules the root holds for the same name are every environment's, the
  // clone's too; any other rules for the name would mix with the server's.
  if (
    params.asking &&
    nameHeld({
      root: inRoot || from.prefix === to.prefix ? null : root.content,
      level: target.content,
      name: to.prefix,
    })
  )
    return { refusal: "held" };
  return {
    refusal: null,
    change: {
      environment: inRoot ? null : there,
      content,
      previous: target.content,
      revision: target.revision,
    },
  };
}

async function assertLevelsCanFollow(
  params: Caller & {
    kind: "clone" | "rename";
    from: Server & { catalogId: string };
    to: Server;
  },
): Promise<void> {
  const { organizationId, kind, from } = params;
  const refuse = refusals(params);
  const plan = await plannedFollow({
    ...params,
    except: kind === "rename" ? from.catalogId : null,
    asking: true,
  });
  if (plan.refusal === "conflict")
    throw new ApiError(409, refuse.annotator(plan.annotator));
  if (plan.refusal !== null)
    throw new ApiError(
      409,
      plan.refusal === "held" ? refuse.held : refuse.shared,
      NAME_CONFLICT,
    );
  if (!plan.change) return;
  const errors = await levelErrors({ organizationId, changes: [plan.change] });
  if (errors.length > 0)
    throw new ApiError(409, refuse.invalid(errors), NAME_CONFLICT);
}

/** The level of the server's environment, changed for the clone or the new name now. */
async function carryInLevels(
  params: Caller & {
    kind: "clone" | "rename";
    from: Server;
    to: Server & { catalogId: string };
  },
): Promise<CarriedGuardrails | null> {
  const { kind, from, to } = params;
  return savedSteps({
    ...params,
    steps: [
      async () => {
        const plan = await plannedFollow({
          ...params,
          except: to.catalogId,
          asking: false,
        });
        // Refused beforehand; the policy or the registry changed since.
        if (plan.refusal === "shared")
          throw new ApiError(
            409,
            kind === "clone"
              ? `Another MCP server's tools carry the prefix ${to.prefix}__ too, so ${from.name}'s Guardrails rules were not copied to ${to.name}: they would govern that server as well.`
              : `Another MCP server's tools carry the prefix ${to.prefix}__ too, so the Guardrails rules stay under ${from.prefix}__: under the new name they would govern that server as well.`,
          );
        if (plan.refusal === "conflict")
          throw new ApiError(
            409,
            `${from.name}'s Guardrails rules use the annotator ${plan.annotator}, and the policy ${to.name} is under has another one of that name, so they were not copied. Copy them in the policy.`,
          );
        return plan.refusal === null ? plan.change : null;
      },
    ],
    changing: `${to.name}'s were carried over. Rename or clone the server again.`,
  });
}

/**
 * What moving a server changes in the level of the environment it goes to
 * and in the level of the one it leaves, or why its guardrails could not go
 * along.
 */
async function plannedMove(params: {
  organizationId: string;
  server: Server & { catalogId: string };
  environmentId: string | null;
  held?: HeldRulesChoice;
}): Promise<{
  refusal?:
    | { kind: "unfollowable" | "followed" }
    /** With `choice`, the move goes ahead once `held` says which rules stand. */
    | { kind: "held"; choice: boolean }
    | { kind: "conflict"; annotator: string };
  changes: PolicyChange[];
}> {
  const { organizationId, server } = params;
  const here = environmentKey(server.environmentId);
  const there = environmentKey(params.environmentId);
  if (here === there) return { changes: [] };
  // One that leaves the built-in environment has its rules in the policy
  // itself, which `moveServerGuardrails` moves once it has left. Where the
  // policy it goes to holds its own rules for one of its tools that the
  // policy rules another way, the move waits for which ones stand there.
  if (here === DEFAULT_ENVIRONMENT_KEY) {
    const leaving = await plannedRulesOfServerLeavingDefault({
      organizationId,
      environment: there,
      prefix: server.prefix,
      before: server.catalogId,
      ...(params.held ? { held: params.held } : {}),
    });
    // Rules it could not take out stay in the policy: the move says so.
    if (leaving === null) return { changes: [] };
    if (leaving.choice && !params.held)
      return { refusal: { kind: "held", choice: true }, changes: [] };
    return {
      changes: [
        ...(leaving.level ? [{ environment: there, ...leaving.level }] : []),
        ...(leaving.root ? [{ environment: null, ...leaving.root }] : []),
      ],
    };
  }
  // The built-in environment's own text is the policy itself: a server that
  // goes to it takes its rules into the policy.
  const inRoot = there === DEFAULT_ENVIRONMENT_KEY;
  const [root, source, named] = await Promise.all([
    guardrailsPolicyService.get(organizationId),
    guardrailsPolicyService.getLevel({ organizationId, environment: here }),
    inRoot
      ? null
      : guardrailsPolicyService.getLevel({
          organizationId,
          environment: there,
        }),
  ]);
  const target = named ?? root;
  const moved = movedServerLevels({
    root: root.content,
    source: source.content,
    target: target.content,
    prefix: server.prefix,
  });
  if ("conflict" in moved)
    return {
      refusal: { kind: "conflict", annotator: moved.conflict },
      changes: [],
    };
  if ("unfollowable" in moved)
    return { refusal: { kind: "unfollowable" }, changes: [] };
  const content = await withBoundServers(moved.target, moved.bindings);
  // The batteries the environment it leaves connects for itself, and binds
  // to it, go where it goes: see `withConnectionsCarried`.
  const carried = (written: { target: string; source: string }) =>
    withConnectionsCarried({
      organizationId,
      root: root.content,
      left: source.content,
      prefix: server.prefix,
      named: !inRoot,
      leaving: here,
      written,
    });
  const plain = await carried({ target: content, source: moved.source });
  if (plain.target === target.content && plain.source === source.content)
    return { changes: [] };
  const changes = async (unwritten: { target: string; source: string }) => {
    const written = await carried(unwritten);
    return changesOf(written);
  };
  const changesOf = (written: { target: string; source: string }) => ({
    changes: [
      ...(written.target === target.content
        ? []
        : [
            {
              environment: inRoot ? null : there,
              content: written.target,
              previous: target.content,
              revision: target.revision,
            },
          ]),
      ...(written.source === source.content
        ? []
        : [
            {
              environment: here,
              content: written.source,
              previous: source.content,
              revision: source.revision,
            },
          ]),
    ],
  });
  const bound = nameBoundElsewhere({
    root: root.content,
    level: inRoot ? "" : target.content,
    name: server.prefix,
  });
  if (
    bound ||
    nameHeld({ root: null, level: target.content, name: server.prefix })
  ) {
    // A name a line binds stands for another server there, which no choice
    // between the two sets of rules settles.
    const choice = !bound && !serverAliases(target.content).has(server.prefix);
    if (!choice) return { refusal: { kind: "held", choice }, changes: [] };
    const replacing = movedServerLevelsReplacing({
      root: root.content,
      source: source.content,
      target: target.content,
      prefix: server.prefix,
    });
    // Its own rules would leave the policy it goes to as it is: either
    // answer writes the same, so there is nothing to ask.
    if (
      "target" in replacing &&
      (await withBoundServers(replacing.target, replacing.bindings)) ===
        target.content
    )
      return changes({ target: target.content, source: moved.source });
    if (!params.held) return { refusal: { kind: "held", choice }, changes: [] };
    // The policy it goes to stays as it is; its own rules leave the one it left.
    if (params.held === "keep")
      return changes({ target: target.content, source: moved.source });
    if ("conflict" in replacing)
      return {
        refusal: { kind: "conflict", annotator: replacing.conflict },
        changes: [],
      };
    if ("unfollowable" in replacing)
      return { refusal: { kind: "unfollowable" }, changes: [] };
    return changes({
      target: await withBoundServers(replacing.target, replacing.bindings),
      source: replacing.source,
    });
  }
  // Written in the policy every environment follows, its rules would rule
  // a server of its name in another environment too.
  if (
    inRoot &&
    (await anotherServerThere({
      organizationId,
      environment: null,
      prefix: server.prefix,
      except: server.catalogId,
    }))
  )
    return { refusal: { kind: "followed" }, changes: [] };
  return changes({ target: content, source: moved.source });
}

/**
 * Both policy texts of a move with the batteries the environment the server
 * leaves connects for itself, and binds to it, following the server.
 *
 * The environment it goes to gets the battery's `include` entry in its own
 * policy when neither it nor the organization's policy has it: the server
 * keeps the battery's rules there, without a credential until someone binds
 * one for that environment. Where the environment it goes to already
 * connects the battery, or follows the organization's connection, nothing is
 * written: that connection is the one the server reads from then on, and no
 * credential moves or is replaced. The built-in environment's connections
 * are the organization's policy's own, which a move does not write.
 *
 * The entry leaves the environment the server left with the last server the
 * battery was bound to there. The credential bound for that environment
 * stays saved.
 */
async function withConnectionsCarried(params: {
  organizationId: string;
  root: string;
  /** The level of the environment it leaves, before the move. */
  left: string;
  prefix: string;
  /** False when it goes to the built-in environment. */
  named: boolean;
  /** The key of the environment it leaves. */
  leaving: string;
  written: { target: string; source: string };
}): Promise<{ target: string; source: string }> {
  const { organizationId, root, left, prefix, named } = params;
  const connected = levelBatteries(left);
  if (connected.length === 0) return params.written;
  // A line may name a server the environment does not hold: only one it
  // holds keeps the battery there.
  const servers =
    (await guardrailsPolicyService.environmentServers(organizationId)).get(
      params.leaving,
    ) ?? new Set<string>();
  const rootAliases = serverAliases(root);
  const leftAliases = serverAliases(left);
  const inPolicy = new Set(levelBatteries(root));
  let { target, source } = params.written;
  for (const name of connected) {
    const battery = await openappaDeclarations.resolveInstalled({
      organizationId,
      name,
      packageHash: null,
    });
    const namespaces = battery?.namespaces ?? [name];
    const reached = namespaces.some((namespace) =>
      levelTargets({
        namespace,
        level: leftAliases,
        root: rootAliases,
      }).includes(prefix),
    );
    if (!reached) continue;
    const entry = bundledEntry(name);
    if (named && !inPolicy.has(name) && !levelBatteries(target).includes(name))
      target = await withIncludeEntry(target, entry);
    // Bound to another server there before the move, it stays for that one.
    const bound = namespaces.some((namespace) =>
      levelTargets({
        namespace,
        level: leftAliases,
        root: rootAliases,
      }).some((other) => other !== prefix && servers.has(other)),
    );
    if (!bound) source = await withoutIncludeEntry(source, entry);
  }
  return { target, source };
}

/**
 * What a deletion or a restore changes in the level of the server's
 * environment and in the root, or `unfollowable` when its guardrails are
 * written in a way the change cannot follow.
 */
async function plannedDeletionChange(
  params: DeletionChange,
): Promise<{ unfollowable: true } | { changes: PolicyChange[] }> {
  const { organizationId, kind, server } = params;
  const here = environmentKey(server.environmentId);
  const [root, level, environment] = await Promise.all([
    guardrailsPolicyService.get(organizationId),
    guardrailsPolicyService.getLevel({ organizationId, environment: here }),
    namedEnvironment(organizationId, server.environmentId ?? null),
  ]);
  const named = { name: server.name, environment };
  let rootAfter: string | null;
  let levelAfter: string | null;
  if (kind === "restore" || !params.deletion)
    ({ root: rootAfter, level: levelAfter } = restoredServerGuardrails({
      root: root.content,
      level: level.content,
      prefix: server.prefix,
      label: deletedServerLabel(named),
    }));
  else {
    const [{ levels }, catalog] = await Promise.all([
      guardrailsPolicyService.levels({
        organizationId,
        except: server.catalogId,
      }),
      InternalMcpCatalogModel.findWithEnvironment(organizationId),
    ]);
    // The built-in environment has no text of its own, and its servers are
    // ruled by the names the policy itself writes.
    const environments = [
      ...levels.map((entry) => ({
        key: entry.key,
        level: entry.content,
        servers: entry.servers,
      })),
      {
        key: DEFAULT_ENVIRONMENT_KEY,
        level: "",
        servers: catalog
          .filter(
            (entry) =>
              entry.id !== server.catalogId &&
              environmentKey(entry.environmentId) === DEFAULT_ENVIRONMENT_KEY,
          )
          .map((entry) => catalogToolPrefix(entry)),
      },
    ];
    const left =
      environments.find((entry) => entry.key === here)?.servers ?? [];
    // Another server there whose tools carry the prefix keeps its rules.
    levelAfter = left.includes(server.prefix)
      ? level.content
      : withNamesRemoved({
          content: level.content,
          names: ownNames({
            root: root.content,
            level: level.content,
            prefix: server.prefix,
          }),
          level: true,
        });
    rootAfter =
      levelAfter === null
        ? null
        : withNamesRemoved({
            content: root.content,
            names: unreachedRootNames({
              root: root.content,
              level: level.content,
              prefix: server.prefix,
              environments: [
                ...environments.filter((entry) => entry.key !== here),
                { level: levelAfter, servers: left },
              ],
            }),
            level: false,
          });
  }
  if (rootAfter === null || levelAfter === null) return { unfollowable: true };
  return {
    changes: [
      ...(levelAfter === level.content
        ? []
        : [
            {
              environment: here,
              content: levelAfter,
              previous: level.content,
              revision: level.revision,
            },
          ]),
      ...(rootAfter === root.content
        ? []
        : [
            {
              environment: null,
              content: rootAfter,
              previous: root.content,
              revision: root.revision,
            },
          ]),
    ],
  };
}

/** What is wrong with the policy as these changes leave it, each text checked as a save checks it. */
async function levelErrors(params: {
  organizationId: string;
  changes: readonly PolicyChange[];
}): Promise<string[]> {
  const { organizationId } = params;
  const checked = await Promise.all(
    params.changes.map((change) =>
      change.environment === null
        ? guardrailsPolicyService.validate(change.content, {
            organizationId,
            previous: change.previous,
          })
        : guardrailsPolicyService.validateLevel(change.content, {
            organizationId,
            environment: change.environment,
            previous: change.previous,
          }),
    ),
  );
  return checked.flatMap((validation) => validation.errors);
}

/**
 * Save what each step plans, one text at a time and in order, and compose
 * the policy again. A step plans from the policy as it stands, so the first
 * one to save plans again on the revision that won when it lost the race for
 * its text. Null when no step changed anything.
 */
async function savedSteps(
  params: Caller & {
    steps: ReadonlyArray<() => Promise<PolicyChange | null>>;
    /** What was being done, for when the policy kept changing under it. */
    changing: string;
    /**
     * A later step takes out what an earlier one copied elsewhere. Once one
     * has saved, a document anyone else writes stops the rest: the rules
     * never leave one text when the copy of them may be gone from the other.
     */
    copying?: boolean;
  },
): Promise<CarriedGuardrails | null> {
  const { organizationId, userId } = params;
  /** The policy's revisions as these steps left them, once one has saved. */
  let own: string | null = null;
  try {
    for (const step of params.steps) {
      let settled = false;
      for (let attempt = 0; attempt < SAVE_ATTEMPTS && !settled; attempt++) {
        // Taken before the step plans: a document anyone writes between the
        // plan and its save refuses the save.
        const stamp: string =
          (params.copying ? own : null) ??
          (await GuardrailsPolicyModel.revisionsStamp(organizationId));
        const change = await step();
        if (change === null) {
          settled = true;
          break;
        }
        try {
          const written =
            change.environment === null
              ? await guardrailsPolicyService.update({
                  organizationId,
                  userId,
                  content: change.content,
                  expectedRevision: change.revision,
                  revisionsStamp: stamp,
                })
              : await guardrailsPolicyService.saveLevel({
                  organizationId,
                  userId,
                  environment: change.environment,
                  content: change.content,
                  expectedRevision: change.revision,
                  revisionsStamp: stamp,
                });
          own = revisionsStampAfter(stamp, {
            environmentRef:
              "environmentRef" in written ? written.environmentRef : null,
            revision: written.revision,
          });
          settled = true;
        } catch (error) {
          if (
            !(error instanceof ApiError) ||
            error.internalCode !== GUARDRAILS_REVISION_CONFLICT
          )
            throw error;
          if (params.copying && own !== null)
            throw new ApiError(
              409,
              `The Guardrails policy changed while ${params.changing}`,
            );
        }
      }
      if (!settled)
        throw new ApiError(
          409,
          `The Guardrails policy kept changing while ${params.changing}`,
        );
    }
  } finally {
    if (own !== null)
      await openappaBatteriesService.recompileOrganizations([organizationId]);
  }
  return own !== null ? { state: "applied" } : null;
}

/**
 * The text with these `[aliases.mcp]` lines set, the rest as written. A line
 * that would stand for no server is taken out.
 */
async function withBoundServers(
  content: string,
  bindings: readonly ServerBinding[],
): Promise<string> {
  if (bindings.length === 0) return content;
  const native = await import("@archestra/openappa-rs");
  const unbound = bindings
    .filter((binding) => binding.servers.length === 0)
    .map((binding) => binding.namespace);
  const edited = await native.editOpenappaPolicy(content, [
    ...bindings
      .filter((binding) => binding.servers.length > 0)
      .map((binding) => ({ kind: "bindServers", ...binding })),
    ...(unbound.length > 0
      ? [{ kind: "unbindServers", namespaces: unbound }]
      : []),
  ]);
  if (edited.content === undefined || edited.content === null)
    throw new ApiError(400, edited.errors.join("; "));
  return edited.content;
}

/**
 * Whether another live MCP server in one environment carries this tool
 * prefix: rules written for it there govern each of them. Rules written in
 * the policy itself govern one in any environment.
 */
async function anotherServerThere(params: {
  organizationId: string;
  /** The environment's key; null for any environment. */
  environment: string | null;
  prefix: string;
  except: string | null;
}): Promise<boolean> {
  const servers = await InternalMcpCatalogModel.findWithEnvironment(
    params.organizationId,
  );
  return servers.some(
    (server) =>
      server.id !== params.except &&
      (params.environment === null ||
        environmentKey(server.environmentId) === params.environment) &&
      catalogToolPrefix(server) === params.prefix,
  );
}

/** An environment's name as the organization calls it. */
async function environmentName(
  organizationId: string,
  environmentId: string | null,
): Promise<string> {
  const id = environmentIdOf(environmentKey(environmentId));
  if (id === null)
    return (
      (await OrganizationModel.getById(organizationId))
        ?.defaultEnvironmentName ?? "Default"
    );
  return (
    (await namedEnvironment(organizationId, id)) ?? "the other environment"
  );
}

/** A named environment's name; null for the Default one, or one that is gone. */
async function namedEnvironment(
  organizationId: string,
  environmentId: string | null,
): Promise<string | null> {
  if (environmentKey(environmentId) === DEFAULT_ENVIRONMENT_KEY) return null;
  const names = await EnvironmentModel.findNamesForOrganization(
    organizationId,
    environmentId ? [environmentId] : [],
  );
  return (environmentId && names.get(environmentId)) || null;
}

// --- With Git sync: the repository's policy, through a pull request ---

type SyncRow = NonNullable<
  Awaited<ReturnType<typeof OpenAppaGithubSyncModel.find>>
>;

/** A change of one server whose Guardrails the repository carries along. */
type RepositoryChange = {
  kind: "clone" | "rename" | "move";
  /**
   * What becomes of the root's rules for the old tool prefix when the
   * prefix changes: `copy` keeps them for a server that still carries it.
   */
  mode: CarryOverMode;
  /** The server as it was, and as it is after the change. */
  from: Server;
  to: Server;
};

/**
 * The repository's policy, rewritten for the clone, the new name or the
 * environment the server moved to, through a pull request the App opens,
 * merges, and Git sync pulls, all at once: the root's files when the tool
 * prefix changes, and the folders of the environments it was and is in.
 */
async function carryThroughRepository(
  params: Caller &
    RepositoryChange & {
      source: SyncRow;
      /** A move's answer where the environment it goes to held rules under its name. */
      held?: HeldRulesChoice;
      /** The moved or renamed server, or the clone, by its id. */
      catalogId?: string;
    },
): Promise<CarriedGuardrails | null> {
  const { organizationId, source, kind, from, to } = params;
  const appName = archestraMcpBranding.appName;
  const { interval, repo, path, sourceCommit, githubAppConfigId } = source;
  const samePrefix = from.prefix === to.prefix;
  if (!interval || !repo || !path || !sourceCommit)
    throw new ApiError(
      409,
      kind === "move"
        ? `Git sync has not pulled the policy yet, so ${from.name}'s Guardrails rules stay in the policy of the environment it left: move them in the policy repository once it has.`
        : `Git sync has not pulled the policy yet, so ${to.name} has no Guardrails of its own: carry ${from.name}'s over in the policy repository once it has.`,
    );
  if (!githubAppConfigId || source.gitlabTokenId)
    throw new ApiError(
      409,
      `Git sync reads the policy repository without the ${appName} GitHub App, which opens the pull request that carries Guardrails over: ${
        samePrefix
          ? `${kind === "move" ? "move" : "copy"} the rules for ${from.prefix}__* to the folder of the environment it is in now in the policy repository by hand.`
          : `change the rules for ${from.prefix}__* in the policy repository to ${to.prefix}__* by hand.`
      }`,
    );
  const repoSource = {
    ...source,
    interval,
    repo,
    path,
    sourceCommit,
    githubAppConfigId,
  };
  const planned = await plannedCarryOver({
    ...params,
    source: repoSource,
    ...(params.catalogId ? { except: params.catalogId } : {}),
  });
  if (planned.refusal)
    throw new ApiError(
      409,
      planned.refusal.kind === "conflict"
        ? `${from.name}'s Guardrails rules use the annotator ${planned.refusal.annotator}, and the policy of the environment ${to.name} is in has another one of that name, so they were not carried over. Carry them over in the policy repository.`
        : planned.refusal.kind === "held"
          ? `${from.name}'s Guardrails rules stay in the policy of ${planned.here}: the policy of ${planned.there} already has rules for its name. Move them in the policy repository.`
          : planned.refusal.kind === "followed"
            ? kind === "move"
              ? `${from.name}'s Guardrails rules stay in the policy of ${planned.here}: every other environment follows the policy of ${planned.there}, where another server of its name would follow them too. Move them in the policy repository.`
              : `${from.name}'s Guardrails rules in the policy of ${planned.here} were not carried over: every other environment follows the policy of ${planned.there}. Carry them over in the policy repository.`
            : `${from.name}'s Guardrails rules are written in a way they could not be carried over. Carry them over in the policy repository.`,
    );
  if (planned.files.length === 0) return null;
  if (planned.errors.length > 0)
    throw new ApiError(
      400,
      `${from.name}'s Guardrails would not be valid for ${to.name}: ${planned.errors.join("; ")}`,
    );
  const requester = await UserModel.getById(params.userId);
  const folderFiles = planned.folders !== null;
  const { here, there } = planned;
  const done = {
    clone: "cloned from",
    rename: "renamed from",
    move: "moved from",
  }[kind];
  const title =
    kind === "move"
      ? `Guardrails for ${oneLine(from.name)}, moved from ${oneLine(here)} to ${oneLine(there)}`
      : folderFiles && here !== there
        ? `Guardrails for ${oneLine(to.name)} in ${oneLine(there)}, ${done} ${oneLine(from.name)} in ${oneLine(here)}`
        : `Guardrails for ${oneLine(to.name)}, ${done} ${oneLine(from.name)}`;
  const body = [
    carriedBody({ ...params, planned }),
    "",
    `Requested in ${appName} by ${requester?.name || "a user"}${requester?.email ? ` (${requester.email})` : ""}, who ${{ clone: "cloned", rename: "renamed", move: "moved" }[kind]} the server. The ${POLICY_CHECK_NAME} check confirms this pull request changes nothing else; ${appName} merges it once its checks pass, and Git sync applies it right after.`,
  ].join("\n");
  let message = requester ? withRequester(title, requester.email) : title;
  if (planned.root) message = withCarryOver(message, planned.root);
  if (folderFiles) message = withFolderCarryOver(message, planned.folder);
  const opened = await openGithubPull({
    source: repoSource,
    title,
    message,
    body,
    files: planned.files.map((file) => ({
      path: repositoryPath(repoSource, file.path),
      content: file.content,
    })),
    head: carryOverBranch(to.prefix, randomUUID().slice(0, 8)),
  });
  const pullRequest = { number: opened.number, url: opened.url };
  const note = planned.note ? { note: planned.note } : {};
  // The form that moved or renamed the server follows its pull request
  // from here.
  const progressed = async (
    state: ServerRulesMoveProgress["state"],
    syncError?: string | null,
  ) => {
    if (!params.catalogId) return;
    await recordMoveProgress({
      organizationId,
      catalogId: params.catalogId,
      progress: {
        state,
        pullRequest,
        ...(syncError ? { syncError } : {}),
        change:
          kind === "move"
            ? { kind, from: here, to: there }
            : { kind, from: from.name, to: to.name },
      },
    });
  };
  await progressed("opened");
  const landed = await landCarryOver({
    organizationId,
    source: repoSource,
    number: opened.number,
  });
  await progressed(
    landed.state === "open" ? "opened" : landed.state,
    landed.state === "merged" ? landed.syncError : null,
  );
  if (landed.state === "applied")
    return { state: "applied", pullRequest, ...note };
  if (landed.state === "closed")
    return {
      state: "failed",
      reason:
        kind === "move"
          ? `Pull request #${opened.number} was closed without merging, so ${from.name}'s Guardrails rules stay in the policy of the environment it left.`
          : `Pull request #${opened.number} was closed without merging, so ${to.name} has no Guardrails of its own.`,
    };
  return {
    state: "pending",
    pullRequest,
    reason:
      landed.state === "merged"
        ? `Merged; Git sync applies it at its next pull${landed.syncError ? ` once this is put right: ${landed.syncError}` : ""}.`
        : `It merges by itself once its checks pass, and Git sync applies it right after.`,
    ...note,
  };
}

/** What a carry-over's pull request says it changes, for its description. */
function carriedBody(
  params: RepositoryChange & { planned: PlannedCarryOver; source: SyncRow },
): string {
  const { kind, mode, from, to, planned } = params;
  const { here, there } = planned;
  const appName = archestraMcpBranding.appName;
  const done = {
    clone: "cloned from",
    rename: "renamed from",
    move: "moved from",
  }[kind];
  const parts = [
    kind === "move"
      ? `${from.name} was moved from ${here} to ${there} in ${appName}.`
      : `${to.name} was ${done} ${from.name}${here !== there ? ` in ${here}, into ${there},` : ""} in ${appName}.`,
  ];
  const folder = serverRulesFolderOf(params.source);
  const toFile = serverRulesPath(folder, to.prefix);
  const fromFile = serverRulesPath(folder, from.prefix);
  const verb = mode === "copy" ? "copies" : "moves";
  if (planned.root && planned.files.some((file) => !isFolderFile(file.path)))
    parts.push(
      `This ${verb} the Guardrails of the tools \`${from.prefix}__*\` to \`${to.prefix}__*\` in every policy file that names them${planned.files.some((file) => file.path === toFile) ? `, and ${verb} \`${fromFile}\` to \`${toFile}\`` : ""}.`,
    );
  const folders = planned.folders;
  if (folders && planned.leavesDefault) {
    parts.push(
      `It moves the Guardrails the policy of ${here} holds for its tools into the policy of ${there}, in \`${folders.target}/\`. A rule another MCP server still follows stays in the policy of ${here} as well.`,
      planned.held === "replace"
        ? `The policy of ${there} already held rules for some of its tools, and whoever moved it chose the rules of ${here} over those: each of those gives way to the rule of ${here}, and the rules for its other tools stay.`
        : planned.held === "keep"
          ? `The policy of ${there} already held rules for some of its tools, and whoever moved it chose to keep those: they stay, and are read first there.`
          : "Nothing a call is ruled by changes.",
    );
    if (folders.created.length > 0)
      parts.push(
        `\`${folders.target}/\` is new, with the manifest that names its environment.`,
      );
    return parts.join(" ");
  }
  if (folders) {
    const target = `\`${folders.target}/\``;
    const source = `\`${folders.source}/\``;
    // The built-in environment's policy is the root, which has no folder.
    const where = folders.target
      ? `the policy of ${there}, in ${target}`
      : `the policy of ${there}, which every other environment follows`;
    parts.push(
      kind === "move"
        ? planned.held === "same"
          ? `The policy of ${there} already holds the same rules for its tools. So this takes the Guardrails the policy of ${here} holds for its tools out of ${source}, and leaves the policy of ${there} as it is.`
          : planned.held === "keep"
            ? `The policy of ${there} already held rules for its tools, and whoever moved it chose to keep those. So this takes the Guardrails the policy of ${here} holds for its tools out of ${source}, and leaves the policy of ${there} as it is.`
            : planned.held === "replace"
              ? `The policy of ${there} already held rules for its tools, and whoever moved it chose the server's own over those. So this moves the Guardrails the policy of ${here} holds for its tools, in ${source}, to ${where}: each rule held there for a tool the server brings a rule for gives way to it, and the rules for its other tools stay.`
              : `It moves the Guardrails the policy of ${here} holds for its tools, in ${source}, to ${where}.`
        : kind === "rename"
          ? `It writes the Guardrails the policy of ${here} holds for its tools, in ${source}, under \`${to.prefix}__*\`.`
          : `It copies the Guardrails the policy of ${here} holds for the tools \`${from.prefix}__*\`, in ${source}, to the policy of ${there}, in ${target}, under \`${to.prefix}__*\`.`,
    );
    if (folders.created.length > 0)
      parts.push(
        `${folders.created.map((created) => `\`${created}/\``).join(" and ")} ${folders.created.length === 1 ? "is" : "are"} new, with the manifest that names ${folders.created.length === 1 ? "its environment" : "their environments"}.`,
      );
  }
  if (mode === "copy")
    parts.push(
      from.name === to.name
        ? "From then on, the two change apart."
        : `From then on, ${to.name}'s change apart from ${from.name}'s.`,
    );
  return parts.join(" ");
}

/** What a repository carry-over writes, planned at the commit Git sync accepted. */
type PlannedCarryOver = Awaited<ReturnType<typeof plannedCarryOver>>;

/**
 * The repository carry-over planned at the commit Git sync accepted, and
 * what the pull after its merge would find wrong with it: the root's files
 * when the tool prefix changes (`root`, the trailer the policy check reads
 * them by), and the files of the environments' folders (`folders`, null
 * when it writes in none; `folder`, their trailer). `refusal` says why the
 * folders' could not follow: an annotator the target declares another way,
 * or rules written in a way they could not be carried.
 */
async function plannedCarryOver(
  params: RepositoryChange & {
    organizationId: string;
    source: SyncRow & { repo: string; path: string; sourceCommit: string };
    /** The server by its id, for a move planned before it is made. */
    pending?: string;
    /** A move's answer where the environment it goes to held rules under its name. */
    held?: HeldRulesChoice;
    /** The moved server by its id, which is no other server of its name. */
    except?: string;
  },
) {
  const { organizationId, source, kind, mode, from, to } = params;
  const servers = serverRulesFolderOf(source);
  const root: CarryOver | null =
    from.prefix === to.prefix
      ? null
      : { mode, from: from.prefix, to: to.prefix };
  const rootPlan = root
    ? await plannedRepositoryCarryOver({
        organizationId,
        path: source.path,
        folder: servers,
        ...root,
      })
    : null;
  const folder: FolderCarryOver = {
    mode: kind,
    from: from.prefix,
    to: to.prefix,
    source: environmentKey(from.environmentId),
    target: environmentKey(to.environmentId),
    // Only a move asks which rules stand where the server goes.
    ...(kind === "move" && params.held ? { held: params.held } : {}),
  };
  const live = new Map([
    ...(await liveEnvironmentNames(organizationId)),
    // The built-in environment has no folder, and is named all the same.
    [
      DEFAULT_ENVIRONMENT_KEY,
      await environmentName(organizationId, null),
    ] as const,
  ]);
  const planned = {
    files: rootPlan?.planned.files ?? [],
    errors: rootPlan?.errors ?? [],
    ...(rootPlan?.planned.note ? { note: rootPlan.planned.note } : {}),
    root,
    folder,
    /** The names of the environments the server was and is in. */
    here: live.get(folder.source) ?? "",
    there: live.get(folder.target) ?? "",
    /** Whether the server left the built-in environment, whose policy is the root. */
    leavesDefault: false,
    /**
     * The answer a move went by, where the environment it goes to held
     * rules: `same` when it already held every rule the server brings, so
     * nobody was asked.
     */
    held: undefined as HeldRulesChoice | "same" | undefined,
  };
  // Out of the built-in environment, what goes along is in the root: its
  // rules for the server and its file for it, as a move of that one
  // server's rules takes them into its environment's folder.
  if (
    kind === "move" &&
    folder.source === DEFAULT_ENVIRONMENT_KEY &&
    folder.target !== DEFAULT_ENVIRONMENT_KEY
  ) {
    const leaving = await plannedServerLeavingDefault({
      organizationId,
      source,
      environment: folder.target,
      prefix: from.prefix,
      ...(params.pending ? { before: params.pending } : {}),
      ...(params.held ? { held: params.held } : {}),
    });
    if (leaving === null)
      return {
        ...planned,
        leavesDefault: true,
        folders: null,
        refusal: { kind: "unfollowable" as const },
      };
    // The environment's folder holds its own rules for some of its tools
    // that the policy rules another way: the move waits for which stand.
    if (leaving.choice && !params.held)
      return {
        ...planned,
        leavesDefault: true,
        folders: null,
        refusal: { kind: "held" as const, choice: true },
      };
    if (leaving.write === null)
      return { ...planned, leavesDefault: true, folders: null, refusal: null };
    const files = [...leaving.write.documents].map(([path, content]) => ({
      path,
      content,
    }));
    const checked = await checkWrittenPolicy({
      organizationId,
      source,
      commit: source.sourceCommit,
      files: leaving.write.documents,
    });
    return {
      ...planned,
      leavesDefault: true,
      files,
      errors: checked.valid ? [] : checked.errors,
      folders: {
        source: "",
        target: leaving.folder.path,
        created: leaving.folder.created ? [leaving.folder.path] : [],
      },
      ...(leaving.choice && params.held ? { held: params.held } : {}),
      refusal: null,
    };
  }
  const folders = await carriedFolderFiles({
    carry: folder,
    rootCarry: root,
    organizationId,
    rootName: source.path.slice(source.path.lastIndexOf("/") + 1),
    servers,
    listings: await openappaRepositoryIncludes.environmentFolders({
      source,
      commit: source.sourceCommit,
    }),
    read: (paths) =>
      openappaRepositoryIncludes.readAccepted({ organizationId, paths }),
    environment: async (key) => ({
      name: live.get(key) ?? key,
      level: (
        await guardrailsPolicyService.getLevel({
          organizationId,
          environment: key,
        })
      ).content,
    }),
  });
  if ("refusal" in folders)
    return {
      ...planned,
      folders: null,
      refusal:
        folders.refusal === "conflict"
          ? { kind: "conflict" as const, annotator: folders.annotator }
          : folders.refusal === "held"
            ? { kind: "held" as const, choice: folders.choice }
            : { kind: folders.refusal },
    };
  if (folders.files.size === 0)
    return { ...planned, folders: null, refusal: null };
  // Written in the policy every environment follows, its rules would rule a
  // server of its name in another environment too. Where that policy held
  // rules under the name already, each such server follows them as it did.
  if (
    kind === "move" &&
    folder.target === DEFAULT_ENVIRONMENT_KEY &&
    !folders.held &&
    (await anotherServerThere({
      organizationId,
      environment: null,
      prefix: to.prefix,
      except: params.except ?? params.pending ?? null,
    }))
  )
    return {
      ...planned,
      folders: null,
      refusal: { kind: "followed" as const },
    };
  const files = [
    ...planned.files,
    ...[...folders.files].map(([path, content]) => ({ path, content })),
  ];
  // The folders' files are checked with the root's, as the pull after the
  // merge reads them: each environment's policy with its servers' files.
  const checked =
    planned.errors.length > 0
      ? null
      : await checkWrittenPolicy({
          organizationId,
          source,
          commit: source.sourceCommit,
          files: new Map(files.map((file) => [file.path, file.content])),
        });
  return {
    ...planned,
    files,
    errors: checked?.valid === false ? checked.errors : planned.errors,
    folders: folders.folders,
    held: folders.held,
    refusal: null,
  };
}

/** Whether a path is in an environment's folder rather than beside the root. */
function isFolderFile(path: string): boolean {
  return path.startsWith(`${ENVIRONMENTS_FOLDER}/`);
}

/**
 * Why a server's Guardrails could not go with it to another environment
 * under Git sync, as a sentence of its own: what the policy of the
 * environment it leaves holds for it goes to the folder of the one it goes
 * to through a pull request only the App opens, once Git sync has pulled
 * the policy. Where the policy of the environment it goes to holds rules
 * under its name already, the move goes ahead once its caller says which
 * ones it follows (`held`), as without Git sync: the refusal says so with
 * `choice`. Out of the built-in environment, whose policy every environment
 * follows, that is asked only where the folder it goes to holds rules of its
 * own for one of its tools that the policy rules another way. Null when
 * they can, or it has none to take.
 */
async function repositoryMoveRefusal(params: {
  organizationId: string;
  server: Server & { catalogId: string };
  environmentId: string | null;
  source: SyncRow;
  held?: HeldRulesChoice;
}): Promise<{ reason: string; choice: boolean } | null> {
  const found = await repositoryMoveRefusalReason(params);
  return typeof found === "string" ? { reason: found, choice: false } : found;
}

async function repositoryMoveRefusalReason(params: {
  organizationId: string;
  server: Server & { catalogId: string };
  environmentId: string | null;
  source: SyncRow;
  held?: HeldRulesChoice;
}): Promise<string | { reason: string; choice: boolean } | null> {
  const { organizationId, server, source } = params;
  const appName = archestraMcpBranding.appName;
  if (
    environmentKey(server.environmentId) ===
    environmentKey(params.environmentId)
  )
    return null;
  const sentence = (message: string) =>
    /[.!?]$/.test(message.trim()) ? message.trim() : `${message.trim()}.`;
  const withoutApp = `Its Guardrails rules go along through the ${appName} GitHub App, and Git sync reads the policy repository without it. Move them in the policy repository first, or ask an administrator to connect Git sync through the App.`;
  try {
    if (
      !(await holdsWhereItLeaves({
        organizationId,
        source,
        server,
        environmentId: params.environmentId,
        pending: server.catalogId,
      }))
    )
      return null;
    const { repo, path, sourceCommit } = source;
    if (!repo || !path || !sourceCommit)
      return source.setupPullRequestNumber
        ? "Its Guardrails rules go along, and the Git sync setup pull request is not merged yet. Try again once it is."
        : "Its Guardrails rules go along once Git sync has pulled the policy repository. Try again in a moment.";
    if (!source.githubAppConfigId || source.gitlabTokenId) return withoutApp;
    const to = await environmentName(organizationId, params.environmentId);
    const access = await resolveOpenAppaGithubAccess(source, {
      contents: "write",
      pull_requests: "write",
    }).catch((error: unknown) => {
      if (error instanceof ApiError)
        return `Its Guardrails rules go along through a pull request the ${appName} GitHub App opens. ${sentence(error.message)}`;
      throw error;
    });
    if (typeof access === "string") return access;
    if (!access.token) return withoutApp;
    const plan = await plannedCarryOver({
      organizationId,
      source: { ...source, repo, path, sourceCommit },
      kind: "move",
      mode: "move",
      from: server,
      to: { ...server, environmentId: params.environmentId },
      pending: server.catalogId,
      ...(params.held ? { held: params.held } : {}),
    });
    if (plan.refusal?.kind === "held")
      return plan.refusal.choice
        ? { reason: heldRules(to, server.name), choice: true }
        : `${heldRules(to, server.name)}, and a line of that policy binds the name to another server. Change the policy in the policy repository first.`;
    if (plan.refusal?.kind === "conflict")
      return `Its Guardrails rules use the annotator ${plan.refusal.annotator}, and the Guardrails policy of ${to} has another one of that name. Rename one of the two first.`;
    if (plan.refusal?.kind === "unfollowable")
      return "Its Guardrails rules are written in a way they could not be moved along. Move them in the policy repository first.";
    if (plan.refusal?.kind === "followed")
      return `Its Guardrails rules would go to the policy of ${to}, which every other environment follows, and another MCP server named ${server.name} would follow them too. Move them in the policy repository first.`;
    return plan.errors.length > 0
      ? `Its Guardrails rules would not be valid there: ${plan.errors.join("; ")}. Change the policy first.`
      : null;
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return `Its Guardrails rules go along, and the policy repository could not be read. ${sentence(error.message)} Try again in a moment.`;
  }
}

/**
 * Whether a server that moves to another environment has Guardrails to take
 * along from the one it leaves. Out of a named environment, that
 * environment's own policy holds some for its prefix. Out of the built-in
 * one, whose policy is the root, the move of that one server's rules into
 * its new environment's folder writes something there; before Git sync has
 * pulled the policy, the stored policy names its prefix.
 */
async function holdsWhereItLeaves(params: {
  organizationId: string;
  source: SyncRow;
  server: Server;
  /** The environment it goes to; null for the built-in one. */
  environmentId: string | null;
  /** The server by its id, for a move asked about before it is made. */
  pending?: string;
}): Promise<boolean> {
  const { organizationId, source, server } = params;
  const here = environmentKey(server.environmentId);
  const there = environmentKey(params.environmentId);
  if (here !== DEFAULT_ENVIRONMENT_KEY || there === here)
    return environmentHolds({
      organizationId,
      source,
      environmentId: server.environmentId,
      prefix: server.prefix,
    });
  const { repo, path, sourceCommit } = source;
  if (!repo || !path || !sourceCommit)
    return namesServerGuardrails({
      content: (await guardrailsPolicyService.get(organizationId)).content,
      prefix: server.prefix,
    });
  const leaving = await plannedServerLeavingDefault({
    organizationId,
    source: { ...source, repo, path, sourceCommit },
    environment: there,
    prefix: server.prefix,
    ...(params.pending ? { before: params.pending } : {}),
  });
  // Rules it could not take out are rules it holds: the move says so. So
  // are rules of its own where it goes that the policy rules another way:
  // the move asks which stand, though keeping them may write nothing. Only
  // the App opens the pull request replacing them would take; without it,
  // they stand as before.
  const throughApp = !!source.githubAppConfigId && !source.gitlabTokenId;
  return (
    leaving === null || leaving.write !== null || (leaving.choice && throughApp)
  );
}

/**
 * Whether an environment's own policy holds Guardrails for a tool prefix: a
 * rule, a listed tool or an `[aliases.mcp]` target in its policy, or a rule
 * in its folder's file for the prefix. Once Git sync has pulled the policy,
 * as its folder holds them at the commit Git sync accepted, or its stored
 * policy when it has no folder there; before, its stored policy.
 */
async function environmentHolds(params: {
  organizationId: string;
  source: SyncRow;
  environmentId: string | null | undefined;
  prefix: string;
}): Promise<boolean> {
  const { organizationId, source, prefix } = params;
  const key = environmentKey(params.environmentId);
  const stored = async () =>
    namesServerGuardrails({
      content: (
        await guardrailsPolicyService.getLevel({
          organizationId,
          environment: key,
        })
      ).content,
      prefix,
    });
  const { repo, path, sourceCommit } = source;
  if (!repo || !path || !sourceCommit) return stored();
  const listings = await openappaRepositoryIncludes.environmentFolders({
    source: { ...source, repo, path },
    commit: sourceCommit,
  });
  const folder = placedEnvironmentFolders({
    listings,
    organizationId,
    wanted: [{ key, name: key }],
  }).get(key)?.from;
  if (!folder) return stored();
  const own = listings.find((listing) => listing.folder === folder)?.policy;
  if (own && namesServerGuardrails({ content: own, prefix })) return true;
  const file = `${folder}/${serverRulesPath(serverRulesFolderOf(source), prefix)}`;
  const read = await openappaRepositoryIncludes.readAccepted({
    organizationId,
    paths: [file],
  });
  const text = read.get(file);
  return text !== undefined && serverFileHoldsRules(text);
}

/**
 * Whether the environment a server is in holds Guardrails rules of its own
 * for it: in its policy or its file for the server, or, for the built-in
 * environment, in the policy and the files beside it. False when they cannot
 * be read: the preview says nothing about them then.
 */
async function holdsRulesWhereItIs(params: {
  organizationId: string;
  /** Git sync's settings while it syncs; null otherwise. */
  source: SyncRow | null;
  server: Server;
}): Promise<boolean> {
  const { organizationId, source, server } = params;
  const key = environmentKey(server.environmentId);
  try {
    if (key !== DEFAULT_ENVIRONMENT_KEY) {
      if (source)
        return await environmentHolds({
          organizationId,
          source,
          environmentId: server.environmentId,
          prefix: server.prefix,
        });
      const { content } = await guardrailsPolicyService.getLevel({
        organizationId,
        environment: key,
      });
      return namesServerGuardrails({
        content,
        prefix: server.prefix,
        aliasTargets: false,
      });
    }
    const held = await guardrailsHeld({
      organizationId,
      path: source?.path ?? null,
      folder: serverRulesFolderOf(source),
      prefixes: [server.prefix],
    });
    return held.rules(server.prefix);
  } catch (error) {
    if (error instanceof ApiError) return false;
    throw error;
  }
}

/** A name on one line, for a commit message whose trailers are read back. */
function oneLine(name: string): string {
  return name.replace(/\s+/g, " ").trim();
}

/**
 * The `internal_code` of a name the registry refuses, which the forms show on
 * the Name field: a clone or a new name the server's Guardrails could not
 * follow is refused for its name, as a taken one is.
 */
const NAME_CONFLICT = "catalog_name_conflict";

/** What a refused clone, rename, deletion or restore says, by why it is refused. */
function refusals(params: {
  kind: "clone" | "rename" | "delete" | "restore";
  from: Server;
  to: Server;
}) {
  const { kind, from, to } = params;
  const appName = archestraMcpBranding.appName;
  const refused = {
    clone:
      from.prefix === to.prefix
        ? `${from.name} can't be cloned into another environment`
        : `${from.name} can't be cloned under another name`,
    rename: `${from.name} can't be renamed`,
    delete: `${from.name} can't be deleted`,
    restore: `${from.name} can't be restored`,
  }[kind];
  // What becomes of the server's rules, which it cannot do without.
  const rules = {
    clone: "its Guardrails rules go along",
    rename: "its Guardrails rules go along",
    delete: "its Guardrails rules get deleted",
    restore:
      "its Guardrails rules, commented out when it was deleted, come back",
  }[kind];
  const byHand = {
    clone: "",
    rename: "",
    delete: "Delete them in the policy repository, or ",
    restore: "Uncomment them in the policy repository, or ",
  }[kind];
  const sentence = (message: string) =>
    /[.!?]$/.test(message.trim()) ? message.trim() : `${message.trim()}.`;
  return {
    annotator: (name: string) =>
      `${refused}: its Guardrails rules use the annotator ${name}, and the Guardrails policy of the environment ${kind === "clone" ? "the clone" : "it"} is in has another one of that name. Rename one of the two first.`,
    changed: (errors: readonly string[]) =>
      `${refused}: the Guardrails policy would not be valid with its rules ${kind === "delete" ? "deleted" : "back"}: ${errors.join("; ")}. Change the policy first.`,
    unfollowable: {
      clone: `${refused}: its Guardrails rules are written in a way they could not be carried along here. Copy them in the policy repository first.`,
      rename: `${refused}: its Guardrails rules are written in a way they could not be carried along here. Change them in the policy repository first.`,
      delete: `${refused}: its Guardrails rules are written in a way they could not be deleted here. Delete them in the policy first.`,
      restore: `${refused}: its Guardrails rules, commented out when it was deleted, were changed since and could not be uncommented here. Uncomment them in the policy first.`,
    }[kind],
    followed: (here: string, there: string) =>
      `${refused}: its Guardrails rules are in the policy of ${here}, and every other environment follows the policy of ${there}. Copy them in the policy repository first.`,
    shared:
      kind === "clone"
        ? `Another MCP server's tools already start with ${to.prefix}__, so the Guardrails rules a clone named ${to.name} gets from ${from.name} would apply to them too. Choose another name.`
        : `Another MCP server's tools already start with ${to.prefix}__, so ${from.name}'s Guardrails rules would apply to them too under the name ${to.name}. Choose another name.`,
    held: `Guardrails policy rules exist for server name ${to.name} and would collide. Choose another name.`,
    invalid: (errors: readonly string[]) =>
      `${from.name}'s Guardrails rules would not be valid ${kind === "clone" ? `for a clone named ${to.name}` : `under the name ${to.name}`}: ${errors.join("; ")}. Choose another name.`,
    settingUp: `${refused} while Git sync is being set up: ${rules}, and the setup pull request is not merged yet. Try again once it is.`,
    notPulled: `${refused} until Git sync has pulled the policy repository: ${rules}. Try again in a moment.`,
    withoutApp: `${refused}: ${rules} through the ${appName} GitHub App, and Git sync reads the policy repository without it. ${byHand}${byHand ? "ask" : "Ask"} an administrator to connect Git sync through the App.`,
    appAccess: (message: string) =>
      `${refused}: ${rules} through a pull request the ${appName} GitHub App opens. ${sentence(message)}`,
    unread: (message: string) =>
      `${refused} right now: ${rules}, and the policy repository could not be read. ${sentence(message)} Try again in a moment.`,
  };
}

/**
 * Which tool prefixes the policy in force holds Guardrails for: a rule, a
 * list entry or an `[aliases.mcp]` target that names their tools, in the
 * deployment's own policy or, with Git sync, in the policy file and every
 * file it includes at the commit Git sync accepted, where a server's own
 * rules file counts too.
 */
async function guardrailsHeld(params: {
  organizationId: string;
  /** The policy file Git sync reads; null for the deployment's own policy. */
  path: string | null;
  folder: string;
  prefixes: readonly string[];
}): Promise<Held> {
  const { organizationId, path, folder } = params;
  if (path === null) {
    const { content } = await guardrailsPolicyService.get(organizationId);
    return Object.assign(
      (prefix: string) => namesServerGuardrails({ content, prefix }),
      {
        rules: (prefix: string) =>
          namesServerGuardrails({ content, prefix, aliasTargets: false }),
        aliases: serverAliases(content),
      },
    );
  }
  const { root, included } = await acceptedPolicy({ organizationId, path });
  const own = await openappaRepositoryIncludes.readAccepted({
    organizationId,
    paths: params.prefixes.map((prefix) => serverRulesPath(folder, prefix)),
  });
  // Each server's own file names that server's tools alone; one a deletion
  // commented out whole holds nothing.
  const shared = [[path, root] as const, ...included].flatMap(
    ([file, content]) => (isServerRulesFile(folder, file) ? [] : [content]),
  );
  const ownFile = (prefix: string) => {
    const file = own.get(serverRulesPath(folder, prefix));
    return file !== undefined && serverFileHoldsRules(file);
  };
  return Object.assign(
    (prefix: string) =>
      ownFile(prefix) ||
      shared.some((content) => namesServerGuardrails({ content, prefix })),
    {
      rules: (prefix: string) =>
        ownFile(prefix) ||
        shared.some((content) =>
          namesServerGuardrails({ content, prefix, aliasTargets: false }),
        ),
      aliases: serverAliases(root),
    },
  );
}

/**
 * Whether the policy in force holds Guardrails for a name, and how: `rules`
 * for rules and tool lists alone, `aliases` for the names it binds.
 */
type Held = ((prefix: string) => boolean) & {
  rules: (prefix: string) => boolean;
  aliases: Map<string, string[]>;
};

/**
 * Whether a live MCP server other than `except` carries this tool prefix:
 * its tools do, or will once they are listed, as its name or the prefix
 * allocated to it gives them, in any environment and whoever it is shared
 * with. Rules for the prefix govern each of them.
 */
async function anotherServerCarries(params: {
  organizationId: string;
  prefix: string;
  except: string | null;
}): Promise<boolean> {
  const { organizationId, prefix, except } = params;
  const prefixes = await catalogToolPrefixes(organizationId, {
    targets: [prefix],
    catalogIds: [],
  });
  if (
    [...(prefixes.byPrefix.get(prefix) ?? [])].some(
      (catalogId) => catalogId !== except,
    )
  )
    return true;
  // A tool prefix is its own name slug.
  const named = await InternalMcpCatalogModel.findConflictingRootByName({
    name: prefix,
    organizationId,
    environmentId: null,
    audience: { kind: "shared" },
    organizationWide: true,
    ...(except ? { excludeId: except } : {}),
  });
  return named !== null;
}

/**
 * The repository carry-over planned at the commit Git sync accepted, and
 * what the pull request's policy check would find wrong with it: the same
 * checks it makes, before the pull request opens.
 */
async function plannedRepositoryCarryOver(params: {
  organizationId: string;
  path: string;
  folder: string;
  mode: CarryOverMode;
  from: string;
  to: string;
}) {
  const planned = await repositoryCarryOver(params);
  if (planned.files.length === 0) return { planned, errors: [] };
  const toFile = serverRulesPath(params.folder, params.to);
  const copied = planned.files.find((file) => file.path === toFile)?.content;
  const shape = copied ? includedFileErrors(toFile, copied, params.folder) : [];
  const validation = await guardrailsPolicyService.validate(planned.root, {
    organizationId: params.organizationId,
    previous: planned.before,
    files: new Map(
      planned.files.flatMap((file) =>
        file.content !== null && file.path !== planned.rootName
          ? [[file.path, file.content] as const]
          : [],
      ),
    ),
  });
  return { planned, errors: [...shape, ...validation.errors] };
}

/**
 * What the carry-over changes in the repository, read at the commit Git sync
 * accepted, by path beside the policy file: the policy file and every file it
 * includes that names the server's tools, rewritten; the server's own rules
 * file copied or moved under the other prefix, unless a file is there
 * already, which `note` then says.
 */
async function repositoryCarryOver(params: {
  organizationId: string;
  path: string;
  folder: string;
  mode: CarryOverMode;
  from: string;
  to: string;
}) {
  const { organizationId, folder, mode, from, to } = params;
  const { rootName, root, included } = await acceptedPolicy(params);
  const fromFile = serverRulesPath(folder, from);
  const toFile = serverRulesPath(folder, to);
  const own = await openappaRepositoryIncludes.readAccepted({
    organizationId,
    paths: [fromFile, toFile],
  });
  // The root and the server's own file as the policy check recomputes them,
  // and as the environments' folders are carried over beside them.
  const carried = rootCarriedOver({
    root,
    fromFile: own.get(fromFile),
    toFile: own.get(toFile),
    carry: { mode, from, to },
    folder,
  });
  const files: Array<{ path: string; content: string | null }> =
    carried.root === root ? [] : [{ path: rootName, content: carried.root }];
  for (const [path, content] of included) {
    if (isServerRulesFile(folder, path) || !path.endsWith(".toml")) continue;
    const after = carriedPolicyText({
      content,
      mode,
      from,
      to,
      folder,
      serverFile: false,
    });
    if (after !== content) files.push({ path, content: after });
  }
  if (carried.fileGoes) {
    files.push({ path: toFile, content: carried.toFile });
    if (mode === "move") files.push({ path: fromFile, content: null });
  }
  return {
    rootName,
    before: root,
    root: carried.root,
    files,
    ...(carried.kept
      ? {
          note: `${toFile} was in the policy repository already, so ${fromFile} was left as it is.`,
        }
      : {}),
  };
}

/** The policy file and every file it includes, at the accepted commit. */
async function acceptedPolicy(params: {
  organizationId: string;
  path: string;
}) {
  const rootName = params.path.slice(params.path.lastIndexOf("/") + 1);
  const root = (
    await openappaRepositoryIncludes.readAccepted({
      organizationId: params.organizationId,
      paths: [rootName],
    })
  ).get(rootName);
  if (root === undefined)
    throw new ApiError(
      409,
      `${params.path} is not in the policy repository at the commit Git sync accepted`,
    );
  const entries = repositoryIncludePaths(root);
  const included =
    entries.length === 0
      ? new Map<string, string>()
      : await openappaRepositoryIncludes.readAccepted({
          organizationId: params.organizationId,
          paths: entries,
        });
  return { rootName, root, included };
}

/**
 * Check, merge and pull the carry-over's pull request now rather than at the
 * minute's round, for a little while: the clone or the new name runs under
 * its guardrails only once Git sync has pulled the merge.
 */
async function landCarryOver(params: {
  organizationId: string;
  source: {
    organizationId: string;
    repo: string;
    githubPatId: string | null;
    githubAppConfigId: string | null;
  };
  number: number;
  /** How long to keep at it; one round with 0. */
  wait?: number;
}): Promise<
  | { state: "applied" | "open" | "closed" }
  | { state: "merged"; syncError: string | null }
> {
  const { organizationId, source, number } = params;
  const { token, api } = await resolveOpenAppaGithubAccess(source, {
    pull_requests: "read",
    contents: "read",
  });
  if (!token) return { state: "open" };
  const base = `${api}/repos/${source.repo}`;
  const deadline = Date.now() + (params.wait ?? LAND_WAIT);
  for (;;) {
    // One round of checks: the policy check posted, and the merge made.
    await checkAppaPullRequestsSoon(organizationId);
    const pull = await githubJson<{
      state?: string;
      merged?: boolean;
      merge_commit_sha?: string | null;
    }>({
      token,
      url: `${base}/pulls/${number}`,
      errors: githubSyncErrors,
    }).catch(() => null);
    if (pull?.merged === true && pull.merge_commit_sha) {
      await syncAppaGithubPolicy(organizationId);
      const synced = await OpenAppaGithubSyncModel.find(organizationId);
      const accepted = synced?.sourceCommit ?? null;
      const applied =
        accepted === pull.merge_commit_sha ||
        (accepted !== null &&
          (await githubJson<{ status?: string }>({
            token,
            url: `${base}/compare/${pull.merge_commit_sha}...${accepted}`,
            errors: githubSyncErrors,
          })
            .then((compared) =>
              ["ahead", "identical"].includes(compared.status ?? ""),
            )
            .catch(() => false)));
      return applied
        ? { state: "applied" }
        : { state: "merged", syncError: synced?.lastSyncError ?? null };
    }
    if (pull && pull.state !== undefined && pull.state !== "open")
      return { state: "closed" };
    if (Date.now() + LAND_POLL >= deadline) return { state: "open" };
    await new Promise((resolve) => setTimeout(resolve, LAND_POLL));
  }
}

// --- A deleted server's guardrails: deleted; ones an earlier deletion
// commented out come back on restore ---

/** A server deleted, its guardrails deleted; or restored. */
type DeletionChange = Caller & {
  kind: "delete" | "restore";
  server: Server & { catalogId: string };
  /** Who deletes it and when, for the note; null for a restore. */
  deletion: Deletion | null;
};

/** Who deleted a server and when, as the audit log records the deletion. */
type Deletion = { actor: { name: string | null; email: string }; at: Date };

/**
 * What a deletion or a restore changes in the repository's policy: the names
 * the server's guardrails are written under that go with it, and how the
 * deletion's note names it.
 *
 * A server's own names go with it: its tool prefix once no other server
 * carries it, and a name rules are written under that an alias binds to it
 * alone.
 */
async function deletionScope(
  params: DeletionChange & {
    holds: Held;
    /** Git sync's settings while it syncs: the server's own environment's folder is looked at too. */
    source?: SyncRow | null;
  },
): Promise<{
  names: string[];
  label: string;
  /** What a deletion comments them out under; null for a restore. */
  note: string | null;
  inForce: boolean;
  /** Its rules in its own environment's folder; null where it has none there. */
  environment: FolderOfDeleted | null;
}> {
  const { organizationId, server, holds } = params;
  const named = {
    name: server.name,
    environment: await namedEnvironment(
      organizationId,
      server.environmentId ?? null,
    ),
  };
  const label = deletedServerLabel(named);
  const note = params.deletion
    ? deletionNote({ ...named, ...params.deletion })
    : null;
  const inForce = holds(server.prefix);
  if (params.kind === "restore")
    return { names: [], label, note, inForce, environment: null };
  const environment = params.source
    ? await folderOfDeleted({ organizationId, source: params.source, server })
    : null;
  const sole = !(await anotherServerCarries({
    organizationId,
    prefix: server.prefix,
    except: server.catalogId,
  }));
  const own = sole ? [server.prefix] : [];
  const bindings = [...holds.aliases]
    .filter(
      ([namespace, targets]) =>
        targets.length > 0 &&
        targets.every((target) => own.includes(target)) &&
        holds.rules(namespace),
    )
    .map(([namespace]) => namespace);
  return {
    names: [...new Set([...own, ...bindings])],
    label,
    note,
    inForce,
    environment,
  };
}

async function assertDeletionChange(params: DeletionChange): Promise<void> {
  if (!enterpriseTier.isOpenappaActive()) return;
  const { organizationId, kind, server } = params;
  const refuse = refusals({ kind, from: server, to: server });
  const source = await OpenAppaGithubSyncModel.find(organizationId);
  const syncing = source?.interval ? source : null;
  if (!syncing) {
    const plan = await plannedDeletionChange(params);
    if ("unfollowable" in plan) throw new ApiError(409, refuse.unfollowable);
    const errors = await levelErrors({ organizationId, changes: plan.changes });
    if (errors.length > 0) throw new ApiError(409, refuse.changed(errors));
    return;
  }
  const { repo, path, sourceCommit } = syncing;
  const settingUp = !repo || !path || !sourceCommit;
  const folder = serverRulesFolderOf(source);
  const unread = (error: unknown): never => {
    if (error instanceof ApiError)
      throw new ApiError(error.statusCode, refuse.unread(error.message));
    throw error;
  };
  // Until Git sync has pulled the policy, the deployment's own policy is in
  // force, and a setup pull request carries it as it was.
  const holds = await guardrailsHeld({
    organizationId,
    path: settingUp ? null : path,
    folder,
    prefixes: [server.prefix],
  }).catch(unread);
  const scope = await deletionScope({ ...params, holds, source: syncing });
  // Rules in force for its names already are the ones the restored server
  // shares; a deletion with no name of its own takes nothing along.
  if (
    kind === "restore"
      ? scope.inForce
      : scope.names.length === 0 && !scope.environment
  )
    return;
  if (settingUp || !path) {
    const { content } = await guardrailsPolicyService.get(organizationId);
    if (deletionChangedText({ ...params, ...scope, content }) !== content)
      throw new ApiError(
        409,
        syncing.setupPullRequestNumber ? refuse.settingUp : refuse.notPulled,
      );
    return;
  }
  const planned = await plannedRepositoryDeletionChange({
    ...params,
    ...scope,
    path,
    folder,
    source: syncing,
  }).catch(unread);
  if (planned.files.length === 0 && !planned.unfollowable) return;
  if (!syncing.githubAppConfigId || syncing.gitlabTokenId)
    throw new ApiError(409, refuse.withoutApp);
  const access = await resolveOpenAppaGithubAccess(syncing, {
    contents: "write",
    pull_requests: "write",
  }).catch((error: unknown) => {
    if (error instanceof ApiError)
      throw new ApiError(409, refuse.appAccess(error.message));
    throw error;
  });
  if (!access.token) throw new ApiError(409, refuse.withoutApp);
  if (planned.unfollowable) throw new ApiError(409, refuse.unfollowable);
  if (planned.errors.length > 0)
    throw new ApiError(409, refuse.changed(planned.errors));
}

/** The policy document with the server's guardrails deleted, or back. */
function deletionChangedText(params: {
  kind: "delete" | "restore";
  names: readonly string[];
  label: string;
  note: string | null;
  content: string;
}): string | null {
  const { content, label } = params;
  if (params.kind === "delete")
    return withServerGuardrailsRemoved({ content, prefix: params.names });
  const deleted = lastDeletionOf({ contents: [content], label });
  return deleted === null
    ? content
    : withServerGuardrailsRestored({ content, label, deleted });
}

async function changeServerGuardrails(
  params: DeletionChange,
): Promise<CarriedGuardrails | null> {
  if (!enterpriseTier.isOpenappaActive()) return null;
  const { organizationId, kind, server } = params;
  try {
    const source = await OpenAppaGithubSyncModel.find(organizationId);
    const syncing = source?.interval ? source : null;
    if (!syncing) return await changeInLevels(params);
    const settingUp = !syncing.repo || !syncing.path || !syncing.sourceCommit;
    const holds = await guardrailsHeld({
      organizationId,
      path: settingUp ? null : syncing.path,
      folder: serverRulesFolderOf(source),
      prefixes: [server.prefix],
    });
    const scope = await deletionScope({ ...params, holds, source: syncing });
    if (
      kind === "restore"
        ? scope.inForce
        : scope.names.length === 0 && !scope.environment
    )
      return null;
    return await changeThroughRepository({
      ...params,
      ...scope,
      source: syncing,
    });
  } catch (error) {
    if (!(error instanceof ApiError))
      logger.warn(
        { organizationId, kind, error },
        "OpenAPPA could not change a deleted MCP server's Guardrails",
      );
    return {
      state: "failed",
      reason:
        error instanceof ApiError
          ? error.message
          : kind === "delete"
            ? `${server.name}'s Guardrails rules could not be deleted, so the rules for tools that start with ${server.prefix}__ stay in force.`
            : `${server.name} has no Guardrails of its own yet: the rules its deletion commented out could not be uncommented.`,
    };
  }
}

type ScopedDeletionChange = DeletionChange & {
  names: readonly string[];
  label: string;
  note: string | null;
  /** Its rules in its own environment's folder, under Git sync. */
  environment?: FolderOfDeleted | null;
};

/** A deleted server's own environment's folder, and its tool prefix there. */
type FolderOfDeleted = { key: string; prefix: string; folder: string };

/**
 * A deleted server's rules in its own environment's folder, under Git sync:
 * the folder, from the policy file's, and the server's tool prefix, while no
 * other server in that environment carries the prefix. Null for the built-in
 * environment, whose policy is the root, and for an environment with no
 * folder at the commit Git sync accepted.
 */
async function folderOfDeleted(params: {
  organizationId: string;
  source: SyncRow;
  server: Server & { catalogId: string };
}): Promise<FolderOfDeleted | null> {
  const { organizationId, source, server } = params;
  const key = environmentKey(server.environmentId);
  const { repo, path, sourceCommit } = source;
  if (key === DEFAULT_ENVIRONMENT_KEY || !repo || !path || !sourceCommit)
    return null;
  const carried =
    (
      await catalogToolPrefixes(organizationId, {
        targets: [server.prefix],
        catalogIds: [],
      })
    ).byPrefix.get(server.prefix) ?? [];
  for (const catalogId of carried) {
    if (catalogId === server.catalogId) continue;
    const other = await InternalMcpCatalogModel.findById(catalogId, {
      expandSecrets: false,
    });
    if (other && environmentKey(other.environmentId) === key) return null;
  }
  const listings = await openappaRepositoryIncludes.environmentFolders({
    source: { ...source, repo, path },
    commit: sourceCommit,
  });
  const folder = placedEnvironmentFolders({
    listings,
    organizationId,
    wanted: [{ key, name: key }],
  }).get(key)?.from;
  return folder ? { key, prefix: server.prefix, folder } : null;
}

/**
 * The policy's own levels with the server's guardrails deleted, or back
 * now: the level of its environment first, then the root.
 */
async function changeInLevels(
  params: DeletionChange,
): Promise<CarriedGuardrails | null> {
  const { kind, server } = params;
  const step = (root: boolean) => async () => {
    const plan = await plannedDeletionChange(params);
    if ("unfollowable" in plan)
      throw new ApiError(
        409,
        kind === "delete"
          ? `${server.name}'s Guardrails rules are written in a way they could not be deleted here: delete them in the policy.`
          : `The Guardrails rules ${server.name}'s deletion commented out were changed since: uncomment them in the policy.`,
      );
    return (
      plan.changes.find((change) => (change.environment === null) === root) ??
      null
    );
  };
  return savedSteps({
    ...params,
    steps: [step(false), step(true)],
    changing:
      kind === "delete"
        ? `${server.name}'s rules were deleted: delete them in the policy.`
        : `${server.name}'s rules were uncommented: uncomment them in the policy.`,
  });
}

/**
 * The repository's policy with the server's guardrails deleted, or
 * back, through a pull request the App opens, merges, and Git sync pulls, all
 * at once.
 */
async function changeThroughRepository(
  params: ScopedDeletionChange & { source: SyncRow },
): Promise<CarriedGuardrails | null> {
  const { organizationId, source, kind, server } = params;
  const appName = archestraMcpBranding.appName;
  const { interval, repo, path, sourceCommit, githubAppConfigId } = source;
  const left =
    kind === "delete"
      ? `${server.name}'s Guardrails rules stay in force`
      : `${server.name} has no Guardrails of its own`;
  if (!interval || !repo || !path || !sourceCommit)
    throw new ApiError(
      409,
      `Git sync has not pulled the policy yet, so ${left}: ${kind === "delete" ? "delete them" : "uncomment the rules its deletion commented out"} in the policy repository once it has.`,
    );
  if (!githubAppConfigId || source.gitlabTokenId)
    throw new ApiError(
      409,
      `Git sync reads the policy repository without the ${appName} GitHub App, which opens the pull request, so ${left}: ${kind === "delete" ? "delete" : "uncomment"} the rules for ${server.prefix}__* in the policy repository by hand.`,
    );
  const repoSource = {
    ...source,
    interval,
    repo,
    path,
    sourceCommit,
    githubAppConfigId,
  };
  const folder = serverRulesFolderOf(source);
  const planned = await plannedRepositoryDeletionChange({
    ...params,
    path,
    folder,
  });
  if (planned.unfollowable)
    throw new ApiError(
      409,
      kind === "delete"
        ? `${server.name}'s Guardrails rules are written in a way they could not be deleted here, so they stay in force: delete them in the policy repository.`
        : `The Guardrails rules ${server.name}'s deletion commented out were changed since: uncomment them in the policy repository.`,
    );
  if (planned.files.length === 0) return null;
  if (planned.errors.length > 0)
    throw new ApiError(
      400,
      `The Guardrails policy would not be valid with ${server.name}'s rules ${kind === "delete" ? "deleted" : "back"}: ${planned.errors.join("; ")}`,
    );
  const requester = await UserModel.getById(params.userId);
  const ownFile = serverRulesPath(folder, server.prefix);
  const name = oneLine(server.name);
  const title =
    kind === "delete"
      ? `Delete the Guardrails of ${name}, deleted`
      : `Uncomment the Guardrails of ${name}, restored`;
  const filePart = planned.files.some((file) => file.path === ownFile)
    ? kind === "delete"
      ? `, and its own file \`${ownFile}\``
      : `, and \`${ownFile}\` whole`
    : "";
  const by = `${requester?.name || "a user"}${requester?.email ? ` (${requester.email})` : ""}`;
  const body = [
    kind === "delete"
      ? `${params.label} was deleted in ${appName}. This deletes its Guardrails${params.names.length > 0 ? `, written under ${params.names.map((written) => `\`${written}\``).join(", ")}, from every policy file that names them${filePart}` : ""}${params.environment ? `${params.names.length > 0 ? ", and" : ""} from its environment's folder \`${params.environment.folder}\`` : ""}.`
      : `${server.name} was restored in ${appName}. This uncomments the Guardrails that its deletion commented out${filePart}.`,
    "",
    `Requested in ${appName} by ${by}, who ${kind === "delete" ? "deleted" : "restored"} the server. The ${POLICY_CHECK_NAME} check confirms this pull request changes nothing else; ${appName} merges it once its checks pass, and Git sync applies it right after.`,
  ].join("\n");
  const change: GuardrailsDeletion =
    kind === "delete"
      ? {
          kind: "remove",
          names: [...params.names],
          ...(params.environment
            ? {
                environment: {
                  key: params.environment.key,
                  prefix: params.environment.prefix,
                },
              }
            : {}),
        }
      : {
          kind: "restore",
          prefix: server.prefix,
          deleted: planned.deleted ?? "",
          label: params.label,
        };
  const opened = await openGithubPull({
    source: repoSource,
    title,
    message: withGuardrailsDeletion(
      requester ? withRequester(title, requester.email) : title,
      change,
    ),
    body,
    files: planned.files.map((file) => ({
      path: repositoryPath(repoSource, file.path),
      content: file.content,
    })),
    head: carryOverBranch(server.prefix, randomUUID().slice(0, 8)),
  });
  const pullRequest = { number: opened.number, url: opened.url };
  // The dialog that deleted the server follows its pull request from here,
  // and the registry shows it again until Git sync has applied it.
  const environment = await environmentName(
    organizationId,
    server.environmentId ?? null,
  );
  const progressed = async (
    state: ServerRulesMoveProgress["state"],
    syncError?: string | null,
  ) => {
    if (kind !== "delete") return;
    await recordMoveProgress({
      organizationId,
      catalogId: server.catalogId,
      progress: {
        state,
        pullRequest,
        ...(syncError ? { syncError } : {}),
        change: { kind: "delete", from: server.name, to: environment },
      },
    });
  };
  await progressed("opened");
  if (kind === "delete")
    await noteServerDeletion({ organizationId, catalogId: server.catalogId });
  const landed = await landCarryOver({
    organizationId,
    source: repoSource,
    number: opened.number,
  });
  await progressed(
    landed.state === "open" ? "opened" : landed.state,
    landed.state === "merged" ? landed.syncError : null,
  );
  if (landed.state === "applied") return { state: "applied", pullRequest };
  if (landed.state === "closed")
    return {
      state: "failed",
      reason: `Pull request #${opened.number} was closed without merging, so ${left}.`,
    };
  return {
    state: "pending",
    pullRequest,
    reason:
      landed.state === "merged"
        ? `Merged; Git sync applies it at its next pull${landed.syncError ? ` once this is put right: ${landed.syncError}` : ""}.`
        : `It merges by itself once its checks pass, and Git sync applies it right after.`,
  };
}

/**
 * What commenting out the server's guardrails, or bringing them back,
 * changes in the repository at the commit Git sync accepted, by path beside
 * the policy file: the policy file and every file it includes that names
 * them, a deleted server's own rules files among them. `unfollowable` when
 * one of them is written in a way the change cannot follow; `errors`, what
 * the pull request's policy check would find wrong with it. `deleted`, for a
 * restore: the deletion it takes back.
 */
async function plannedRepositoryDeletionChange(
  params: ScopedDeletionChange & {
    path: string;
    folder: string;
    /** Git sync's settings, for the check of what the environment's folder is left with. */
    source?: SyncRow | null;
  },
) {
  const { organizationId, folder, kind, names, label } = params;
  const { rootName, root, included } = await acceptedPolicy(params);
  const ownPaths = new Set(names.map((name) => serverRulesPath(folder, name)));
  const unlisted = [...ownPaths].filter((file) => !included.has(file));
  const own =
    unlisted.length === 0
      ? new Map<string, string>()
      : await openappaRepositoryIncludes.readAccepted({
          organizationId,
          paths: unlisted,
        });
  // Every policy file: the root, each file it includes, and a deleted
  // server's own rules file the root does not include.
  const documents = [
    { file: rootName, content: root },
    ...[...included, ...own]
      .filter(([file]) => file.endsWith(".toml"))
      .map(([file, content]) => ({ file, content })),
  ];
  const deleted =
    kind === "restore"
      ? lastDeletionOf({
          contents: documents.map((document) => document.content),
          label,
        })
      : null;
  const files: Array<{ path: string; content: string | null }> = [];
  let rootAfter = root;
  let unfollowable = false;
  // A deleted server's own file goes whole, unless the root names it in
  // its includes: then it stays, without the server's rules.
  const named = new Set(repositoryIncludePaths(root));
  if (kind === "delete" || deleted !== null)
    for (const { file, content } of documents) {
      const serverFile = isServerRulesFile(folder, file);
      // Another server's own file names that server's tools alone.
      if (kind === "delete" && serverFile && !ownPaths.has(file)) continue;
      if (kind === "delete" && serverFile && !named.has(file)) {
        files.push({ path: file, content: null });
        continue;
      }
      const after =
        kind === "delete"
          ? withServerGuardrailsRemoved({
              content,
              prefix: serverFile
                ? names.filter((name) => serverRulesPath(folder, name) === file)
                : names,
              annotators: serverFile,
            })
          : withServerGuardrailsRestored({
              content,
              label,
              deleted: deleted as string,
            });
      if (after === null) unfollowable = true;
      else if (after !== content) {
        if (file === rootName) rootAfter = after;
        files.push({ path: file, content: after });
      }
    }
  // In its own environment's folder: its file there goes whole, and the
  // environment's policy loses the rules under its names.
  const inFolder: Array<{ path: string; content: string | null }> = [];
  if (kind === "delete" && params.environment) {
    const { folder: own, prefix } = params.environment;
    const levelPath = `${own}/${ENVIRONMENT_POLICY_FILE}`;
    const filePath = `${own}/${serverRulesPath(folder, prefix)}`;
    const held = await openappaRepositoryIncludes.readAccepted({
      organizationId,
      paths: [levelPath, filePath],
    });
    if (held.has(filePath)) inFolder.push({ path: filePath, content: null });
    const level = held.get(levelPath);
    if (level !== undefined) {
      const after = withoutServerGuardrails({ root, level, prefix });
      if (after === null) unfollowable = true;
      else if (after !== level)
        inFolder.push({ path: levelPath, content: after });
    }
    files.push(...inFolder);
  }
  const planned = { rootName, before: root, root: rootAfter, files, deleted };
  if (files.length === 0 || unfollowable)
    return { ...planned, errors: [] as string[], unfollowable };
  const shape = files.flatMap((file) =>
    file.content !== null && isServerRulesFile(folder, file.path)
      ? includedFileErrors(file.path, file.content, folder)
      : [],
  );
  const validation = await guardrailsPolicyService.validate(rootAfter, {
    organizationId,
    previous: root,
    files: new Map(
      files.flatMap((file) =>
        file.content !== null && file.path !== rootName
          ? [[file.path, file.content] as const]
          : [],
      ),
    ),
  });
  // What the pull after its merge would refuse of the folder's files.
  const written =
    inFolder.length > 0 && params.source?.repo && params.source.sourceCommit
      ? await checkWrittenPolicy({
          organizationId,
          source: {
            ...params.source,
            repo: params.source.repo,
            path: params.path,
          },
          commit: params.source.sourceCommit,
          files: new Map(files.map((file) => [file.path, file.content])),
        })
      : null;
  return {
    ...planned,
    errors: [
      ...shape,
      ...validation.errors,
      ...(written && !written.valid ? written.errors : []),
    ],
    unfollowable,
  };
}
