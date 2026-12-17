import { createHash } from "node:crypto";
import {
  ARCHESTRA_TOOL_SHORT_NAMES,
  catalogToolPrefix,
  TOOL_ASK_USER_SHORT_NAME,
  TOOL_RUN_COMMAND_SHORT_NAME,
} from "@archestra/shared";
import ipaddr from "ipaddr.js";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import { hasAnyAgentTypeAdminPermission, userHasPermission } from "@/auth";
import config from "@/config";
import { enterpriseTier } from "@/enterprise-tier";
import logger from "@/logging";
import EnvironmentModel from "@/models/environment";
import EnvironmentResourceDefaultModel from "@/models/environment-resource-default";
import GuardrailsEnvironmentPolicyModel from "@/models/guardrails-environment-policy";
import GuardrailsPolicyModel from "@/models/guardrails-policy";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import OpenAppaEnvironmentCredentialBindingModel from "@/models/openappa-environment-credential-binding";
import OpenAppaGithubSyncModel from "@/models/openappa-github-sync";
import OpenAppaPolicyTestsModel from "@/models/openappa-policy-tests";
import OrganizationModel from "@/models/organization";
import ToolModel from "@/models/tool";
import { ARCHESTRA_BATTERY } from "@/openappa/archestra-audience";
import { openappaBatteriesService } from "@/openappa/batteries";
import { declaredCredentials } from "@/openappa/battery-target";
import { coverageVisibility } from "@/openappa/coverage";
import {
  addedGrants,
  bundledEntry,
  openappaDeclarations,
  type PolicyResolution,
} from "@/openappa/declarations";
import { environmentPathOf } from "@/openappa/environment-folders";
import { serverAliases } from "@/openappa/environment-identities";
import {
  DEFAULT_ENVIRONMENT_KEY,
  environmentKey,
} from "@/openappa/environment-key";
import {
  type EnvironmentLevel,
  environmentLevelErrors,
  environmentView,
  holdsOverrides,
  type LoweredRoot,
  levelBatteries,
  levelWarnings,
  lowerEnvironmentLevels,
} from "@/openappa/environment-levels";
import {
  formatHostClientCodingAliases,
  formatHostClientSessionToolRules,
  formatHostClientSubagentToolRules,
} from "@/openappa/host-tool-rules";
import {
  asRecord,
  parsePolicyToml,
  repositoryIncludePaths,
  serverRulesFolderOf,
  withoutRepositoryIncludes,
} from "@/openappa/policy-text";
import {
  classifyRuleTarget,
  type RuleTarget,
  ruleTargetWarning,
  touchedRuleNames,
} from "@/openappa/rule-targets";
import { CredentialAccess } from "@/services/credential-access";
import { CURSOR_WEB_SETUP_POLICY_TOOL } from "@/services/cursor-web-setup-tool-name";
import { DOCS_MCP_TOOL_NAMES } from "@/services/docs-mcp-tool-names";
import { openappaRepositoryIncludes } from "@/services/openappa-github-access";
import { ResourcePermissions } from "@/services/resource-permissions";
import { SKILL_SANDBOX_TOOL_RESULTS_DIR } from "@/skills-sandbox/runtime-image";
import { ApiError } from "@/types";
import type {
  GuardrailsEnvironmentPolicy,
  GuardrailsEnvironmentPolicyFiles,
  GuardrailsPolicy,
  GuardrailsPolicyEnvironment,
} from "@/types/guardrails-policy";
import type { PolicyTestFile } from "@/types/openappa-policy-tests";

/**
 * A named environment's level read as another text than its stored one, for
 * a check before it is saved. `written` is given when `content` already has
 * its repository files folded in, as a pull folds a commit's; it is then the
 * text as written.
 */
export type LevelReplacement = {
  key: string;
  content: string;
  written?: string;
};

/**
 * A document and the revision it would replace, resolved together with the
 * stored credential bindings applied: resolving one says nothing about the
 * other, and every write compares the two as the host would compose them.
 */
async function resolveBoth(params: {
  organizationId: string;
  content: string;
  previous: string;
}): Promise<{ submitted: PolicyResolution; previous: PolicyResolution }> {
  const { organizationId } = params;
  const [submitted, previous] = await Promise.all([
    openappaDeclarations.resolveWithBindings({
      organizationId,
      content: params.content,
    }),
    openappaDeclarations.resolveWithBindings({
      organizationId,
      content: params.previous,
    }),
  ]);
  return { submitted: submitted.resolution, previous: previous.resolution };
}

/**
 * Two entries answering one battery name: the runtime refuses to compose such a
 * document, and the installs derived from it would collide on one row. The
 * error names both entries so the author can see which line to drop.
 */
function duplicateEntryErrors(resolution: PolicyResolution): string[] {
  const byName = new Map<string, typeof resolution.entries>();
  for (const entry of resolution.entries)
    if (entry.battery)
      byName.set(entry.name, [...(byName.get(entry.name) ?? []), entry]);
  return [...byName]
    .filter(([, entries]) => entries.length > 1)
    .map(
      ([name, entries]) =>
        `include: ${JSON.stringify(name)} is included ${entries.length} times: ${entries
          .map((entry) => `${JSON.stringify(entry.entry)} (line ${entry.line})`)
          .join(", ")}`,
    );
}

/**
 * What this deployment's recompose would make of a document that composes on
 * its own: a battery the deployment holds back composes as empty, and the root
 * may name what it declares. A refusal the revision being replaced already
 * meets is a warning, so a write that leaves it as it was is never blocked by
 * it; one the document introduces is an error. Either way the held-back
 * batteries are named with it, since they are what the refusal is fixed by.
 * A held-back battery the document composes without is no refusal; its status
 * is the effective policy's to report.
 */
