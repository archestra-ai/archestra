import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { userHasPermission } from "@/auth";
import { enterpriseTier } from "@/enterprise-tier";
import { LRUCacheManager } from "@/in-memory-lru-cache";
import logger from "@/logging";
import OpenAppaGithubSyncModel from "@/models/openappa-github-sync";
import OpenAppaPolicyTestsModel from "@/models/openappa-policy-tests";
import { memberRosters, openappaBatteriesService } from "@/openappa/batteries";
import { compositionView } from "@/openappa/composition-view";
import { openappaDeclarations } from "@/openappa/declarations";
import {
  type DraftHelperSource,
  withDraftHelperSources,
} from "@/openappa/draft-helper-sources";
import {
  ENVIRONMENTS_FOLDER,
  ENVIRONMENT_VALIDATIONS_FOLDER,
  resolveEnvironmentFolders,
} from "@/openappa/environment-folders";
import {
  boundIdentities,
  type ComposedNames,
  composedNames,
  plainToolNames,
} from "@/openappa/environment-identities";
import {
  DEFAULT_ENVIRONMENT_KEY,
  environmentKey,
} from "@/openappa/environment-key";
import {
  OpenappaCredentialError,
  runtimeFailureCode,
} from "@/openappa/failure";
import {
  githubPolicyTestVersion,
  policyTestFilesHash,
} from "@/openappa/policy-test-hashes";
import { withOpenappaReplayOwner } from "@/openappa/replay-owner";
import {
  environmentCalls,
  localValidationFolder,
  validationPlace,
} from "@/openappa/validation-environments";
import {
  defaultEnvironmentName,
  guardrailsPolicyService,
  levelAccess,
} from "@/services/guardrails-policy";
import {
  openappaRepositoryIncludes,
  repositoryPath,
} from "@/services/openappa-github-access";
import {
  liveEnvironmentNames,
  loadAppaGithubPolicyTests,
} from "@/services/openappa-github-sync";
import { ApiError } from "@/types";
import {
  type PolicyTestCollection,
  type PolicyTestFile,
  PolicyTestFileSchema,
  PolicyTestFilesSchema,
  PolicyTestInspectionSchema,
  PolicyTestResultSchema,
  type PolicyTestRunResult,
  PolicyTestRunResultSchema,
} from "@/types/openappa-policy-tests";

/** One step of a validation run's progress, as replay works through its files. */
export type PolicyTestProgressEvent =
  | { phase: "file_started"; path: string }
  | {
      phase: "file_finished";
      file: Omit<PolicyTestRunResult["files"][number], "contentHash">;
    };

// The native replay's own limits: a 1 MiB root composes with its batteries, and
// the request also carries the scenario files.
const REPLAY_POLICY_MAX_BYTES = 2 * 1024 * 1024;
const REPLAY_REQUEST_MAX_BYTES = 4 * 1024 * 1024;
// One replay takes at most 32 files, which is all a suite holds, of at most
// 256 KiB each, 1 MiB together.
const REPLAY_FILE_MAX_BYTES = 256 * 1024;
const REPLAY_FILES_MAX_BYTES = 1024 * 1024;

const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
function enabled() {
  if (!enterpriseTier.isOpenappaActive())
    throw new ApiError(409, "Enable OpenAPPA before using policy validation");
}
export async function inspectOpenAppaPolicyTests(files: PolicyTestFile[]) {
  enabled();
  const native = await import("@archestra/openappa-rs");
  return PolicyTestInspectionSchema.parse(
    JSON.parse(
      await native.inspectOpenappaPolicyTests(JSON.stringify({ files })),
    ),
  );
}
export async function getOpenAppaPolicyTests(
  organizationId: string,
  userId: string,
): Promise<PolicyTestCollection> {
  return loadPolicyTestCollection(organizationId, userId);
}
/**
 * The collection as a caller reads it. Someone who may read the Guardrails
 * policy and not change it sees an environment's validations only where
 * they may read that environment's policy. Whoever may change the policy
 * sees all of them: saving replaces the whole collection, so every file has
 * to be in what they read.
 */
export async function readableOpenAppaPolicyTests(
  organizationId: string,
  userId: string,
): Promise<PolicyTestCollection> {
  const collection = await getOpenAppaPolicyTests(organizationId, userId);
  const named = collection.environments.flatMap(({ environment }) =>
    environment === DEFAULT_ENVIRONMENT_KEY ? [] : [environment],
  );
  if (
    named.length === 0 ||
    (await userHasPermission(
      userId,
      organizationId,
      "guardrailsPolicy",
      "update",
    ))
  )
    return collection;
  const access = await levelAccess({
    organizationId,
    userId,
    environmentIds: named,
  });
  const hidden = new Set(named.filter((key) => !access.readable(key)));
  if (hidden.size === 0) return collection;
  const paths = new Set(
    collection.runsIn.flatMap((placed) =>
      hidden.has(placed.environment) ? [placed.path] : [],
    ),
  );
  return {
    ...collection,
    files: collection.files.filter((file) => !paths.has(file.path)),
    environments: collection.environments.filter(
      ({ environment }) => !hidden.has(environment),
    ),
    runsIn: collection.runsIn.filter(
      (placed) => !hidden.has(placed.environment),
    ),
  };
}
async function loadPolicyTestCollection(
  organizationId: string,
  userId: string | null,
): Promise<PolicyTestCollection> {
  enabled();
  const [source, local] = await Promise.all([
    OpenAppaGithubSyncModel.find(organizationId),
    OpenAppaPolicyTestsModel.find(organizationId),
  ]);
  const kept = await validationEnvironments({ organizationId, source });
  const collection = await loadPolicyTestFiles({
    organizationId,
    userId,
    source,
    local,
    kept,
  });
  // Under Git sync with no validations' directory, no folder keeps any.
  const environments = collection.activeDirectory
    ? keptFolders({
        kept,
        builtInFolder:
          collection.source === "github" ? collection.activeDirectory : "",
      })
    : [];
  const environmentsError = kept.error ?? collection.environmentsError;
  return {
    ...collection,
    environments,
    environmentsError,
    runsIn: validationsRunIn({
      files: collection.files,
      source: collection.source,
      directory: collection.activeDirectory,
      environments,
      environmentsError,
    }),
  };
}

