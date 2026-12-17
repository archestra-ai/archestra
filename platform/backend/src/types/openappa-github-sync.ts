import { createSelectSchema } from "drizzle-zod";
import { z } from "zod";
import { openappaGithubSyncTable } from "@/database/schemas/openappa-github-sync";
import { GitProviderSchema } from "./git-host";
import { PolicyTestDirectorySchema } from "./openappa-policy-tests";

export const AppaSyncIntervalSchema = z.enum(["5m", "15m", "1h", "1d"]);
export type AppaSyncInterval = z.infer<typeof AppaSyncIntervalSchema>;

const AppaGithubRefSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[^\p{Cc}\s~^:?*[\\]+$/u, "Use a branch, tag, or commit")
  .nullable()
  .default(null);

const AppaPolicyPathSchema = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine(
    (path) =>
      path.endsWith(".toml") &&
      !path.includes("\\") &&
      !/\p{Cc}/u.test(path) &&
      path
        .split("/")
        .every((part) => part !== "" && part !== "." && part !== ".."),
    "Use a repository-relative .toml file path",
  );

/**
 * The self-service folder: beside the policy file, one rules file per MCP
 * server. Outside `batteries/`, no `.` or `..` segment, no `*`, no slash at
 * either end.
 */
export const SelfServiceDirectorySchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(
    /^(?!batteries(?:\/|$))[A-Za-z0-9_-][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*$/,
    "Use a folder beside the policy file, such as mcp or rules/servers",
  );

export const AppaGithubSourceSchema = z
  .object({
    repo: z
      .string()
      .trim()
      .regex(
        /^[a-zA-Z0-9][a-zA-Z0-9_.-]*(\/[a-zA-Z0-9_.-]+)+$/,
        "Use owner/repository, or group/project on GitLab",
      )
      .max(400),
    ref: AppaGithubRefSchema,
    path: AppaPolicyPathSchema,
    interval: AppaSyncIntervalSchema,
    validationDirectory: z
      .union([z.literal(""), PolicyTestDirectorySchema])
      .optional(),
    githubPatId: z.string().uuid().nullable().default(null),
    githubAppConfigId: z.string().uuid().nullable().default(null),
    /** A GitLab access token in place of a GitHub credential. */
    gitlabTokenId: z.string().uuid().nullable().default(null),
    /**
     * Let each MCP server's editors change its own rules through pull
     * requests: the policy check, and the branch ruleset an administrator
     * imports to require it. GitHub App sources
     * only; ARCHESTRA_OPENAPPA_SELF_SERVICE, while set, wins over it.
     */
    selfService: z.boolean().default(false),
    /** Where each server's rules file lives, beside the policy file. */
    selfServiceDirectory: SelfServiceDirectorySchema.default("mcp"),
    /**
     * Merge each pull request Archestra opens for a policy change (the APPA
     * Keeper's, Settings', and each server's self-served rules) once its
     * checks pass. GitHub App sources only, with self-service or without;
     * ARCHESTRA_OPENAPPA_SELF_SERVICE_AUTO_MERGE, while set, wins over it.
     */
    selfServiceAutoMerge: z.boolean().default(false),
  })
  .strict()
  .refine(
    (source) =>
      [
        source.githubPatId,
        source.githubAppConfigId,
        source.gitlabTokenId,
      ].filter(Boolean).length <= 1,
    "Choose only one credential",
  )
  .refine(
    (source) => !!source.gitlabTokenId || source.repo.split("/").length === 2,
    "GitHub repositories are owner/repository",
  );
export type AppaGithubSource = z.infer<typeof AppaGithubSourceSchema>;
export const CreateAppaGithubRepositorySchema = z
  .object({
    /** GitHub account, or GitLab group path ("" for the token owner's namespace). */
    owner: z
      .string()
      .regex(/^([a-zA-Z0-9][a-zA-Z0-9_.-]*(\/[a-zA-Z0-9_.-]+)*)?$/)
      .max(255),
    name: z
      .string()
      .regex(/^[a-zA-Z0-9_.-]+$/)
      .max(100),
    /** Exactly one of a GitHub App or a GitLab token. */
    githubAppConfigId: z.string().uuid().optional(),
    gitlabTokenId: z.string().uuid().optional(),
    interval: AppaSyncIntervalSchema,
    /**
     * Use a repository the admin already has: an unchanged template copy is
     * seeded with the current policy; one holding appa.toml becomes the source.
     */
    existing: z.boolean().optional(),
    /** Where an existing repository keeps its policy; defaults to appa.toml on the default branch. */
    ref: AppaGithubRefSchema.optional(),
    path: AppaPolicyPathSchema.optional(),
    /** Where validations live; defaults to the template's traces/. */
    validationDirectory: PolicyTestDirectorySchema.optional(),
    /** Switch a running sync to this repository; the edit flow sends it. */
    replace: z.boolean().optional(),
    /** Let each server's editors change its own rules; GitHub App sources only. */
    selfService: z.boolean().optional(),
    /** Where each server's rules file lives, beside the policy file; mcp unless set. */
    selfServiceDirectory: SelfServiceDirectorySchema.optional(),
    /** Merge each policy pull request Archestra opens once its checks pass; GitHub App sources only, off unless set. */
    selfServiceAutoMerge: z.boolean().optional(),
  })
  .strict()
  .refine(
    (body) => !body.githubAppConfigId !== !body.gitlabTokenId,
    "Choose a GitHub App or a GitLab token",
  );
const AppaGithubSyncSchema = createSelectSchema(openappaGithubSyncTable, {
  interval: z.union([AppaSyncIntervalSchema, z.null()]),
}).omit({ content: true });
/**
 * How the policy repository protects its server rules files: the branch
 * ruleset an administrator imports, which makes the policy check the gate.
 * Null while self-service is off, or without a connected GitHub App source.
 */
/**
 * The GitHub App's grants against what self-service needs, with where to
 * change them: the App's permissions page, and the installation that accepts
 * a change.
 */
export const AppaGithubAppGrantsSchema = z.object({
  /** The App's name on GitHub, and its page there. */
  name: z.string(),
  url: z.string().nullable(),
  settingsUrl: z.string(),
  installationUrl: z.string().nullable(),
  /**
   * False when the App's installation does not include the policy
   * repository: GitHub then refuses every permission, and the fix is adding
   * the repository to the installation, not granting more.
   */
  repositoryAccess: z.boolean(),
  permissions: z.array(
    z.object({
      name: z.enum(["contents", "pull_requests", "checks", "workflows"]),
      granted: z.boolean(),
    }),
  ),
});

/**
 * The grants, each with whether the App's settings ask for it now. Asked
 * for and not granted: the installation has still to accept the change.
 * `requested` is absent when the settings were not read.
 */
export const AppaGithubAppPermissionsSchema = AppaGithubAppGrantsSchema.extend({
  permissions: z.array(
    AppaGithubAppGrantsSchema.shape.permissions.element.extend({
      requested: z.boolean().optional(),
    }),
  ),
});
export type AppaGithubAppPermissions = z.infer<
  typeof AppaGithubAppPermissionsSchema
>;

/**
 * The branch ruleset an administrator imports on the policy repository, as
 * GitHub's "Import a ruleset" takes it: one rule, the policy check required
 * from the GitHub App that posts it.
 */
export const AppaBranchRulesetSchema = z.object({
  name: z.string(),
  target: z.literal("branch"),
  /** As GitHub's export writes them, so the import takes the file as is. */
  source_type: z.literal("Repository").optional(),
  source: z.string().optional(),
  enforcement: z.literal("active"),
  conditions: z.object({
    ref_name: z.object({
      include: z.array(z.string()),
      exclude: z.array(z.string()),
    }),
  }),
  bypass_actors: z.array(z.unknown()),
  rules: z.array(
    z.object({
      type: z.string(),
      parameters: z.record(z.string(), z.unknown()).optional(),
    }),
  ),
});

/** `fresh=true` reads GitHub now, past the minute the last read is kept. */
export const AppaRepositoryProtectionQuerySchema = z.object({
  fresh: z.enum(["true", "false"]).optional(),
});

export const AppaRepositoryProtectionSchema = z
  .object({
    /** The name of the policy check, and of the ruleset that requires it. */
    checkName: z.string(),
    /** The GitHub App's grants against what the feature needs, and where to change them. */
    app: AppaGithubAppGrantsSchema.optional(),
    /**
     * Whether a rule on the synced branch requires the policy check, as
     * GitHub evaluates the branch. Archestra reads the rules and writes
     * none: `missing` and `incomplete` come with the ruleset to import and
     * the repository's Rulesets page, where an administrator imports it.
     */
    branchRules: z.object({
      state: z.enum([
        "active",
        "incomplete",
        "missing",
        "needs_permission",
        "unavailable",
        "error",
      ]),
      /** The ruleset that requires the check, on its host. */
      url: z.string().optional(),
      detail: z.string().optional(),
      /** A rule requires the check while the GitHub App cannot post it. */
      checkRule: z.enum(["unposted"]).optional(),
      /** The repository's Rulesets page, where a ruleset is imported or edited. */
      settingsUrl: z.string().optional(),
      /** The ruleset to import, while no rule requires the check as it should. */
      ruleset: AppaBranchRulesetSchema.optional(),
    }),
    /**
     * Whether the policy file includes the self-service folder, which is
     * what makes the servers' files apply: `included`, or `pull_open` while
     * the pull request that adds the line waits, or `missing`; `unknown`
     * while the repository cannot be read.
     */
    include: z.object({
      folder: z.string(),
      state: z.enum(["included", "pull_open", "missing", "unknown"]),
      pull: z.object({ number: z.number().int(), url: z.string() }).optional(),
    }),
  })
  .nullable();

export const SelfServiceChoiceSchema = z.enum(["enabled", "disabled"]);
/**
 * Whether each MCP server's editors change its own rules through pull
 * requests, and what decides it.
 */
export const AppaSelfServiceSchema = z.object({
  /** In force: the environment variable while one is set, else the saved setting. */
  enabled: z.boolean(),
  /** The setting saved with the Git sync source. */
  setting: z.boolean(),
  /** The folder beside the policy file that holds each server's rules file. */
  directory: z.string(),
  /** The environment variable that sets it, while one does, with its value. */
  environment: z
    .object({ variable: z.string(), value: SelfServiceChoiceSchema })
    .optional(),
  /**
   * Off, a branch rule that still requires the policy check: Archestra
   * keeps posting the check, and a move or a stop waits until the
   * administrator removes the rule.
   */
  leftoverRule: z
    .object({ checkName: z.string(), url: z.string().nullable() })
    .optional(),
});
/**
 * Whether the GitHub App merges each pull request Archestra opens for a
 * policy change once its checks pass, and what decides it.
 */
const AppaAutoMergeSchema = z.object({
  /** In force: the environment variable while one is set, else the saved setting. */
  enabled: z.boolean(),
  /** The setting saved with the Git sync source. */
  setting: z.boolean(),
  /** The environment variable that sets it, while one does, with its value. */
  environment: z
    .object({ variable: z.string(), value: SelfServiceChoiceSchema })
    .optional(),
});
/**
 * The files Archestra keeps beside the policy in its repository, from the
 * bundled template: the validation workflow, the Dependabot configuration and
 * the READMEs. Read at the accepted commit on each sync; what differs from the
 * template is proposed as a pull request (a merge request on GitLab).
 */
export const AppaTemplateFilesSchema = z.object({
  /** The template commit the bundled files come from. */
  templateCommit: z.string(),
  /**
   * `current`: every file matches the template. `pull_open`: the pull request
   * that updates them waits; `withheld` names the files it leaves out for a
   * permission the GitHub App lacks. `needs_permission`: only such files
   * differ, so no pull request can open. `not_applicable`: the policy lives
   * elsewhere than the template's layout, so its files are not compared.
   * `unavailable`: the files could not be read or proposed for now; `detail`
   * says why.
   */
  state: z.enum([
    "current",
    "pull_open",
    "needs_permission",
    "not_applicable",
    "unavailable",
  ]),
  /** The files that differ from the template, as repository paths. */
  paths: z.array(z.string()),
  /** Of `paths`, the workflow files the pull request leaves out until the App may write workflows. */
  withheld: z.array(z.string()).optional(),
  pull: z.object({ number: z.number().int(), url: z.string() }).optional(),
  detail: z.string().optional(),
  checkedAt: z.string(),
});
export type AppaTemplateFiles = z.infer<typeof AppaTemplateFilesSchema>;

/**
 * The environments' folders under `environments/` beside the policy, as the
 * last look found them: one per environment, Default included, named for
 * it, with a manifest that names it by its id, and each deleted one's marked
 * deleted. When an environment is created, renamed or deleted in Archestra,
 * the change is proposed as a pull request (a merge request on GitLab).
 */
export const AppaEnvironmentFoldersSchema = z.object({
  /**
   * `current`: the folders match the environments in Archestra.
   * `pull_open`: the pull request that brings them in line waits.
   * `unavailable`: the folders could not be read or proposed for now;
   * `detail` says why.
   */
  state: z.enum(["current", "pull_open", "unavailable"]),
  /** What the pull request changes, one line each. */
  changes: z.array(z.string()),
  pull: z.object({ number: z.number().int(), url: z.string() }).optional(),
  /**
   * Whether Archestra merges the pull request once its check passes: a
   * GitHub App source's only. Someone merges any other.
   */
  autoMerge: z.boolean(),
  /** Why a pull request Archestra merges itself has not merged, when something keeps it. */
  mergeHeld: z.string().optional(),
  detail: z.string().optional(),
  checkedAt: z.string(),
});
export type AppaEnvironmentFolders = z.infer<
  typeof AppaEnvironmentFoldersSchema
>;

/**
 * The move of the MCP servers' rules files beside the root policy into the
 * environments' folders, as the last look after a pull found it. Archestra
 * proposes it as one pull request, which the App merges once its checks pass
 * when auto-merge is on, and people review and merge otherwise; once someone
 * closes it without merging, it is not proposed again.
 */
export const AppaEnvironmentsMoveSchema = z.object({
  /**
   * `current`: nothing is left to move, or what is left cannot move.
   * `pull_open`: the pull request waits. `declined`: someone closed it
   * without merging. `unavailable`: the repository could not be read or
   * written now; `detail` says why.
   */
  state: z.enum(["current", "pull_open", "declined", "unavailable"]),
  /** The root's server files the move copies, with the environments they go to and whether they leave. */
  moved: z.array(
    z.object({
      path: z.string(),
      to: z.array(z.string()),
      removed: z.boolean(),
    }),
  ),
  /** The root's server files that stay, each with why, in plain words. */
  kept: z.array(z.object({ path: z.string(), reasons: z.array(z.string()) })),
  pull: z.object({ number: z.number().int(), url: z.string() }).optional(),
  /**
   * Whether Archestra merges the pull request once its checks pass: while
   * auto-merge is on. Someone merges it otherwise.
   */
  autoMerge: z.boolean().optional(),
  /** Why a pull request Archestra merges itself has not merged, when something keeps it. */
  mergeHeld: z.string().optional(),
  detail: z.string().optional(),
  checkedAt: z.string(),
});
export type AppaEnvironmentsMove = z.infer<typeof AppaEnvironmentsMoveSchema>;

/**
 * The policy check Archestra posts on the repository's pull requests, whether
 * the credential may post it, and the ruleset that requires it when
 * self-service is on.
 */
export const AppaPolicyCheckSchema = z.object({
  name: z.string(),
  /**
   * `posted`: the check goes on every pull request. `refused`: the credential
   * was refused for it, and `detail` says what to grant. `none`: the source has
   * no credential that posts checks (a token, a public read, or GitLab).
   */
  state: z.enum(["posted", "refused", "none"]),
  detail: z.string().optional(),
});
export type AppaPolicyCheck = z.infer<typeof AppaPolicyCheckSchema>;

export const AppaGithubSyncStatusSchema = z.object({
  enabled: z.boolean(),
  source: AppaGithubSyncSchema.nullable(),
  selfService: AppaSelfServiceSchema,
  /** Auto-merge of the policy pull requests Archestra opens; GitHub App sources only. */
  autoMerge: AppaAutoMergeSchema,
  hasPolicy: z.boolean(),
  validationDirectory: z.string(),
  /** Web origin of the source's host, e.g. https://github.com, for links. */
  githubWebUrl: z.string(),
  /** Which host the source lives on; links and wording follow it. */
  provider: GitProviderSchema,
  /** The template files beside the policy, as the last sync found them; absent before the first sync. */
  templateFiles: AppaTemplateFilesSchema.optional(),
  /** The environments' folders in the repository, as the last look found them; absent before the first. */
  environmentFolders: AppaEnvironmentFoldersSchema.optional(),
  /** The move of the root's server files into the environments' folders, as the last look found it; absent before the first. */
  environmentsMove: AppaEnvironmentsMoveSchema.optional(),
  /**
   * The other pull requests Archestra merges by itself that something keeps
   * from merging, such as the one that carries a moved server's Guardrails
   * rules: each by its number, with why it has not merged.
   */
  heldMerges: z
    .array(z.object({ number: z.number().int(), reason: z.string() }))
    .optional(),
  /** The policy check on the repository's pull requests; absent without a connected source. */
  check: AppaPolicyCheckSchema.optional(),
});
export const AppaGithubSyncActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("sync") }).strict(),
  z.object({ action: z.literal("disconnect") }).strict(),
  z
    .object({ action: z.literal("schedule"), interval: AppaSyncIntervalSchema })
    .strict(),
  /** Turn self-service on or off; refused while the environment variable sets it. */
  z
    .object({
      action: z.literal("self_service"),
      enabled: z.boolean(),
      /** The self-service folder to use when turning on; the saved one unless set. */
      directory: SelfServiceDirectorySchema.optional(),
    })
    .strict(),
  /**
   * Turn auto-merge of the policy pull requests Archestra opens on or off;
   * refused while the environment variable sets it, and without a GitHub
   * App source that syncs.
   */
  z
    .object({
      action: z.literal("self_service_auto_merge"),
      enabled: z.boolean(),
    })
    .strict(),
  /**
   * Open the pull request that adds the self-service folder's include to the
   * policy file, in the caller's name, when the file lacks it and none waits.
   */
  z.object({ action: z.literal("include_servers") }).strict(),
]);
/** Whether the caller's organization lets server editors change their own rules now. */
export const AppaSelfServiceAvailabilitySchema = z.object({
  enabled: z.boolean(),
  /**
   * The environments, by id, whose MCP servers' rules the caller's own grants
   * keep them out of: nothing offers them those servers' rules.
   */
  closedEnvironments: z.array(z.string()),
});