async function deploymentRefusal(params: {
  organizationId: string;
  content: string;
  previous: string;
  /**
   * The environment whose level is the document being checked: `content` and
   * `previous` are then the root both are composed under, unchanged.
   */
  level?: { key: string; content: string; previous: string };
  /**
   * Levels `content` is composed with, read as these texts instead of the
   * stored ones, as a pull checks a commit's; `previous` is composed with
   * the stored ones.
   */
  levels?: readonly LevelReplacement[];
}): Promise<{
  errors: string[];
  warnings: string[];
  /**
   * What the deployment would serve: the document's composition, or the one
   * it retains under an accepted refusal, read only when asked.
   */
  composed: () => Promise<string | null>;
}> {
  const { organizationId, content, previous, level } = params;
  const submitted = await openappaBatteriesService.composeInDeployment({
    organizationId,
    content,
    ...(level
      ? { level: { key: level.key, content: level.content } }
      : params.levels
        ? { level: params.levels }
        : {}),
  });
  const composed = async () => submitted.composed;
  if (submitted.refusal.length === 0)
    return { errors: [], warnings: [], composed };
  const unchanged = level
    ? level.previous === level.content
    : previous === content && params.levels === undefined;
  const kept = new Set(
    unchanged
      ? submitted.refusal
      : (
          await openappaBatteriesService.composeInDeployment({
            organizationId,
            content: previous,
            ...(level
              ? { level: { key: level.key, content: level.previous } }
              : {}),
          })
        ).refusal,
  );
  const introduced = submitted.refusal.filter((error) => !kept.has(error));
  const inDeployment = (line: string) => `in this deployment: ${line}`;
  const keptNote =
    " (the current revision is refused the same way; the runtime keeps enforcing the last composition that opened)";
  if (introduced.length > 0)
    return {
      errors: [...introduced, ...submitted.heldBack].map(inDeployment),
      warnings: [],
      composed,
    };
  return {
    errors: [],
    warnings: [...submitted.refusal, ...submitted.heldBack].map(
      (line) => inDeployment(line) + keptNote,
    ),
    // The deployment keeps serving the composition it retained.
    composed: async () =>
      submitted.composed ??
      (await openappaBatteriesService.servedComposition(organizationId)),
  };
}

/**
 * The lines' fallback warnings for a valid document. They advise and decide
 * nothing, so a check that fails says so and leaves the save to go ahead.
 */
async function advisoryLineWarnings(
  composedOf: () => Promise<string | null>,
): Promise<string[]> {
  try {
    const composed = await composedOf();
    return composed === null
      ? []
      : await openappaDeclarations.lineWarnings(composed);
  } catch (error) {
    logger.error({ err: error }, "Guardrails line check failed");
    return [LINE_CHECK_FAILED];
  }
}

const LINE_CHECK_FAILED =
  "Whether Observe and automatic approval can run with this policy could not be checked. See the backend log.";

/** The 409 a lost revision race answers with; a retrying writer waits for this one. */
export const GUARDRAILS_REVISION_CONFLICT = "guardrails_policy_revision_stale";

/** @public — the LLM annotator the default policy routes every call no rule names to; tests assert it. */
export const UNDECLARED_TOOL_ANNOTATOR = "archestra.llm-annotator";