/**
 * Where each environment's validations are kept, as a collection lists them:
 * the built-in environment first, whose folder is the validations' own, then
 * each named environment with its folder.
 */
function keptFolders(params: {
  kept: KeptEnvironments;
  /** The validations' directory under Git sync; the collection's root without it. */
  builtInFolder: string;
}): PolicyTestCollection["environments"] {
  return [
    {
      environment: DEFAULT_ENVIRONMENT_KEY,
      name: params.kept.builtInName,
      folder: params.builtInFolder,
    },
    ...params.kept.environments.map(({ environment, name, folder }) => ({
      environment,
      name,
      folder,
    })),
  ];
}

/**
 * The environment each validation belongs to and runs in: the built-in one
 * for a file of the validations' own folder, the environment whose folder
 * holds it for any other. A file in no folder validations are kept in is
 * left out.
 */
function validationsRunIn(params: {
  files: PolicyTestFile[];
  source: "local" | "github";
  directory: string;
  environments: PolicyTestCollection["environments"];
  environmentsError: string | null;
}): PolicyTestCollection["runsIn"] {
  const names = new Map(
    params.environments.map(({ environment, name }) => [environment, name]),
  );
  return params.files.flatMap((file) => {
    const place = validationPlace({
      path: file.path,
      source: params.source,
      directory: params.directory,
      environments: params.environments,
      environmentsError: params.environmentsError,
    });
    if ("error" in place) return [];
    const environment = place.environment ?? DEFAULT_ENVIRONMENT_KEY;
    return [
      {
        path: file.path,
        environment,
        name: names.get(environment) ?? environment,
      },
    ];
  });
}

/** The validation files, from Git sync's repository or as saved here. */
async function loadPolicyTestFiles(params: {
  organizationId: string;
  userId: string | null;
  source: Awaited<ReturnType<typeof OpenAppaGithubSyncModel.find>>;
  local: Awaited<ReturnType<typeof OpenAppaPolicyTestsModel.find>>;
  kept: KeptEnvironments;
}): Promise<Omit<PolicyTestCollection, "environments" | "runsIn">> {
  const { organizationId, userId, source, local, kept } = params;
  const activeDirectory = source?.interval
    ? (local?.directory ?? "traces")
    : local?.directory || "traces";
  const directory = activeDirectory;
  if (!source?.interval) {
    return {
      source: "local",
      files: local?.files ?? [],
      version: local?.version ?? "empty",
      sourceCommit: null,
      directory: activeDirectory,
      activeDirectory,
      error: null,
      environmentsError: null,
    };
  }
  if (
    (source.githubPatId || source.githubAppConfigId) &&
    userId !== null &&
    !(await userHasPermission(userId, organizationId, "credential", "read"))
  )
    throw new ApiError(403, "You do not have access to GitHub credentials");
  const fallback: Omit<PolicyTestCollection, "environments" | "runsIn"> = {
    source: "github",
    files: [],
    version: `unavailable:${source.revision}`,
    sourceCommit: source.sourceCommit,
    directory,
    activeDirectory,
    error: null,
    environmentsError: null,
  };
  if (!activeDirectory) {
    return {
      ...fallback,
      directory: "",
      version: `disabled:${source.revision}`,
    };
  }
  // The cached copy is current when it was written for this source revision
  // and commit, for the same directory. The sync job moves `sourceCommit`
  // when the repository changes, so until then the cache answers without a
  // GitHub round trip (one listing plus a request per file) and without the
  // policy lock that caching takes. Every Guardrails overview load paid both.
  if (
    local &&
    local.sourceRevision === source.revision &&
    local.sourceCommit === source.sourceCommit &&
    (local.directory ?? "traces") === directory
  ) {
    const files = PolicyTestFilesSchema.parse(local.files);
    return {
      ...fallback,
      files,
      version: githubPolicyTestVersion({
        repo: source.repo,
        commit: source.sourceCommit,
        directory,
        files,
      }),
    };
  }
  try {
    const inDirectory = await loadAppaGithubPolicyTests({
      source,
      directory,
      allowEmpty: true,
    });
    // Each named environment's own, from its policy folder. While those
    // cannot be read the built-in environment's still run, and nothing is
    // kept as the commit's files: the next read tries again.
    const ofEnvironments = kept.error
      ? { files: [], error: kept.error }
      : await environmentValidationFiles({ source, kept });
    const files = PolicyTestFilesSchema.parse(
      [...inDirectory, ...ofEnvironments.files].sort((a, b) =>
        a.path.localeCompare(b.path),
      ),
    );
    const version = githubPolicyTestVersion({
      repo: source.repo,
      commit: source.sourceCommit,
      directory,
      files,
    });
    if (ofEnvironments.error)
      return {
        ...fallback,
        files,
        version,
        environmentsError: ofEnvironments.error,
      };
    if (
      !(await OpenAppaPolicyTestsModel.cacheGithub({
        organizationId,
        files,
        directory,
        sourceRevision: source.revision,
        sourceCommit: source.sourceCommit as string,
      }))
    )
      throw new ApiError(
        409,
        "The GitHub policy source changed while loading validation files; reload",
      );
    return { ...fallback, files, version };
  } catch (error) {
    logger.warn(
      { err: error, organizationId },
      "OpenAPPA could not load GitHub policy validation files",
    );
    return {
      ...fallback,
      error:
        error instanceof ApiError
          ? error.message
          : "Could not load GitHub policy validation files. Check repository access, the directory and the configured credential.",
    };
  }
}
export async function updateOpenAppaPolicyTests(params: {
  organizationId: string;
  files: PolicyTestFile[];
  expectedVersion: string;
}) {
  enabled();
  const kept = await validationEnvironments({
    organizationId: params.organizationId,
    source: null,
  });
  const environments = keptFolders({ kept, builtInFolder: "" });
  for (const file of params.files) {
    const place = validationPlace({
      path: file.path,
      source: "local",
      directory: "",
      environments,
    });
    if ("error" in place) throw new ApiError(400, place.error);
  }
  const saved = await OpenAppaPolicyTestsModel.saveLocal(params);
  if (!saved)
    throw new ApiError(
      409,
      "The validation files changed or Git sync is enabled; reload before saving",
    );
  const directory = saved.directory || "traces";
  return {
    source: "local" as const,
    files: saved.files,
    version: saved.version,
    sourceCommit: null,
    directory,
    activeDirectory: directory,
    error: null,
    environments,
    environmentsError: null,
    runsIn: validationsRunIn({
      files: saved.files,
      source: "local",
      directory,
      environments,
      environmentsError: null,
    }),
  };
}
/**
 * The credential values a dispatch would carry for `content`, so replay asks
 * its annotators with the same keys. An unset key leaves the consults that
 * need it unanswered, as a dispatch's would be; a bound key the organization
 * must fix stops the run.
 */