/**
 * The servers' rules files a member may open on the Policy page without a
 * Guardrails permission.
 */
export const ServerRulesFilesSchema = z.object({
  files: z.array(
    z.object({
      /** The file's include path, such as `mcp/payments_api.toml`. */
      path: z.string(),
      /** The MCP servers it governs that the member may open. */
      servers: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          /** The server's environment; null is the Default environment. */
          environmentId: z.string().nullable(),
        }),
      ),
      /** Whether the member may change it from the MCP registry. */
      canEdit: z.boolean(),
    }),
  ),
});

const CarryOverPullRequestSchema = z.object({
  number: z.number().int(),
  url: z.string(),
});

/**
 * What became of an MCP server's Guardrails when it was cloned or renamed,
 * or deleted or restored: `applied` once the clone or the new name carries
 * them, or they are deleted or back (in the policy at once, or through
 * a pull request on the policy repository that merged and synced), `pending`
 * while that pull request is still merging or syncing, `failed` with why
 * nothing changed. `note` names a part left behind.
 */
export const CarriedGuardrailsSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("applied"),
    pullRequest: CarryOverPullRequestSchema.optional(),
    note: z.string().optional(),
  }),
  z.object({
    state: z.literal("pending"),
    pullRequest: CarryOverPullRequestSchema,
    reason: z.string().optional(),
    note: z.string().optional(),
  }),
  z.object({ state: z.literal("failed"), reason: z.string() }),
]);
export type CarriedGuardrails = z.infer<typeof CarriedGuardrailsSchema>;