export const guardrailsPolicyService = {
  async get(organizationId: string): Promise<GuardrailsPolicy> {
    requireEnabled();
    const initial = initialPolicy();
    return (
      (await GuardrailsPolicyModel.findLatest(organizationId)) ?? {
        organizationId,
        revision: 0,
        content: initial,
        contentHash: hash(initial),
        updatedAt: null,
        updatedBy: null,
      }
    );
  },

  /**
   * An environment's own level of the policy: its latest saved text, or an
   * empty one while it has none. `environment` is the environment's id. The
   * built-in environment has no level, so it reads as empty whatever is
   * stored under its key: its policy is the policy itself. A request that
   * names an environment for its own level is refused that one first, by
   * `requireNamedEnvironment`.
   */
  async getLevel(params: {
    organizationId: string;
    environment: string;
  }): Promise<GuardrailsEnvironmentPolicy> {
    requireEnabled();
    const { organizationId } = params;
    const environmentRef = environmentKey(params.environment);
    return (
      (environmentRef === DEFAULT_ENVIRONMENT_KEY
        ? null
        : await GuardrailsEnvironmentPolicyModel.findLatest({
            organizationId,
            environmentRef,
          })) ?? {
        organizationId,
        environmentRef,
        revision: 0,
        content: "",
        contentHash: hash(""),
        updatedAt: null,
        updatedBy: null,
      }
    );
  },

  /**
   * The repository files a named environment's level includes, in include
   * order, as composition folds them in: read from the environment's own
   * folder at the commit Git sync accepted. None without Git sync, for a
   * level that includes none, and while they cannot be read: the
   * composition's own notice says why then.
   */
  async levelFiles(params: {
    organizationId: string;
    environment: string;
  }): Promise<GuardrailsEnvironmentPolicyFiles> {
    const { organizationId } = params;
    const level = await this.getLevel(params);
    if (repositoryIncludePaths(level.content).length === 0)
      return { files: [] };
    const [root, source] = await Promise.all([
      GuardrailsPolicyModel.findLatest(organizationId),
      OpenAppaGithubSyncModel.find(organizationId),
    ]);
    const folded = (
      await openappaRepositoryIncludes.foldLevelsAccepted({
        organizationId,
        levels: [{ key: level.environmentRef, content: level.content }],
        root: root?.content ?? initialPolicy(),
      })
    ).get(level.environmentRef);
    const paths = (folded?.included ?? []).map((file) => file.path);
    if (paths.length === 0) return { files: [] };
    const texts = await openappaRepositoryIncludes.readAccepted({
      organizationId,
      paths,
    });
    const servers = serverRulesFolderOf(source);
    return {
      files: paths.flatMap((path) => {
        const content = texts.get(path);
        if (content === undefined) return [];
        const place = environmentPathOf(path, servers);
        return [
          {
            path,
            name: place ? path.slice(place.folder.length + 1) : path,
            mcpServerRules: place?.file === "server",
            content,
          },
        ];
      }),
    };
  },

  /**
   * Every named environment's level as composition reads it: one for each
   * named environment that holds an MCP server or has a text of its own. The
   * built-in environment has none: its servers are ruled by the policy
   * itself, and a text stored or passed under its key is never read.
   * `replacing` reads one environment's level, or several, as the given
   * texts, for a check before they are saved. Under Git sync, a level that
   * includes repository files has them folded in from its own folder at the
   * accepted commit, as the root has its own.
   */
  async levels(params: {
    organizationId: string;
    /** The root as written, when the caller already read it. */
    root?: string;
    replacing?: LevelReplacement | readonly LevelReplacement[];
    /** A server to leave out: one that is being deleted. */
    except?: string;
  }): Promise<{
    levels: EnvironmentLevel[];
    /**
     * The key of the named environment each server is in, by catalog id. A
     * built-in server, which serves every environment, and a server of the
     * built-in environment have none: they are ruled under their plain names.
     */
    environmentOf: Map<string, string>;
    /**
     * Why a level's repository files could not be folded in; that level is
     * then read without them, and a composition with it is refused.
     */
    foldErrors?: string[];
  }> {
    const { organizationId } = params;
    const [servers, stored] = await Promise.all([
      InternalMcpCatalogModel.findWithEnvironment(organizationId),
      GuardrailsEnvironmentPolicyModel.findLatestForOrganization(
        organizationId,
      ),
    ]);
    const live = await EnvironmentModel.findNamesForOrganization(
      organizationId,
      stored.map((level) => level.environmentRef),
    );
    const contents = new Map<string, string>();
    for (const level of stored)
      // A deleted environment's text stays as its record and rules nothing.
      if (live.has(level.environmentRef))
        contents.set(level.environmentRef, level.content);
    // A level read folded already keeps the text it was written as.
    const written = new Map<string, string>();
    for (const replacement of replacementsOf(params.replacing)) {
      if (replacement.key === DEFAULT_ENVIRONMENT_KEY) continue;
      contents.set(replacement.key, replacement.content);
      if (replacement.written !== undefined)
        written.set(replacement.key, replacement.written);
    }
    const foldErrors: string[] = [];
    const including = [...contents].filter(
      ([key, content]) =>
        !written.has(key) && repositoryIncludePaths(content).length > 0,
    );
    if (including.length > 0) {
      const folded = await openappaRepositoryIncludes.foldLevelsAccepted({
        organizationId,
        levels: including.map(([key, content]) => ({ key, content })),
        root:
          params.root ??
          (await GuardrailsPolicyModel.findLatest(organizationId))?.content ??
          initialPolicy(),
      });
      for (const [key, result] of folded) {
        if (result.errors.length > 0) {
          foldErrors.push(...result.errors);
          continue;
        }
        written.set(key, contents.get(key) ?? "");
        contents.set(key, result.content);
      }
    }
    const { serversOf, environmentOf } = serversByEnvironment(
      servers.filter((server) => server.id !== params.except),
    );
    serversOf.delete(DEFAULT_ENVIRONMENT_KEY);
    for (const [id, key] of environmentOf)
      if (key === DEFAULT_ENVIRONMENT_KEY) environmentOf.delete(id);
    return {
      levels: [...new Set([...contents.keys(), ...serversOf.keys()])]
        .sort()
        .map((key) => {
          const text = written.get(key);
          return {
            key,
            content: contents.get(key) ?? "",
            ...(text === undefined ? {} : { written: text }),
            servers: [...(serversOf.get(key) ?? [])].sort(),
          };
        }),
      environmentOf,
      ...(foldErrors.length > 0 ? { foldErrors } : {}),
    };
  },

  /**
   * The tool prefixes of each environment's servers, by environment key, the
   * built-in environment's under `default`: the servers rules can name.
   */
  async environmentServers(
    organizationId: string,
  ): Promise<Map<string, Set<string>>> {
    return serversByEnvironment(
      await InternalMcpCatalogModel.findWithEnvironment(organizationId),
    ).serversOf;
  },

  /**
   * A root as composition reads it, with every named environment's level
   * written in.
   */
  async lowered(params: {
    organizationId: string;
    /** The root, with its repository files folded in after its own rules. */
    root: string;
    /** The root as written, when `root` has files folded in. */
    written?: string;
    replacing?: LevelReplacement | readonly LevelReplacement[];
  }): Promise<LoweredRoot> {
    const { levels } = await this.levels({
      ...params,
      root: params.written ?? params.root,
    });
    return lowerEnvironmentLevels({
      root: params.root,
      ...(params.written === undefined ? {} : { written: params.written }),
      levels,
    });
  },

  /**
   * The environments as the policy lists them. The built-in one comes
   * first: its policy is the policy itself, so its revision is the policy's
   * and the caller may change it when they may change the policy. Then each
   * named environment whose own level the caller may read, with whether that
   * level holds anything of its own. One that holds nothing follows the
   * built-in environment's policy alone.
   */
  async listEnvironments(params: {
    organizationId: string;
    userId: string;
  }): Promise<GuardrailsPolicyEnvironment[]> {
    requireEnabled();
    const { organizationId, userId } = params;
    const [
      defaultName,
      root,
      rows,
      defaults,
      { levels },
      serversOf,
      stored,
      mayUpdate,
    ] = await Promise.all([
      defaultEnvironmentName(organizationId),
      GuardrailsPolicyModel.findLatest(organizationId),
      EnvironmentModel.listForOrganization(organizationId),
      EnvironmentResourceDefaultModel.getForOrganization(organizationId),
      this.levels({ organizationId }),
      this.environmentServers(organizationId),
      GuardrailsEnvironmentPolicyModel.findLatestForOrganization(
        organizationId,
      ),
      userHasPermission(userId, organizationId, "guardrailsPolicy", "update"),
    ]);
    const access = await levelAccess({
      organizationId,
      userId,
      environmentIds: rows.map((row) => row.id),
    });
    const revisions = new Map(
      stored.map((level) => [level.environmentRef, level.revision]),
    );
    const levelOf = new Map(levels.map((level) => [level.key, level]));
    const preferred = environmentKey(defaults.mcpRegistry);
    return [
      {
        id: DEFAULT_ENVIRONMENT_KEY,
        name: defaultName,
        isDefault: true,
        newServersDefault: preferred === DEFAULT_ENVIRONMENT_KEY,
        hasOverrides: false,
        revision: root?.revision ?? 0,
        servers: serversOf.get(DEFAULT_ENVIRONMENT_KEY)?.size ?? 0,
        canUpdate: mayUpdate,
      },
      ...rows
        .map((row) => ({ id: environmentKey(row.id), name: row.name }))
        .filter(({ id }) => access.readable(id))
        .map(({ id, name }) => {
          const level = levelOf.get(id);
          return {
            id,
            name,
            isDefault: false,
            newServersDefault: id === preferred,
            hasOverrides: level ? holdsOverrides(level.content) : false,
            revision: revisions.get(id) ?? 0,
            servers: level?.servers.length ?? 0,
            canUpdate: access.changeable(id),
          };
        }),
    ];
  },

  /**
   * The served policy as one environment follows it. For a named environment
   * that is the policy with the environment's own level applied, under the
   * names its own servers carry. For the built-in one (`default`) it is the
   * policy alone, with every named environment's own rules left out.
   */
  async effectiveFor(params: {
    organizationId: string;
    environment: string;
  }): Promise<{ content: string | null }> {
    requireEnabled();
    const { organizationId } = params;
    const key = environmentKey(params.environment);
    const [composed, root] = await Promise.all([
      openappaBatteriesService.servedComposition(organizationId),
      this.get(organizationId),
    ]);
    if (composed === null) return { content: null };
    const keys = await this.composedKeys({
      organizationId,
      root: root.content,
    });
    return { content: environmentView({ composed, key, keys }) };
  },

  /**
   * The keys a stored composition may tell servers apart by: those of the
   * environments composed now, and of every environment that ever had a
   * policy of its own. The composition in force may be older than the
   * environments are: one deleted since still has its rules in it.
   */
  async composedKeys(params: {
    organizationId: string;
    root: string;
  }): Promise<string[]> {
    const [{ keys }, stored] = await Promise.all([
      this.lowered(params),
      GuardrailsEnvironmentPolicyModel.findLatestForOrganization(
        params.organizationId,
      ),
    ]);
    return [
      ...new Set([...keys, ...stored.map((level) => level.environmentRef)]),
    ];
  },

  /**
   * The composed policy as a caller may read it: all of it when every
   * environment's own policy is theirs to read, else as the built-in
   * environment follows it, without the other environments' own rules.
   */
  async readableComposition(params: {
    organizationId: string;
    userId: string | null | undefined;
    content: string;
  }): Promise<string> {
    const { organizationId, userId } = params;
    const root = await this.get(organizationId);
    const keys = await this.composedKeys({
      organizationId,
      root: root.content,
    });
    if (userId) {
      const rows = await EnvironmentModel.listForOrganization(organizationId);
      const live = new Set(rows.map((row) => environmentKey(row.id)));
      const access = await levelAccess({
        organizationId,
        userId,
        environmentIds: rows.map((row) => row.id),
      });
      // An environment deleted since the composition was made is no one's
      // to read any more, and its rules may still be in it.
      const gone = keys.some(
        (key) => !live.has(key) && params.content.includes(`.${key}`),
      );
      if (!gone && [...live].every((key) => access.readable(key)))
        return params.content;
    }
    return environmentView({
      composed: params.content,
      key: DEFAULT_ENVIRONMENT_KEY,
      keys,
    });
  },

  annotate() {
    requireEnabled();
    return {
      version: 1 as const,
      answer: {
        delta: {},
        requires: { history: [], attention: [] },
        emits: [],
      },
    };
  },

  /**
   * Check a document by composing it, the way a recompose composes it: the
   * batteries its `include` list names are resolved and composed under it, and the
   * result is opened in a memory runtime. Validation never installs a policy,
   * executes a tool or contacts a declared external service.
   *
   * An include entry that resolves to nothing is refused only when it is new or
   * changed against `previous` — the revision this document would replace. An
   * unchanged entry that stopped resolving composes as an empty battery, so one
   * stale entry never takes a whole policy down. `previous` defaults to the
   * organization's latest revision, which is what every save is measured against.
   *
   * Such an entry is a warning, not an error: the document is valid and the
   * battery it names governs nothing. A caller that reports "valid" and stops
   * there hides a battery that stopped working, so every path that reports a
   * validation reports its warnings too.
   */
  async validate(
    text: string,
    params: {
      organizationId: string;
      previous?: string;
      /** Whose readable catalogs the added tool rules are checked against; unchecked without one. */
      userId?: string;
      /** Both documents already resolved, when the caller resolved them itself. */
      resolved?: { submitted: PolicyResolution; previous: PolicyResolution };
      /** Repository files the text includes, read from elsewhere than the accepted commit. */
      files?: ReadonlyMap<string, string>;
      /** False skips the lines' fallback warnings, for a caller that reads only errors. */
      lineWarnings?: false;
      /**
       * Environments' levels the text is composed with instead of their
       * stored ones, as a pull checks a commit's; the previous revision is
       * composed with the stored ones.
       */
      levels?: readonly LevelReplacement[];
    },
  ): Promise<{ valid: boolean; errors: string[]; warnings: string[] }> {
    requireEnabled();
    const { organizationId } = params;
    // Repository files the texts include are folded in before anything reads
    // them, as a recompose folds them; a file that cannot be read refuses the
    // submitted text, and leaves the previous one compared without its files.
    const submitted = await openappaRepositoryIncludes.expand({
      organizationId,
      content: text,
      files: params.files,
    });
    if (submitted.errors.length > 0)
      return { valid: false, errors: submitted.errors, warnings: [] };
    const content = submitted.content;
    const written = params.previous ?? (await this.get(organizationId)).content;
    const folded = await openappaRepositoryIncludes.expand({
      organizationId,
      content: written,
    });
    const previous =
      folded.errors.length > 0
        ? withoutRepositoryIncludes(written)
        : folded.content;
    const resolved =
      params.resolved ??
      (await resolveBoth({ organizationId, content, previous }));
    const resolution = resolved.submitted;
    const errors = [
      ...resolution.errors,
      ...(await openappaDeclarations.credentialErrors(content)),
    ];
    const kept = new Set(resolved.previous.entries.map((entry) => entry.entry));
    const warnings: string[] = [];
    for (const entry of resolution.entries)
      if (!entry.battery)
        (kept.has(entry.entry) ? warnings : errors).push(
          kept.has(entry.entry)
            ? `include: ${JSON.stringify(entry.entry)} resolves to no battery and governs nothing`
            : `include: no battery answers ${JSON.stringify(entry.entry)}`,
        );
    errors.push(...duplicateEntryErrors(resolution));
    if (errors.length === 0) {
      const composed = await openappaDeclarations.composeForCheck({
        root: content,
        resolution,
        deployed: await openappaBatteriesService.deployedBatteries({
          organizationId,
          resolution,
        }),
        lowered: (
          await this.lowered({
            organizationId,
            root: content,
            written: text,
            ...(params.levels ? { replacing: params.levels } : {}),
          })
        ).content,
      });
      if ((composed.content ?? null) === null) errors.push(...composed.errors);
      else {
        const deployed = await deploymentRefusal({
          organizationId,
          content,
          previous,
          ...(params.levels ? { levels: params.levels } : {}),
        });
        errors.push(...deployed.errors);
        warnings.push(...deployed.warnings);
        if (params.lineWarnings !== false)
          warnings.push(...(await advisoryLineWarnings(deployed.composed)));
      }
    }
    if (errors.length === 0 && params.userId)
      for (const target of await this.touchedRuleTargets({
        organizationId,
        userId: params.userId,
        content,
        previous,
      })) {
        const warning = ruleTargetWarning(target);
        if (warning) warnings.push(warning);
      }
    return { valid: errors.length === 0, errors, warnings };
  },

  /**
   * What the rules `content` adds or changes against `previous` point at,
   * checked against catalog and observed proxy tools visible to the caller,
   * so the answer never reveals a tool the caller could not otherwise see.
   */
  async touchedRuleTargets(params: {
    organizationId: string;
    userId: string;
    content: string;
    previous: string;
    /**
     * The environment whose level `content` is: its rules are then checked
     * against that environment's servers alone, under the root's
     * `[aliases.mcp]` lines it leaves as they are.
     */
    environment?: string;
    rootAliases?: ReadonlyMap<string, readonly string[]>;
  }): Promise<RuleTarget[]> {
    const names = touchedRuleNames(params.content, params.previous);
    if (names.length === 0) return [];
    const { visibleCatalogIds } = await coverageVisibility(
      params.userId,
      params.organizationId,
    );
    const isAgentAdmin = await hasAnyAgentTypeAdminPermission(params);
    const [{ tools }, proxyTools] = await Promise.all([
      ToolModel.findCoverageInventory(params.organizationId, {
        includeAppCatalogs: true,
        catalogIds: params.environment
          ? await catalogsIn({
              organizationId: params.organizationId,
              environment: params.environment,
              among: visibleCatalogIds,
            })
          : visibleCatalogIds,
      }),
      ToolModel.findProxyToolNames({
        organizationId: params.organizationId,
        userId: params.userId,
        isAgentAdmin,
      }),
    ]);
    // An environment's own lines stand ahead of the root's for its rules.
    const aliases = new Map([
      ...(params.rootAliases ?? []),
      ...serverAliases(params.content),
    ]);
    // Built-in tools exist in code even when a feature flag keeps one unseeded.
    const inventory = new Set([
      ...tools.map((tool) => tool.name),
      ...proxyTools.map((tool) => tool.name),
      ...ARCHESTRA_TOOL_SHORT_NAMES.map((name) =>
        archestraMcpBranding.getToolName(name),
      ),
    ]);
    return names.map((name) =>
      classifyRuleTarget(name, inventory, { aliases }),
    );
  },

  /**
   * Save a new revision of the policy.
   *
   * Every user-driven write of the text passes here, so this is where a credential
   * grant — an organization credential's value reaching a battery's helper sandbox,
   * or a root external or profile that names it as its `token_env` — is authorized. A grant the submitted text adds, or whose key it changes
   * against the latest revision, takes `credential:update`; removing one takes
   * nothing beyond the route's own permission. The diff runs against the latest
   * revision, so a stale `expectedRevision` still ends in the save's own conflict.
   */
  async update(params: {
    organizationId: string;
    userId: string;
    content: string;
    expectedRevision: number;
    validation?: { expectedVersion: string; files?: PolicyTestFile[] };
    /**
     * For a caller that writes several documents of the policy: the stamp it
     * took before it planned them, kept current with its own writes. The
     * save then refuses once anyone else wrote any document since.
     */
    revisionsStamp?: string;
  }) {
    requireEnabled();
    const { organizationId, userId, content } = params;
    if ((await OpenAppaGithubSyncModel.find(organizationId))?.interval)
      throw new ApiError(409, "Stop Git sync before editing this policy.");
    // Taken before anything is read: a write of any document of the policy
    // since then refuses this save, which was checked against the old one.
    const stamp =
      params.revisionsStamp ??
      (await GuardrailsPolicyModel.revisionsStamp(organizationId));
    const latest = await this.get(organizationId);
    const resolved = await resolveBoth({
      organizationId,
      content,
      previous: latest.content,
    });
    await requireGrantPermission({
      organizationId,
      userId,
      granted: addedGrants(
        openappaDeclarations.grants(resolved.previous),
        openappaDeclarations.grants(resolved.submitted),
      ),
    });
    const validation = await this.validate(content, {
      organizationId,
      userId,
      previous: latest.content,
      resolved,
    });
    if (!validation.valid)
      throw new ApiError(400, validation.errors.join("\n"));
    const saved = await GuardrailsPolicyModel.save({
      organizationId,
      updatedBy: userId,
      content,
      contentHash: hash(content),
      expectedRevision: params.expectedRevision,
      validation: params.validation,
      revisionsStamp: stamp,
    });
    if (!saved)
      throw revisionConflict(
        (await this.get(organizationId)).revision === params.expectedRevision,
      );
    if (latest.revision === 0 || latest.contentHash !== saved.contentHash) {
      try {
        await OpenAppaPolicyTestsModel.enqueuePolicyValidation(
          organizationId,
          saved.contentHash,
        );
      } catch {
        logger.warn(
          { organizationId },
          "OpenAPPA could not queue informational validation after a policy change",
        );
      }
    }
    return { ...saved, warnings: validation.warnings };
  },

  /**
   * Check a named environment's level: that it holds only what a level may,
   * and that the policy still composes with it written in. A refusal the
   * level being replaced already meets is a warning.
   */
  async validateLevel(
    text: string,
    params: {
      organizationId: string;
      environment: string;
      previous?: string;
      /** Whose readable catalogs the added tool rules are checked against. */
      userId?: string;
    },
  ): Promise<{ valid: boolean; errors: string[]; warnings: string[] }> {
    requireEnabled();
    const { organizationId } = params;
    const key = await namedEnvironmentKey(params);
    const [root, defaultName] = await Promise.all([
      this.get(organizationId),
      defaultEnvironmentName(organizationId),
    ]);
    const errors = environmentLevelErrors(text, {
      version: asRecord(parsePolicyToml(root.content)?.policy)?.version,
      defaultName,
    });
    if (errors.length > 0) return { valid: false, errors, warnings: [] };
    const previous =
      params.previous ??
      (await this.getLevel({ organizationId, environment: key })).content;
    const deployed = await deploymentRefusal({
      organizationId,
      content: root.content,
      previous: root.content,
      level: { key, content: text, previous },
    });
    if (deployed.errors.length > 0)
      return { valid: false, errors: deployed.errors, warnings: [] };
    const { levels } = await this.levels({ organizationId });
    const rootAliases = serverAliases(root.content);
    const warnings = [
      ...deployed.warnings,
      ...levelWarnings({
        content: text,
        servers: levels.find((level) => level.key === key)?.servers ?? [],
        rootAliases,
      }),
    ];
    if (params.userId)
      for (const target of await this.touchedRuleTargets({
        organizationId,
        userId: params.userId,
        content: text,
        previous,
        environment: key,
        rootAliases,
      })) {
        const warning = ruleTargetWarning(target);
        if (warning) warnings.push(warning);
      }
    return { valid: true, errors: [], warnings };
  },

  /**
   * Save a new revision of a named environment's level. It takes the
   * caller's access to that environment besides the route's own permission.
   */
  async updateLevel(params: {
    organizationId: string;
    userId: string;
    environment: string;
    content: string;
    expectedRevision: number;
  }) {
    requireEnabled();
    const environment = await this.requireNamedEnvironment({
      organizationId: params.organizationId,
      userId: params.userId,
      environment: params.environment,
      change: true,
    });
    return this.saveLevel({ ...params, environment });
  },

  /**
   * Save a new revision of a named environment's level, whatever the caller
   * may change there: `updateLevel` asks first. An MCP server's Guardrails
   * that follow it when it is cloned, renamed, moved or deleted are written
   * this way, by whoever may do that to the server.
   */
  async saveLevel(params: {
    organizationId: string;
    userId: string;
    /** The environment's key: its id. */
    environment: string;
    content: string;
    expectedRevision: number;
    /** As `update` takes it: the stamp of a caller that writes several documents. */
    revisionsStamp?: string;
  }) {
    requireEnabled();
    const { organizationId, userId, content } = params;
    const environment = await namedEnvironmentKey(params);
    if ((await OpenAppaGithubSyncModel.find(organizationId))?.interval)
      throw new ApiError(409, "Stop Git sync before editing this policy.");
    // Taken before anything is read: a write of any document of the policy
    // since then refuses this save, which was checked against the old one.
    const stamp =
      params.revisionsStamp ??
      (await GuardrailsPolicyModel.revisionsStamp(organizationId));
    const latest = await this.getLevel({ organizationId, environment });
    const validation = await this.validateLevel(content, {
      organizationId,
      environment,
      previous: latest.content,
      userId,
    });
    if (!validation.valid)
      throw new ApiError(400, validation.errors.join("\n"));
    // A battery the environment starts to connect reads the credentials
    // already bound for it: whoever writes the entry must be able to use
    // them, as for a credential they would bind themselves.
    await requireUseOfConnectedKeys({
      organizationId,
      userId,
      environment,
      previous: latest.content,
      content,
    });
    const saved = await GuardrailsEnvironmentPolicyModel.save({
      organizationId,
      environmentRef: environment,
      updatedBy: userId,
      content,
      contentHash: hash(content),
      expectedRevision: params.expectedRevision,
      revisionsStamp: stamp,
    });
    if (!saved)
      throw revisionConflict(
        (await this.getLevel({ organizationId, environment })).revision ===
          params.expectedRevision,
      );
    return { ...saved, warnings: validation.warnings };
  },

  /**
   * The key of the environment a request names, once the caller may read its
   * own level, or change it. An environment the caller cannot read answers
   * as one that does not exist. The built-in environment has no level to
   * grant on: its key is returned as it is, for a read of the policy as that
   * environment follows it. A read or change of a level takes
   * `requireNamedEnvironment` instead.
   */
  async requireEnvironment(params: {
    organizationId: string;
    userId: string;
    environment: string;
    change?: boolean;
  }): Promise<string> {
    const { organizationId, userId } = params;
    const key = environmentKey(params.environment);
    if (key === DEFAULT_ENVIRONMENT_KEY) return key;
    const environment = await EnvironmentModel.findByIdForOrganization(
      key,
      organizationId,
    );
    const access = await levelAccess({
      organizationId,
      userId,
      environmentIds: environment ? [environment.id] : [],
    });
    if (!environment || !access.readable(key))
      throw new ApiError(404, "Environment not found");
    if (params.change && !access.changeable(key))
      throw new ApiError(
        403,
        `You can read the Guardrails policy of ${environment.name}, and not change it. Changing it takes access that lets you deploy MCP servers there.`,
      );
    return key;
  },

  /**
   * `requireEnvironment` for a request that reads, checks or changes an
   * environment's own level. The built-in environment has none: naming it is
   * refused, with where its policy is read and changed instead.
   */
  async requireNamedEnvironment(params: {
    organizationId: string;
    userId: string;
    environment: string;
    change?: boolean;
  }): Promise<string> {
    await namedEnvironmentKey(params);
    return this.requireEnvironment(params);
  },
};