async function replayCredentials(
  organizationId: string,
  content: string,
): Promise<{ values: Record<string, string> } | { error: string }> {
  try {
    const { credentials } = await openappaDeclarations.dispatchPolicy({
      organizationId,
      content,
    });
    return { values: credentials };
  } catch (error) {
    if (error instanceof OpenappaCredentialError)
      return {
        error: `Replay cannot run: ${error.message}; fix the binding in OpenAPPA credentials`,
      };
    throw error;
  }
}
type EvaluateParams = {
  organizationId: string;
  userId: string | null;
  files: PolicyTestFile[];
  sourceVersion: string;
  directory: string;
  proposedPolicy?: { content: string; expectedRevision: number };
  /**
   * One environment's own policy as proposed, composed under the root as it
   * is saved: the environment's key, and the revision the text replaces.
   */
  proposedLevel?: {
    environment: string;
    content: string;
    expectedRevision: number;
  };
  /**
   * Told as each file starts and finishes, in order. Every file of the run
   * finishes before this returns, including ones that could not run.
   */
  onProgress?: (event: PolicyTestProgressEvent) => void;
};

async function evaluateOpenAppaPolicyTests(
  params: EvaluateParams,
  loadedCollection?: PolicyTestCollection,
) {
  return withDraftHelperSources((registerDraftHelper) =>
    evaluateWithDraftHelpers(params, loadedCollection, registerDraftHelper),
  );
}