/** One policy text a move of a server's Guardrails rules writes, before and after. */
const ServerRulesMoveDocumentSchema = z.object({
  /** The file in the policy repository, or the policy it is without Git sync. */
  path: z.string(),
  change: z.enum(["added", "changed", "removed"]),
  before: z.string(),
  after: z.string(),
  /** The change as a unified diff, with the lines around each part of it. */
  diff: z.string(),
  /**
   * What the text is: an environment's policy, the rules file of the MCP
   * server beside it, which its editors change through self-service, or the
   * manifest of an environment's new folder.
   */
  kind: z.enum(["policy", "server_rules", "manifest"]),
  /** The environment it is of, by name. */
  environment: z.string(),
  /**
   * `before` and `after` hold only the rules written for the server's tools:
   * the caller may not read the rest of this policy.
   */
  partial: z.boolean().optional(),
});

/**
 * One battery the environment a moved server leaves connects for itself and
 * binds to the server: what reads its lookups where the server goes.
 */
export const MovedBatterySchema = z.object({
  battery: z.string(),
  /** The credentials bound for it in the environment the server leaves, by key. */
  credentials: z.array(z.string()),
  /**
   * What the environment it goes to has for the battery: a connection of
   * its own (`own`), the organization's, which it follows (`organization`),
   * or none, where the battery's rules apply without a credential until one
   * is bound there.
   */
  target: z.enum(["own", "organization", "none"]),
  /** The credentials that connection reads, by key. */
  targetCredentials: z.array(z.string()),
  /**
   * Whether the caller may bring the credentials along
   * (`batteriesOnMove: "bring"`): the environment it goes to has no
   * connection of its own yet, and the caller may change that environment's
   * policy and use each credential.
   */
  canBring: z.boolean(),
});
export type MovedBattery = z.infer<typeof MovedBatterySchema>;