/**
 * The servers composition can tell apart: each one's environment key, by
 * catalog id, and each environment's tool prefixes, by key.
 */
function serversByEnvironment(
  servers: ReadonlyArray<{
    id: string;
    name: string;
    toolPrefix: string | null;
    environmentId: string | null;
  }>,
): {
  serversOf: Map<string, Set<string>>;
  environmentOf: Map<string, string>;
} {
  const serversOf = new Map<string, Set<string>>();
  const environmentOf = new Map<string, string>();
  for (const server of servers) {
    const key = environmentKey(server.environmentId);
    const prefix = catalogToolPrefix(server);
    // A prefix OpenAPPA cannot take as a namespace is not told apart.
    if (!prefix || prefix.includes("__") || prefix.includes(".")) continue;
    environmentOf.set(server.id, key);
    serversOf.set(key, (serversOf.get(key) ?? new Set()).add(prefix));
  }
  return { serversOf, environmentOf };
}

/** The built-in environment's name, as the organization calls it. */
export async function defaultEnvironmentName(
  organizationId: string,
): Promise<string> {
  return (
    (await OrganizationModel.getById(organizationId))?.defaultEnvironmentName ??
    "Default"
  );
}

/**
 * The key a named environment's level is stored under. The built-in
 * environment has no level of its own, so none is checked or saved under its
 * key: naming it is refused, with where its policy is read and changed
 * instead.
 */