async function evaluateWithDraftHelpers(
  params: EvaluateParams,
  loadedCollection: PolicyTestCollection | undefined,
  registerDraftHelper: (source: DraftHelperSource) => string,
) {
  enabled();
  const collection =
    loadedCollection ??
    (await loadPolicyTestCollection(params.organizationId, params.userId));
  assertCurrentCollection(collection, params.sourceVersion);
  const root = await guardrailsPolicyService.get(params.organizationId);
  if (
    params.proposedPolicy &&
    params.proposedPolicy.expectedRevision !== root.revision
  )
    throw new ApiError(
      409,
      "The policy changed; read it again before previewing",
    );
  const policyContent = params.proposedPolicy?.content ?? root.content;
  const level = params.proposedLevel
    ? await guardrailsPolicyService.getLevel({
        organizationId: params.organizationId,
        environment: params.proposedLevel.environment,
      })
    : null;
  if (level && params.proposedLevel?.expectedRevision !== level.revision)
    throw new ApiError(
      409,
      "The policy changed; read it again before previewing",
    );
  const validation = params.proposedLevel
    ? await guardrailsPolicyService.validateLevel(
        params.proposedLevel.content,
        {
          organizationId: params.organizationId,
          environment: params.proposedLevel.environment,
          previous: level?.content,
        },
      )
    : await guardrailsPolicyService.validate(policyContent, {
        organizationId: params.organizationId,
        previous: root.content,
      });
  let effective: {
    content: string;
    contentHash: string;
    lastError: string | null;
  };
  /** Set when the stored composition is run: whether an earlier one stays enforced. */
  let stillEnforced: string | null = null;
  if (params.proposedPolicy || params.proposedLevel) {
    const bound = validation.valid
      ? await openappaDeclarations.resolveWithBindings({
          organizationId: params.organizationId,
          content: policyContent,
        })
      : null;
    const deployed =
      bound &&
      (await openappaBatteriesService.deployedBatteries({
        organizationId: params.organizationId,
        resolution: bound.resolution,
      }));
    // A draft's batteries have no install rows. Only a caller who may change
    // the policy has their helpers run, with the credentials the draft binds;
    // anyone else replays them unanswered.
    const consultsHelpers =
      params.userId !== null &&
      (await userHasPermission(
        params.userId,
        params.organizationId,
        "guardrailsPolicy",
        "update",
      ));
    const composed =
      bound && deployed
        ? await openappaDeclarations.composeForCheck({
            root: bound.content,
            resolution: bound.resolution,
            deployed,
            lowered: (
              await guardrailsPolicyService.lowered({
                organizationId: params.organizationId,
                root: bound.content,
                written: bound.written,
                ...(params.proposedLevel
                  ? {
                      replacing: {
                        key: environmentKey(params.proposedLevel.environment),
                        content: params.proposedLevel.content,
                      },
                    }
                  : {}),
              })
            ).content,
            memberRosters: memberRosters(
              await openappaBatteriesService.hostMemberRoster({
                organizationId: params.organizationId,
                resolution: bound.resolution,
                deployed,
              }),
            ),
            ...(consultsHelpers
              ? {
                  helperOwner: (entry, battery) =>
                    registerDraftHelper({
                      organizationId: params.organizationId,
                      batteryName: entry.name,
                      packageHash: entry.packageHash,
                      target: battery.target?.name ?? null,
                      credentialBindings: Object.fromEntries(
                        battery.credentials.flatMap((variable) => {
                          const key = bound.resolution.credentials[variable];
                          return key ? [[variable, key]] : [];
                        }),
                      ),
                    }),
                }
              : {}),
          })
        : null;
    const content = composed?.content ?? policyContent;
    effective = {
      content,
      contentHash: hash(content),
      lastError:
        composed && composed.content === null
          ? "Proposal composition failed"
          : null,
    };
  } else {
    const stored = await openappaBatteriesService.getEffectivePolicy(
      params.organizationId,
    );
    const { served } = compositionView(stored);
    // A refusal that keeps an earlier composition still enforces it, so the
    // run checks what the runtime enforces. Only the root text alone fails.
    effective =
      served.kind === "previous" ? { ...stored, lastError: null } : stored;
    if (served.kind === "previous")
      stillEnforced =
        served.rootRevision === null
          ? `Runs against the earlier composition the runtime still enforces; the latest attempt was refused: ${stored.lastError}`
          : `Runs against the composition of revision ${served.rootRevision} the runtime still enforces; the latest attempt was refused: ${stored.lastError}`;
  }
  const currentRoot = await guardrailsPolicyService.get(params.organizationId);
  const currentSource = await OpenAppaGithubSyncModel.find(
    params.organizationId,
  );
  if (
    root.revision !== currentRoot.revision ||
    root.contentHash !== currentRoot.contentHash ||
    (collection.source === "github" &&
      (!currentSource?.interval ||
        currentSource.sourceCommit !== collection.sourceCommit))
  )
    throw new ApiError(
      409,
      "The policy changed while preparing this run; reload and retry",
    );
  if (effective.lastError) {
    validation.valid = false;
    validation.errors.push(
      "The effective policy could not be composed; resolve the OpenAPPA configuration error first",
    );
  }
  if (stillEnforced) validation.warnings.push(stillEnforced);
  const native = await import("@archestra/openappa-rs");
  let engineVersion = native.getOpenappaReplayEngineVersion();
  let files: PolicyTestRunResult["files"];
  const content = effective.content;
  const bound = boundIdentities(content);
  const names = composedNames(content);
  const plain = (file: ReplayedFile) => plainResult({ file, names });
  const unrun = (file: PolicyTestFile, error: string) => ({
    path: file.path,
    contentHash: hash(file.content),
    assertionCount: 0,
    status: "cannot_run" as const,
    error,
    steps: [],
  });
  const cannotRun = (error: string) =>
    params.files.map((file) => unrun(file, error));
  // Each validation is replayed once: a named environment's with its calls
  // made as that environment's servers, the built-in environment's exactly
  // as written.
  const unplaced = new Map<string, string>();
  const replayed = params.files.flatMap((file): PolicyTestFile[] => {
    const place = validationPlace({
      path: file.path,
      source: collection.source,
      directory: collection.activeDirectory,
      environments: collection.environments,
      environmentsError: collection.environmentsError,
    });
    if ("error" in place) {
      unplaced.set(file.path, place.error);
      return [];
    }
    if (place.environment === null) return [file];
    const text = environmentCalls({
      content: file.content,
      environmentKey: place.environment,
      bound,
    });
    if (Buffer.byteLength(text) > REPLAY_FILE_MAX_BYTES) {
      unplaced.set(
        file.path,
        "This validation is too large to replay once its calls name its environment's servers. Split it into smaller files.",
      );
      return [];
    }
    return [{ path: file.path, content: text }];
  });
  const { onProgress } = params;
  const progress = onProgress
    ? new ReplayProgress((event) =>
        onProgress(
          event.phase === "file_finished"
            ? { phase: event.phase, file: plain(event.file) }
            : event,
        ),
      )
    : null;
  const credentials =
    validation.valid && replayed.length
      ? await replayCredentials(params.organizationId, effective.content)
      : { values: {} };
  const replayInput = (
    batch: readonly PolicyTestFile[],
    annotatorContext?: string,
  ) =>
    JSON.stringify({
      content,
      files: batch,
      credentials: "values" in credentials ? credentials.values : {},
      annotatorContext,
    });
  const batches = replayBatches(replayed);
  const capacityError =
    Buffer.byteLength(content) > REPLAY_POLICY_MAX_BYTES
      ? "The effective policy exceeds the replay limit of 2 MiB; configuration validation succeeded but this validation run cannot execute"
      : // A capability adds a fixed-size UUID.
        batches.some(
            (batch) =>
              Buffer.byteLength(replayInput(batch, randomUUID())) >
              REPLAY_REQUEST_MAX_BYTES,
          )
        ? "The encoded replay request exceeds the 4 MiB limit"
        : null;
  if (!validation.valid) {
    files = cannotRun("Policy configuration validation failed");
  } else if (capacityError) {
    files = cannotRun(capacityError);
  } else if (!params.files.length) {
    files = [];
  } else if ("error" in credentials) {
    files = cannotRun(credentials.error);
  } else {
    // Replay consults the helper bridge and the archestra annotator as a
    // dispatch does, so it reads the same host variables.
    if (batches.length > 0) openappaDeclarations.publishBridgeToken();
    const answered = new Map<string, ReplayedFile>();
    try {
      for (const batch of batches) {
        const output = await withOpenappaReplayOwner(
          { organizationId: params.organizationId, userId: params.userId },
          (annotatorContext) =>
            native.replayOpenappaPolicy(
              replayInput(batch, annotatorContext),
              progress?.listener,
            ),
        );
        const response = z
          .object({
            engineVersion: z.string(),
            files: z.array(PolicyTestResultSchema.omit({ contentHash: true })),
          })
          .parse(JSON.parse(output));
        engineVersion = response.engineVersion;
        for (const result of response.files)
          answered.set(result.path, plain(result));
      }
    } finally {
      progress?.stopListening();
    }
    files = params.files.flatMap((file): PolicyTestRunResult["files"] => {
      const result = answered.get(file.path);
      if (result) return [{ ...result, contentHash: hash(file.content) }];
      const error = unplaced.get(file.path);
      return error === undefined ? [] : [unrun(file, error)];
    });
  }
  progress?.settle(files);
  const draft =
    Boolean(params.proposedPolicy) ||
    Boolean(params.proposedLevel) ||
    params.files.some(
      (file) =>
        collection.files.find((saved) => saved.path === file.path)?.content !==
        file.content,
    );
  const result: PolicyTestRunResult = {
    source: collection.source,
    sourceVersion: collection.version,
    sourceCommit: collection.sourceCommit,
    definitionHash: policyTestFilesHash(params.files),
    policyRevision: root.revision,
    policyHash: hash(policyContent),
    effectivePolicyHash: effective.contentHash,
    engineVersion,
    draft,
    files,
    validation,
  };
  return {
    result,
    snapshots: {
      files: params.files,
      rootContent: policyContent,
      effectiveContent: effective.content,
      sourceRepo: currentSource?.repo ?? null,
      directory: collection.directory,
    },
  };
}
/**
 * Replays the saved validations against an unsaved policy, or an unsaved
 * policy of one environment under the saved root, without recording a run,
 * so a policy preview shows which checks the change would break. Null
 * when there are no saved validations or they cannot be read or replayed: the
 * policy preview must not fail because of its checks.
 */