/**
 * What renaming an MCP server, or moving it to another environment, does
 * with its Guardrails rules, before the change is made: nothing (`none`),
 * the texts it writes (`moves`), the texts either answer writes where the
 * policy a move goes to already holds rules for its name (`choice`), or why
 * it is refused.
 */
export const ServerRulesMovePreviewSchema = z.object({
  /** The environments it leaves and goes to, by name. */
  from: z.string(),
  to: z.string(),
  /** How the rules get there: saved in the policy, or through a pull request. */
  delivery: z.enum(["policy", "pull_request"]),
  outcome: z.enum(["none", "moves", "choice", "refused"]),
  /** Why it is refused, or what the choice is about. */
  reason: z.string().optional(),
  /** Refused for the new name: the form shows the reason on the Name field. */
  nameConflict: z.boolean().optional(),
  /** With `none`: the server has rules of its own where it is, and they stay there. */
  rulesStay: z.boolean().optional(),
  documents: z.array(ServerRulesMoveDocumentSchema).optional(),
  choices: z
    .object({
      replace: z.array(ServerRulesMoveDocumentSchema),
      keep: z.array(ServerRulesMoveDocumentSchema),
    })
    .optional(),
  /**
   * For a move: the batteries the environment it leaves connects for itself
   * and binds to the server. A move never copies or replaces a credential
   * unless it is asked to bring one along.
   */
  batteries: z.array(MovedBatterySchema).optional(),
});
export type ServerRulesMovePreview = z.infer<
  typeof ServerRulesMovePreviewSchema