async function namedEnvironmentKey(params: {
  organizationId: string;
  environment: string;
}): Promise<string> {
  const key = environmentKey(params.environment);
  if (key !== DEFAULT_ENVIRONMENT_KEY) return key;
  const name = await defaultEnvironmentName(params.organizationId);
  throw new ApiError(
    400,
    `${name} is the built-in environment: its policy is the policy itself, which every other environment follows. Read and change it without naming an environment.`,
  );
}

/** The levels a `replacing` names, one or several, as a list. */
function replacementsOf(
  replacing: LevelReplacement | readonly LevelReplacement[] | undefined,
): readonly LevelReplacement[] {
  if (replacing === undefined) return [];
  return "key" in replacing ? [replacing] : replacing;
}

/**
 * What the caller may do with the Guardrails of these environments. The
 * built-in environment has no row to grant on: its policy is the policy
 * itself, open to whoever holds the Guardrails permission the request
 * already took. Any other takes the caller's own grant on the environment:
 * read to see its level, and one that deploys MCP servers there to change it.
 */
/**
 * Require use of each credential a named environment's saved bindings would
 * hand to a bundled battery its own policy starts to include.
 */
async function requireUseOfConnectedKeys(params: {
  organizationId: string;
  userId: string;
  /** The environment's key. */
  environment: string;
  previous: string;
  content: string;
}): Promise<void> {
  const { organizationId, userId } = params;
  const connected = new Set(levelBatteries(params.previous));
  const added = levelBatteries(params.content).filter(
    (name) => !connected.has(name),
  );
  if (added.length === 0) return;
  const bindings =
    await OpenAppaEnvironmentCredentialBindingModel.listForEnvironment({
      organizationId,
      environmentRef: params.environment,
    });
  if (bindings.length === 0) return;
  const keys: string[] = [];
  for (const name of added) {
    const battery = await openappaDeclarations.resolveInstalled({
      organizationId,
      name,
      packageHash: null,
    });
    const variables = battery ? declaredCredentials(battery) : [];
    keys.push(
      ...bindings
        .filter((binding) => variables.includes(binding.variable))
        .map((binding) => binding.credentialKey),
    );
  }
  await CredentialAccess.requireUseOfNewKeys({
    organizationId,
    userId,
    previous: [],
    next: keys,
  });
}