export async function replaySavedValidations(
  params: { organizationId: string; userId: string } & (
    | { proposedPolicy: { content: string; expectedRevision: number } }
    | {
        proposedLevel: {
          environment: string;
          content: string;
          expectedRevision: number;
        };
      }
  ),
) {
  if (!enterpriseTier.isOpenappaActive()) return null;
  try {
    const collection = await loadPolicyTestCollection(
      params.organizationId,
      params.userId,
    );
    if (collection.error || !collection.files.length) return null;
    return await replayOpenAppaDraft(
      {
        ...params,
        files: collection.files,
        sourceVersion: collection.version,
        directory: collection.directory,
      },
      collection,
    );
  } catch (error) {
    logger.warn(
      { err: error, organizationId: params.organizationId },
      "OpenAPPA could not replay saved validations for a policy preview",
    );
    return null;
  }
}

/** Replays draft files without recording a run, reusing an already-loaded suite. */
export async function replayOpenAppaDraft(
  params: Parameters<typeof evaluateOpenAppaPolicyTests>[0],
  collection: PolicyTestCollection,
) {
  const { result } = await evaluateOpenAppaPolicyTests(params, collection);
  return result.files;
}
export async function previewOpenAppaPolicyTest(
  params: Parameters<typeof evaluateOpenAppaPolicyTests>[0] & {
    userId: string;
  },
) {
  const { result } = await evaluateOpenAppaPolicyTests(params);
  return result;
}
export async function runOpenAppaPolicyTests(
  params: Parameters<typeof evaluateOpenAppaPolicyTests>[0] & {
    userId: string;
    /** Run only these saved files instead of the whole suite. */
    partial?: boolean;
    /** Reject persistence if the policy or suite moved while replay ran. */
    requireCurrentPolicy?: boolean;
  },
) {
  const collection = await loadPolicyTestCollection(
    params.organizationId,
    params.userId,
  );
  assertCurrentCollection(collection, params.sourceVersion);
  const savedFiles = PolicyTestFilesSchema.parse(collection.files);
  if (
    params.partial
      ? !params.files.every((file) =>
          savedFiles.some(
            (item) => item.path === file.path && item.content === file.content,
          ),
        )
      : policyTestFilesHash(params.files) !== policyTestFilesHash(savedFiles)
  )
    throw new ApiError(
      409,
      params.partial
        ? "Run only saved validation files. Save draft changes first or use the editor preview."
        : "Run all requires the complete saved validation suite. Save draft changes first or use the editor preview.",
    );
  const { result, snapshots } = await evaluateOpenAppaPolicyTests(
    params,
    collection,
  );
  if (params.partial) result.partial = true;
  const saved = await OpenAppaPolicyTestsModel.saveRun(
    params.organizationId,
    params.userId,
    result,
    snapshots,
    undefined,
    undefined,
    params.requireCurrentPolicy ? { requireCurrentPolicy: true } : undefined,
  );
  if (!saved)
    throw new ApiError(
      409,
      params.requireCurrentPolicy
        ? "The policy or validation source changed before the run was saved"
        : "The validation source changed before the run was saved",
    );
  return {
    id: saved.id,
    createdAt: saved.createdAt,
    createdBy: saved.createdBy,
    ...result,
  };
}
export async function runAutomaticOpenAppaPolicyTests(
  payload: Record<string, unknown>,
) {
  return automaticPolicyValidationWorker.run(payload);
}
async function executeAutomaticPolicyValidation(
  payload: Record<string, unknown>,
) {
  const job = z
    .object({
      organizationId: z.string().min(1),
      source: z.enum(["local", "github"]).optional(),
      sourceIdentity: z.string().optional(),
      repo: z.string().nullable().optional(),
      sourceCommit: z.string().optional(),
      directory: z.string().min(1),
      policyHash: z.string(),
      policyRevision: z.number().int().nonnegative().optional(),
      effectivePolicyHash: z.string().optional(),
      engineVersion: z.string().optional(),
      key: z.string(),
    })
    .parse(payload);
  if (!enterpriseTier.isOpenappaActive()) return;
  const [source, suite, root, history] = await Promise.all([
    OpenAppaGithubSyncModel.find(job.organizationId),
    OpenAppaPolicyTestsModel.find(job.organizationId),
    guardrailsPolicyService.get(job.organizationId),
    OpenAppaPolicyTestsModel.listRuns(job.organizationId),
  ]);
  const mode = source?.interval ? "github" : "local";
  const directory = source?.interval
    ? (suite?.directory ?? "traces")
    : suite?.directory || "traces";
  const sourceIdentity =
    OpenAppaPolicyTestsModel.policyValidationSourceIdentity(source, directory);
  if (
    mode !== (job.source ?? "github") ||
    (job.sourceIdentity !== undefined &&
      sourceIdentity !== job.sourceIdentity) ||
    (mode === "github" &&
      (!directory ||
        source?.repo !== job.repo ||
        directory !== job.directory)) ||
    root.contentHash !== job.policyHash ||
    !(await OpenAppaPolicyTestsModel.isPolicyValidationCurrent(
      job.organizationId,
      job.policyHash,
      job.policyRevision,
    )) ||
    history.some(
      (row) =>
        row.result.automaticKey === job.key && !row.result.executionError,
    )
  )
    return;
  await openappaBatteriesService.recompileOrganizations([job.organizationId]);
  const effective = await openappaBatteriesService.getEffectivePolicy(
    job.organizationId,
  );
  const native = await import("@archestra/openappa-rs");
  const engineVersion = native.getOpenappaReplayEngineVersion();
  if (
    (job.effectivePolicyHash !== undefined &&
      effective.contentHash !== job.effectivePolicyHash) ||
    (job.engineVersion !== undefined && engineVersion !== job.engineVersion)
  )
    return;
  const collection = await loadPolicyTestCollection(job.organizationId, null);
  const retryChangedInputs = async () => {
    if (
      await OpenAppaPolicyTestsModel.shouldRetryPolicyValidation({
        ...job,
        source: job.source ?? "github",
        sourceIdentity,
      })
    )
      throw new Error(
        "Policy validation inputs changed; retry with current inputs",
      );
  };
  const recordFailure = async (message: string, files: PolicyTestFile[] = []) =>
    OpenAppaPolicyTestsModel.saveRun(
      job.organizationId,
      null,
      {
        trigger: "policy_change",
        executionError: message,
        source: collection.source,
        sourceVersion:
          collection.source === "github" && collection.error
            ? `unavailable:${source?.repo}:${collection.sourceCommit}:${directory}`
            : collection.version,
        sourceCommit: collection.sourceCommit,
        definitionHash: policyTestFilesHash(files),
        policyRevision: root.revision,
        policyHash: root.contentHash,
        effectivePolicyHash: effective.contentHash,
        engineVersion,
        draft: false,
        validation: { valid: true, errors: [], warnings: [] },
        files: files.map((file) => ({
          path: file.path,
          contentHash: hash(file.content),
          assertionCount: 0,
          status: "cannot_run",
          error: message,
          steps: [],
        })),
      },
      {
        files,
        rootContent: root.content,
        effectiveContent: effective.content,
        sourceRepo: mode === "github" ? (source?.repo ?? null) : null,
        directory,
      },
      job.key,
      sourceIdentity,
    );
  if (collection.error) {
    const saved = await recordFailure(collection.error);
    if (saved) throw new Error(collection.error);
    await retryChangedInputs();
    return;
  }
  if (
    collection.source !== mode ||
    collection.activeDirectory !== directory ||
    !collection.files.length
  )
    return;
  let evaluated: Awaited<ReturnType<typeof evaluateOpenAppaPolicyTests>>;
  try {
    evaluated = await evaluateOpenAppaPolicyTests(
      {
        organizationId: job.organizationId,
        userId: null,
        files: collection.files,
        sourceVersion: collection.version,
        directory,
      },
      collection,
    );
  } catch (error) {
    if (error instanceof ApiError && error.statusCode === 409) {
      await retryChangedInputs();
      return;
    }
    if (runtimeFailureCode(error) === "replay_busy")
      throw new Error("Policy replay is busy; retry validation");
    const message = "Could not run informational policy validation";
    const saved = await recordFailure(message, collection.files);
    if (saved) throw new Error(message);
    await retryChangedInputs();
    return;
  }
  if (
    evaluated.result.policyHash !== job.policyHash ||
    !(await OpenAppaPolicyTestsModel.isPolicyValidationCurrent(
      job.organizationId,
      job.policyHash,
      job.policyRevision,
    ))
  )
    return;
  const saved = await OpenAppaPolicyTestsModel.saveRun(
    job.organizationId,
    null,
    { ...evaluated.result, trigger: "policy_change" },
    evaluated.snapshots,
    job.key,
    sourceIdentity,
  );
  if (!saved) {
    await retryChangedInputs();
    return;
  }
  logger.info(
    { organizationId: job.organizationId },
    "OpenAPPA informational policy validation completed",
  );
}
function assertCurrentCollection(
  collection: PolicyTestCollection,
  version: string,
) {
  if (collection.error) throw new ApiError(409, collection.error);
  if (collection.source === "github" && !collection.activeDirectory)
    throw new ApiError(
      409,
      "Validation is disabled. Set a validation directory in GitHub source settings before running tests.",
    );
  if (collection.version !== version)
    throw new ApiError(
      409,
      "The validation source changed; reload before running",
    );
}
/**
 * The run history as a caller reads it. Someone who may read the Guardrails
 * policy and not change it sees a validation's results only where they may
 * read its environment's policy, as in the collection. A run with none of
 * its results left is left out, and what a run says of the whole policy is
 * withheld from them, since it may quote a document they may not read.
 */