>;

/**
 * What creating an environment, or renaming one, writes in the Git sync
 * policy repository, before it is saved: `moves` with the pull request's
 * changes, one line each, and its files before and after (none for someone
 * who may not read the policy); `none` when nothing changes there.
 */
export const EnvironmentFoldersPreviewSchema = z.object({
  delivery: z.enum(["policy", "pull_request"]),
  outcome: z.enum(["none", "moves"]),
  changes: z.array(z.string()),
  documents: z.array(ServerRulesMoveDocumentSchema),
});
export type EnvironmentFoldersPreview = z.infer<
  typeof EnvironmentFoldersPreviewSchema
>;

/**
 * How far the pull request that carries a moved, renamed or cloned server's
 * Guardrails rules, or deletes a deleted one's, has come: `opened` while it waits for its checks and its merge, `merged`
 * until Git sync has applied it, `applied`, or `closed` without a merge.
 */
export const ServerRulesMoveProgressSchema = z.object({
  state: z.enum(["opened", "merged", "applied", "closed"]),
  pullRequest: z.object({ number: z.number().int(), url: z.string() }),
  /** Why it has not merged by itself, when something keeps it. */
  held: z.string().optional(),
  /** What keeps Git sync from applying the merge. */
  syncError: z.string().optional(),
  /**
   * What the pull request carries the rules for, for a page that shows its
   * progress again: a move between environments, by their names; a rename,
   * by the server's old name and new one; a clone, by its source's name
   * and its own; or a deletion, by the server's name and its environment's.
   */
  change: z
    .object({
      kind: z.enum(["move", "rename", "clone", "delete"]),
      from: z.string(),
      to: z.string(),
    })
    .optional(),
});
export type ServerRulesMoveProgress = z.infer<
  typeof ServerRulesMoveProgressSchema
>;

/**
 * The pull requests that delete deleted servers' Guardrails rules, still
 * on their way: each by the deleted server's id.
 */
export const ServerRulesDeletionsSchema = z.array(
  z.object({
    catalogId: z.string().uuid(),
    progress: ServerRulesMoveProgressSchema,
  }),
);

/**
 * Whether a clone of the server carries Guardrails over, and how: in the
 * policy itself, or through a pull request on the policy repository.
 */
export const ServerRulesCarryOverSchema = z.object({
  carried: z.boolean(),
  delivery: z.enum(["policy", "pull_request"]),
});