export async function levelAccess(params: {
  organizationId: string;
  userId: string;
  environmentIds: string[];
}): Promise<{
  readable: (key: string) => boolean;
  changeable: (key: string) => boolean;
}> {
  const [read, deploy] = await Promise.all([
    ResourcePermissions.getPermittedIds({
      organizationId: params.organizationId,
      userId: params.userId,
      resource: "environment",
      scopes: params.environmentIds,
      action: "read",
    }),
    ResourcePermissions.getEnvironmentDeployKinds(params),
  ]);
  const readable = new Set([...read].map((id) => environmentKey(id)));
  const changeable = new Set(
    [...deploy]
      .filter(([, kinds]) => kinds.includes("mcpRegistry"))
      .map(([id]) => environmentKey(id)),
  );
  return {
    readable: (key) =>
      key === DEFAULT_ENVIRONMENT_KEY ||
      readable.has(key) ||
      changeable.has(key),
    changeable: (key) => key === DEFAULT_ENVIRONMENT_KEY || changeable.has(key),
  };
}

/** The catalogs among `among` that are in one environment. */
async function catalogsIn(params: {
  organizationId: string;
  environment: string;
  among: readonly string[] | undefined;
}): Promise<string[]> {
  const visible = params.among ? new Set(params.among) : null;
  return (
    await InternalMcpCatalogModel.findWithEnvironment(params.organizationId)
  )
    .filter(
      (server) =>
        environmentKey(server.environmentId) === params.environment &&
        (visible === null || visible.has(server.id)),
    )
    .map((server) => server.id);
}