export async function readableOpenAppaPolicyTestRuns(
  organizationId: string,
  userId: string,
) {
  const runs = await getOpenAppaPolicyTestRuns(organizationId);
  if (
    runs.length === 0 ||
    (await userHasPermission(
      userId,
      organizationId,
      "guardrailsPolicy",
      "update",
    ))
  )
    return runs;
  const { environments } = await getOpenAppaPolicyTests(organizationId, userId);
  const named = environments.filter(
    ({ environment }) => environment !== DEFAULT_ENVIRONMENT_KEY,
  );
  const access = await levelAccess({
    organizationId,
    userId,
    environmentIds: named.map(({ environment }) => environment),
  });
  // A result in a named environment's folder is that environment's. One
  // under `environments/` in no folder kept now was a deleted
  // environment's, which no one reads.
  const shown = (path: string) => {
    const owner = named.find(({ folder }) => path.startsWith(`${folder}/`));
    if (owner) return access.readable(owner.environment);
    return !path.split("/").includes(ENVIRONMENTS_FOLDER);
  };
  if (runs.every((run) => run.files.every((file) => shown(file.path))))
    return runs;
  return runs.flatMap((run) => {
    const files = run.files.filter((file) => shown(file.path));
    if (files.length === run.files.length) return [run];
    if (files.length === 0) return [];
    return [
      {
        ...run,
        files,
        validation: { ...run.validation, errors: [], warnings: [] },
        ...(run.executionError === undefined
          ? {}
          : { executionError: "The run did not finish." }),
      },
    ];
  });
}

async function getOpenAppaPolicyTestRuns(organizationId: string) {
  enabled();
  const rows = await OpenAppaPolicyTestsModel.listRuns(organizationId);
  return rows.map((row) => {
    const result = PolicyTestRunResultSchema.parse(row.result);
    return {
      id: row.id,
      createdAt: row.createdAt,
      createdBy: row.createdBy,
      ...result,
    };
  });
}

/**
 * Forwards one replay's native progress to a listener, in order, and makes
 * sure every file of the run is reported finished exactly once. Native events
 * are queued to the event loop and may land after the replay settles, so
 * the run stops listening once replay returns, drops late events, and
 * `settle` reports what is still missing from the final results.
 */
class ReplayProgress {
  private readonly started = new Set<string>();
  private readonly finished = new Set<string>();
  private listening = true;

  constructor(
    private readonly report: (event: PolicyTestProgressEvent) => void,
  ) {}

  /**
   * The native listener. It must never throw: an exception thrown inside a
   * native callback is fatal to the process.
   */
  readonly listener = (json: string) => {
    if (!this.listening) return;
    try {
      const event = NativeReplayProgressSchema.parse(JSON.parse(json));
      if (event.phase === "file_started")
        this.deliver({ phase: "file_started", path: event.path });
      else {
        const { phase: _, ...file } = event;
        this.deliver({ phase: "file_finished", file });
      }
    } catch (error) {
      logger.warn(
        { err: error },
        "OpenAPPA dropped an unreadable replay progress event",
      );
    }
  };

  settle(files: PolicyTestRunResult["files"]) {
    this.stopListening();
    for (const { contentHash: _, ...file } of files) {
      if (this.finished.has(file.path)) continue;
      if (!this.started.has(file.path))
        this.deliver({ phase: "file_started", path: file.path });
      this.deliver({ phase: "file_finished", file });
    }
  }

  stopListening() {
    this.listening = false;
  }

  private deliver(event: PolicyTestProgressEvent) {
    if (event.phase === "file_started") this.started.add(event.path);
    else this.finished.add(event.file.path);
    try {
      this.report(event);
    } catch (error) {
      logger.warn({ err: error }, "OpenAPPA could not report replay progress");
    }
  }
}
const NativeReplayProgressSchema = z.discriminatedUnion("phase", [
  z.object({ phase: z.literal("file_started"), path: z.string() }),
  PolicyTestResultSchema.omit({ contentHash: true }).extend({
    phase: z.literal("file_finished"),
  }),
]);

class AutomaticPolicyValidationWorker {
  private readonly deliveries = new LRUCacheManager<Promise<void>>({
    maxSize: 32,
    defaultTtl: 0,
  });

  run(payload: Record<string, unknown>): Promise<void> {
    const key = JSON.stringify([payload.organizationId, payload.key]);
    const current = this.deliveries.get(key);
    if (current) return current;
    const running = executeAutomaticPolicyValidation(payload).finally(() =>
      this.deliveries.delete(key),
    );
    this.deliveries.set(key, running);
    return running;
  }
}
const automaticPolicyValidationWorker = new AutomaticPolicyValidationWorker();

/** Where each named environment's validations are kept, and why that could not be told. */
type KeptEnvironments = {
  /** The built-in environment's name: its validations are the folder's own. */
  builtInName: string;
  environments: Array<{
    environment: string;
    name: string;
    /** The folder, from the repository root or the local collection's root. */
    folder: string;
    /** The same folder from the policy file's folder, under Git sync. */
    inPolicyFolder?: string;
  }>;
  /** Why the environments' folders could not be read from the repository. */
  error: string | null;
};