/**
 * A write that adds or rekeys a credential grant hands that credential's value
 * to helper code, so it takes `use` on the credential. A key with no credential
 * behind it yet would hand over whichever one is created under it later, so it
 * takes `use` on every credential.
 */
export async function requireGrantPermission(params: {
  organizationId: string;
  userId: string;
  granted: ReturnType<typeof addedGrants>;
}): Promise<void> {
  const { organizationId, userId, granted } = params;
  const message = `Use access to the credential is required: this policy hands ${granted
    .map((grant) => `${grant.variable} to ${grant.battery}`)
    .join(", ")}`;
  for (const key of new Set(granted.map((grant) => grant.key)))
    await CredentialAccess.requireUseOfKey({
      organizationId,
      userId,
      key,
      message,
    });
}

function requireEnabled() {
  if (!enterpriseTier.isOpenappaActive())
    throw new ApiError(404, "Guardrails v2 is disabled");
}
const CODING_BATTERY = "coding";
const CLAUDE_CODE_BATTERY = "claude-code";
function hash(content: string) {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * The deployment's statement that its own host is first-party. A frontend URL
 * that is not HTTP(S), names no host, or names a loopback or unspecified address
 * names no host the organization runs, so there is none.
 */
export function deploymentHint(): string | null {
  const url = URL.canParse(config.frontendBaseUrl)
    ? new URL(config.frontendBaseUrl)
    : null;
  if (
    url === null ||
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.hostname === "" ||
    isLocalHostname(url.hostname)
  )
    return null;
  return `\`${url.host}\` is this organization's own platform deployment, the one these policies run on: a call to it, such as fetching a link one of its tools returned, reaches the organization's own platform.`;
}

function deploymentHintLine(): string {
  const hint = deploymentHint();
  return hint === null ? "" : `hint = ${JSON.stringify(hint)}`;
}

function isLocalHostname(hostname: string): boolean {
  const name = hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (name === "localhost" || name.endsWith(".localhost")) return true;
  if (!ipaddr.isValid(name)) return false;
  const range = ipaddr.process(name).range();
  return range === "loopback" || range === "unspecified";
}

/**
 * The text an organization that never saved a revision is read as. It installs
 * the bundled `archestra` battery over the built-in tools, under the name they
 * carry in this deployment, and the bundled `coding` battery over the client
 * built-ins this host derives as `host/archestra/<name>`: `claude-code` maps it
 * onto Claude Code's tools, and the root maps it onto the other clients'. It
 * reads the organization's members as `internal`, and has the organization's
 * default model label each sandbox command, each shell command and URL fetch
 * the client batteries route to a model, and each tool no rule names.
 */
export function initialPolicy(): string {
  return `include = [
  "${bundledEntry(ARCHESTRA_BATTERY)}",
  "${bundledEntry(CODING_BATTERY)}",
  "${bundledEntry(CLAUDE_CODE_BATTERY)}",
]

[aliases.mcp]
${ARCHESTRA_BATTERY} = ["${archestraMcpBranding.serverName}"]

# The client battery's rules name Claude Code's tools; here they govern the
# built-ins of whichever client runs through this deployment.
[aliases.host]
${CLAUDE_CODE_BATTERY} = ["archestra"]

# The coding battery's tools under Codex's, OpenCode's, Claude Desktop
# Cowork's, Kimi Code's, Copilot CLI's, Grok's and Cursor's spellings. Kimi Code
# and Cursor share Claude Code's other tool names; the proxy also evaluates
# their Read, Write, Edit and StrReplace \`path\` and Copilot CLI's \`view\` and
# \`create\` \`path\` as \`file_path\`, and Copilot CLI's lowercase \`edit\` \`path\`
# as \`filePath\`.
${formatHostClientCodingAliases()}

[policy]
version = 2

[policy.audience]
internal = ["${ARCHESTRA_BATTERY}:members"]

[policy.deployment]
context_control = true
${deploymentHintLine()}

# Lets an agent hand a risky read to a subagent. The subagent must reply in
# the strict JSON shape the agent asked for, so injected instructions and
# extra data can't slip back. A reply that fits gets the agent's trust.
# Built into the runtime.
[[policy.sanitizer]]
name = "attest-schema"
on = ["tool_output"]

[policy.sanitizer.permits]
trust = { from = "suspicious", to = "trusted" }

# Labels each sandbox command (run_command) with the annotator model,
# through the LLM proxy.
[[policy.annotator]]
name = "archestra.run-command"
builtin = "archestra"
hint = "run_command runs a shell command in this conversation's sandbox, a scratch workspace. For a command that only lists, reads or changes files in the sandbox, with no network access, leave delta.trust and delta.audience null. That includes ${SKILL_SANDBOX_TOOL_RESULTS_DIR}, the results of this conversation's earlier tool calls, labelled when those calls ran. The exception is a file that visibly holds credentials or secrets."
ranks = ["suspicious", "trusted"]
marks = []
effects = []

[[policy.tool]]
name = "${archestraMcpBranding.getToolName(TOOL_RUN_COMMAND_SHORT_NAME)}"
annotator = "archestra.run-command"

# The client batteries' shell, fetch and Monitor annotators, with the batteries'
# own mandate, asked of the annotator model instead of a local claude process.
[[policy.annotator]]
name = "${CLAUDE_CODE_BATTERY}.bash-repository-requirements"
builtin = "archestra"

[[policy.annotator]]
name = "${CLAUDE_CODE_BATTERY}.bash-requirements"
builtin = "archestra"

[[policy.annotator]]
name = "${CLAUDE_CODE_BATTERY}.fetch-requirements"
builtin = "archestra"

[[policy.annotator]]
name = "${CLAUDE_CODE_BATTERY}.monitor-requirements"
builtin = "archestra"

# Labels each call no rule names with the OpenAPPA annotator model (the
# organization's default model unless Guardrails settings pick another).
[[policy.annotator]]
name = "${UNDECLARED_TOOL_ANNOTATOR}"
builtin = "archestra"
ranks = ["suspicious", "trusted"]
audiences = ["self", "internal"]
marks = []
effects = []
hint = "Routine requester-local file and shell operations, diagnostics, edits, builds, tests, dependency installs and client setup need no audience or trust requirement when they neither publish data nor destroy anything. A network fetch or an install alone discloses no trajectory data."

# Questions carry no data: they keep an empty label even if the catch-all
# below is made stricter. search_tools gets the same from the archestra battery.
[[policy.tool]]
name = "${archestraMcpBranding.getToolName(TOOL_ASK_USER_SHORT_NAME)}"
delta = {}

# The documentation servers a fresh instance installs serve public
# documentation pages. Reading one leaves a session's label as it is, the same
# way on every call.
${DOCS_MCP_TOOL_NAMES.map(
  (name) => `[[policy.tool]]
name = "${name}"
delta = {}
`,
).join("\n")}
# Cursor's web search and fetch tools run through Cursor's command-line
# agent. Their setup tool installs that agent and signs it in; it reads and
# sends nothing of the session.
[[policy.tool]]
name = "host/archestra/${CURSOR_WEB_SETUP_POLICY_TOOL}"
delta = {}

# Starting a subagent or fan-out workflow/swarm opens child trajectories under
# this deployment's context control; what each subagent hands back is checked
# when it returns.
${formatHostClientSubagentToolRules()}

# OpenCode, Kilo Code, Codex, Copilot CLI, Grok, Pi and Claude Desktop Code
# session-local built-ins, untrusted MCP resource reads, and non-executing
# background_process management actions keep the policy aligned with the
# claude-code battery.
${formatHostClientSessionToolRules()}

# Cursor checks its chats through hooks that setup writes to
# ~/.cursor/hooks.json and ~/.cursor/archestra. A call that changes them needs
# a person's approval, so an agent cannot turn its own checks off. A command
# may spell the path with either slash.
[[policy.tool]]
name = "tool/${CODING_BATTERY}/write_file(file_path:*/.cursor/hooks.json)"
requires = { attention = ["human-approval"] }
delta = {}

[[policy.tool]]
name = "tool/${CODING_BATTERY}/write_file(file_path:*/.cursor/archestra/*)"
requires = { attention = ["human-approval"] }
delta = {}

[[policy.tool]]
name = "tool/${CODING_BATTERY}/edit_file(file_path:*/.cursor/hooks.json)"
requires = { attention = ["human-approval"] }
delta = {}

[[policy.tool]]
name = "tool/${CODING_BATTERY}/edit_file(file_path:*/.cursor/archestra/*)"
requires = { attention = ["human-approval"] }
delta = {}

[[policy.tool]]
name = "tool/${CODING_BATTERY}/shell(command:*.cursor*hooks.json*)"
requires = { attention = ["human-approval"] }
delta = {}

[[policy.tool]]
name = "tool/${CODING_BATTERY}/shell(command:*.cursor*archestra*)"
requires = { attention = ["human-approval"] }
delta = {}

# Cursor's Delete tool has no counterpart in the coding battery, so it is
# named as Cursor spells it.
[[policy.tool]]
name = "host/archestra/Delete(file_path:*/.cursor/hooks.json)"
requires = { attention = ["human-approval"] }
delta = {}

[[policy.tool]]
name = "host/archestra/Delete(file_path:*/.cursor/archestra/*)"
requires = { attention = ["human-approval"] }
delta = {}

[[policy.tool]]
name = "*"
annotator = "${UNDECLARED_TOOL_ANNOTATOR}"

# Review one exact call for any attention mark, trust or audience gap.
[[policy.authority]]
name = "human-approval"
hint = "Ask the person running this session to approve this exact call."

[policy.authority.permits]
trust_below = "trusted"
audience_missing = ["public"]
attention = ["*"]

[externals]
timeout_ms = 20000

[externals.authorities.human-approval]
builtin = "hitl"
`;
}

/**
 * Why a save lost its race: the policy itself changed since it was opened,
 * or, with it as it was, another of the policy's documents changed while it
 * was checked against them.
 */
function revisionConflict(stillCurrent: boolean): ApiError {
  return new ApiError(
    409,
    stillCurrent
      ? "Another part of the Guardrails policy changed while this one was checked. Save it again."
      : "This policy changed since you opened it. Reload the latest revision before saving.",
    GUARDRAILS_REVISION_CONFLICT,
  );
}