/**
 * Where each named environment's validations are kept: in `traces/` inside
 * its policy folder. With Git sync that is the folder whose manifest names
 * the environment's id at the accepted commit; an environment with no folder
 * there yet keeps none until its folder exists. Without Git sync it is the
 * folder under the environment's id in the saved collection. The built-in
 * environment has no folder of its own: the validations' own is its.
 */
async function validationEnvironments(params: {
  organizationId: string;
  source: Awaited<ReturnType<typeof OpenAppaGithubSyncModel.find>> | null;
}): Promise<KeptEnvironments> {
  const { organizationId, source } = params;
  // The built-in environment is not among the ones with a folder: its name
  // is the organization's own.
  const [live, builtInName] = await Promise.all([
    liveEnvironmentNames(organizationId),
    defaultEnvironmentName(organizationId),
  ]);
  const named = [...live].filter(([key]) => key !== DEFAULT_ENVIRONMENT_KEY);
  if (!source?.interval)
    return {
      builtInName,
      error: null,
      environments: named.map(([environment, name]) => ({
        environment,
        name,
        folder: localValidationFolder(environment),
      })),
    };
  if (!source.repo || !source.sourceCommit)
    return { builtInName, environments: [], error: null };
  const repository = { ...source, repo: source.repo };
  try {
    const { folders } = resolveEnvironmentFolders({
      listings: await openappaRepositoryIncludes.environmentFolders({
        source: repository,
        commit: source.sourceCommit,
      }),
      organizationId,
      live: new Set(named.map(([key]) => key)),
    });
    return {
      builtInName,
      error: null,
      environments: named.flatMap(([environment, name]) => {
        const listing = folders.get(environment);
        if (!listing) return [];
        const inPolicyFolder = `${listing.folder}/${ENVIRONMENT_VALIDATIONS_FOLDER}`;
        return [
          {
            environment,
            name,
            folder: repositoryPath(repository, inPolicyFolder),
            inPolicyFolder,
          },
        ];
      }),
    };
  } catch (error) {
    logger.warn(
      { err: error, organizationId },
      "OpenAPPA could not read the environments' policy folders for validations",
    );
    return {
      builtInName,
      environments: [],
      error: environmentsUnread(error),
    };
  }
}

/** Each named environment's own validations at the accepted commit. */
async function environmentValidationFiles(params: {
  source: NonNullable<Awaited<ReturnType<typeof OpenAppaGithubSyncModel.find>>>;
  kept: KeptEnvironments;
}): Promise<{ files: PolicyTestFile[]; error: string | null }> {
  const { source, kept } = params;
  if (!source.repo || !source.sourceCommit) return { files: [], error: null };
  const repository = { ...source, repo: source.repo };
  const files: PolicyTestFile[] = [];
  let unnamed: string | null = null;
  try {
    for (const { folder, inPolicyFolder } of kept.environments) {
      if (!inPolicyFolder) continue;
      const read = await openappaRepositoryIncludes.filesDirectlyIn({
        source: repository,
        commit: source.sourceCommit,
        folder: inPolicyFolder,
        suffix: ".appa",
      });
      for (const [path, content] of read) {
        const file = {
          path: `${folder}${path.slice(inPolicyFolder.length)}`,
          content,
        };
        if (PolicyTestFileSchema.safeParse(file).success) files.push(file);
        else
          unnamed ??= `${file.path} is not read: a validation is at most 64 KiB, and its name holds only letters, digits, ".", "_" and "-".`;
      }
    }
  } catch (error) {
    logger.warn(
      { err: error, organizationId: source.organizationId },
      "OpenAPPA could not read the environments' validations",
    );
    return { files: [], error: environmentsUnread(error) };
  }
  return { files, error: unnamed };
}

/** Why the environments' folders could not be read, for whoever runs validations. */
function environmentsUnread(error: unknown): string {
  const cause =
    error instanceof ApiError && error.statusCode < 500
      ? ` ${error.message}`
      : " Try again in a minute.";
  return `The environments' folders could not be read from the policy repository, so the environments' own validations cannot run.${cause}`;
}

/**
 * The files in the groups one replay takes each: a file whose calls name its
 * environment's servers is longer than it was saved, so a suite as replayed
 * can hold more bytes than one replay takes.
 */
function replayBatches(files: readonly PolicyTestFile[]): PolicyTestFile[][] {
  const batches: PolicyTestFile[][] = [];
  let bytes = 0;
  for (const file of files) {
    const size = Buffer.byteLength(file.content);
    const last = batches.at(-1);
    if (!last || bytes + size > REPLAY_FILES_MAX_BYTES) {
      batches.push([file]);
      bytes = size;
    } else {
      last.push(file);
      bytes += size;
    }
  }
  return batches;
}

/** One file's result as replay reports it. */
type ReplayedFile = Omit<PolicyTestRunResult["files"][number], "contentHash">;

/**
 * A file's result with each tool named as its validation names it: a call
 * made as an environment's server is ruled under the server's identity
 * there, which no validation and no reader names.
 */
function plainResult<T extends ReplayedFile>(params: {
  file: T;
  names: ComposedNames;
}): T {
  const { file, names } = params;
  if (names.identities.size === 0 && names.annotators.size === 0) return file;
  const plain = (text: string) => plainToolNames({ text, names });
  return {
    ...file,
    ...(file.error ? { error: plain(file.error) } : {}),
    steps: file.steps.map((step) => ({
      ...step,
      tool: plain(step.tool),
      actual: step.actual === null ? null : plain(step.actual),
      ...(step.error ? { error: plain(step.error) } : {}),
      ...(step.reasons ? { reasons: step.reasons.map(plain) } : {}),
    })),
  };
}
