import logger from "@/logging";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import OpenAppaPolicyTestsModel from "@/models/openappa-policy-tests";
import ToolModel from "@/models/tool";
import { openappaBatteriesService } from "@/openappa/batteries";
import {
  deployedFiles,
  effectiveToolRules,
  viewedDeployment,
} from "@/openappa/battery-target";
import {
  openappaDeclarations,
  type PolicyResolution,
} from "@/openappa/declarations";
import type { ToolEntry } from "@/openappa/policy-text";
import { inspectValidations } from "@/openappa/validation-inspection";
import { guardrailsPolicyService } from "@/services/guardrails-policy";
import { resolveProposedPolicy } from "@/services/guardrails-policy-proposal";
import { publishOpenAppaPolicyChange } from "@/services/openappa-policy-change";
import { getOpenAppaPolicyTests } from "@/services/openappa-policy-tests";
import { publishOpenAppaValidationChange } from "@/services/openappa-validation-change";
import { ApiError } from "@/types";
import type { GuardrailsPolicyProposal } from "@/types/guardrails-policy-proposal";
import {
  type PolicyTestCollection,
  type PolicyTestFile,
  PolicyTestFilesSchema,
} from "@/types/openappa-policy-tests";

/**
 * A battery a policy change puts in charge of one MCP server's tools, with no
 * validation that calls one of the tools it rules. Whoever proposes the change
 * writes one from `rules`, saved at `path`, in the same change.
 */
export type NeededValidation = {
  battery: string;
  /** The server's tool prefix: its tools are `mcp/<server>/<tool>`. */
  server: string;
  path: string;
  /** The battery's rules for tools the server has, under their names there; the first ones when there are many. */
  rules: ToolEntry[];
  rulesOmitted?: number;
};

/** A battery on one server, by the server's tool prefix. */
type Attachment = { battery: string; server: string };

/** What a policy change does to the validations of the batteries it attaches and detaches. */
type ChangeValidations = {
  collection: PolicyTestCollection;
  /** Every validation there is once the change is made. */
  files: PolicyTestFile[];
  added: PolicyTestFile[];
  /** The saved validations of batteries the change detaches: they go with it. */
  removed: string[];
  needed: NeededValidation[];
};

/**
 * The validations a policy change adds, removes and still needs. Null when the
 * saved ones cannot be read or are turned off and the change adds none: that
 * must not hold up the policy itself.
 */
export async function validationsForChange(params: {
  organizationId: string;
  /** Null for a change Archestra makes for a member who may not read the repository's credential. */
  userId: string | null;
  before: string;
  after: string;
  /** The new validations; `pathFor` names the one of a battery on a server. */
  added: (pathFor: (attachment: Attachment) => string) => PolicyTestFile[];
}): Promise<ChangeValidations | null> {
  const { organizationId } = params;
  const adds = params.added(() => "").length > 0;
  try {
    const collection = await getOpenAppaPolicyTests(
      organizationId,
      params.userId,
    );
    if (collection.error) throw new ApiError(409, collection.error);
    if (!collection.activeDirectory) {
      if (!adds) return null;
      throw new ApiError(
        409,
        "Set a validation directory in GitHub source settings before adding validations",
      );
    }
    const directory = collection.activeDirectory;
    const [before, after] = await Promise.all(
      [params.before, params.after].map((content) =>
        resolved(organizationId, content),
      ),
    );
    const was = new Map(attachments(before).map((one) => [keyOf(one), one]));
    const is = new Map(attachments(after).map((one) => [keyOf(one), one]));
    const detached = [...was]
      .filter(([key]) => !is.has(key))
      .map(([, one]) => one);
    const isOf = (path: string, attachments: Iterable<Attachment>) =>
      [...attachments].some((one) =>
        isAttachValidationPath({ directory, path, ...one }),
      );
    const removed = collection.files
      .map((file) => file.path)
      .filter((path) => isOf(path, detached) && !isOf(path, is.values()));
    const saved = collection.files.filter(
      (file) => !removed.includes(file.path),
    );
    const pathFor = (one: Attachment) =>
      freeValidationPath({ directory, saved, ...one });
    const added = params.added(pathFor);
    const files = await withAdded({ saved, added, directory });
    return {
      collection,
      files,
      added,
      removed,
      needed: await neededValidations({
        organizationId,
        after,
        attached: [...is]
          .filter(([key]) => !was.has(key))
          .map(([, one]) => one),
        files,
        pathFor,
      }),
    };
  } catch (error) {
    if (adds) throw error;
    logger.warn(
      { err: error, organizationId },
      "OpenAPPA could not read the validations for a policy change",
    );
    return null;
  }
}

/**
 * Where the validation of one battery on one server is saved. A file saved
 * under that name before is left alone, and the new one takes a number.
 */
function freeValidationPath(
  params: Attachment & { directory: string; saved: PolicyTestFile[] },
): string {
  const taken = new Set(params.saved.map((file) => file.path));
  const name = `${params.directory}/${params.server}-${params.battery}`;
  let path = `${name}.appa`;
  for (let number = 2; taken.has(path); number++)
    path = `${name}-${number}.appa`;
  return path;
}

/** Whether `path` is a name `freeValidationPath` gives this attachment. */
function isAttachValidationPath(
  params: Attachment & { directory: string; path: string },
): boolean {
  const name = `${params.directory}/${params.server}-${params.battery}`;
  return (
    params.path.startsWith(name) &&
    /^(-[1-9]\d*)?\.appa$/.test(params.path.slice(name.length))
  );
}

/**
 * Refuse a change that attaches a battery which no validation checks on that
 * server. Its preview asks for the same ones and gives the rules to check.
 */
export function requireAttachValidations(needed: NeededValidation[]): void {
  if (needed.length === 0) return;
  throw new ApiError(
    400,
    `No validation checks ${needed.map(({ battery, server, path }) => `the ${battery} battery on ${server} (save one as ${path})`).join(", or ")}. Preview the change again to read the rules each must check, then send the validations with it.`,
  );
}

/**
 * Publish a policy change with the validations it adds and removes: one pull
 * request under Git sync, else the policy's revision and then the validations,
 * which run at once. A policy saved locally stays saved when its validations
 * could not be.
 */
export async function publishPolicyWithValidations(
  params: GuardrailsPolicyProposal & {
    organizationId: string;
    userId: string;
    expectedRevision: number;
    title: string;
    summary: string;
    validationFiles: PolicyTestFile[];
  },
) {
  const { validationFiles, ...change } = params;
  const { organizationId, userId } = params;
  const current = await guardrailsPolicyService.get(organizationId);
  // A stale revision is refused by the publication itself.
  const validations =
    current.revision === params.expectedRevision
      ? await validationsForChange({
          organizationId,
          userId,
          before: current.content,
          after: resolveProposedPolicy({ current, proposal: params }),
          added: () => validationFiles,
        })
      : null;
  requireAttachValidations(validations?.needed ?? []);
  if (
    !validations ||
    (validationFiles.length === 0 && validations.removed.length === 0)
  )
    return publishOpenAppaPolicyChange(change);
  const { collection, removed } = validations;
  const changes = { upsert: validationFiles, delete: removed };
  const shown = {
    ...(validationFiles.length > 0 ? { validationFiles } : {}),
    ...(removed.length > 0 ? { removedValidations: removed } : {}),
  };
  if (collection.source === "github")
    return {
      ...(await publishOpenAppaPolicyChange({
        ...change,
        validationChanges: {
          ...changes,
          directory: collection.activeDirectory,
          expectedVersion: collection.version,
        },
      })),
      ...shown,
    };
  const saved = await publishOpenAppaPolicyChange(change);
  if (saved.delivery !== "revision") return saved;
  try {
    const validated = await publishOpenAppaValidationChange({
      organizationId,
      userId,
      title: params.title,
      summary: params.summary,
      expectedRevision: saved.revision,
      expectedVersion: collection.version,
      changes,
    });
    return {
      ...saved,
      ...shown,
      ...("run" in validated && validationFiles.length > 0
        ? {
            run: validated.run,
            ...(validated.runError ? { runError: validated.runError } : {}),
          }
        : {}),
    };
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return { ...saved, validationError: error.message };
  }
}

/**
 * Make a battery change that writes the policy itself, and take the validations
 * of the batteries it detached with it. The change stands when they cannot be.
 */
export async function detachingValidations<T>(
  organizationId: string,
  change: () => Promise<T>,
): Promise<T> {
  const before = await guardrailsPolicyService.get(organizationId);
  const result = await change();
  try {
    const after = await guardrailsPolicyService.get(organizationId);
    const validations = await validationsForChange({
      organizationId,
      userId: null,
      before: before.content,
      after: after.content,
      added: () => [],
    });
    if (
      validations?.collection.source === "local" &&
      validations.removed.length
    )
      await OpenAppaPolicyTestsModel.saveLocal({
        organizationId,
        files: validations.files,
        expectedVersion: validations.collection.version,
        expectedPolicyRevision: after.revision,
      });
  } catch (error) {
    logger.warn(
      { err: error, organizationId },
      "OpenAPPA could not remove the validations of a detached battery",
    );
  }
  return result;
}

/** The validations the attached batteries need that no file covers. */
async function neededValidations(params: {
  organizationId: string;
  after: PolicyResolution;
  attached: ReturnType<typeof attachments>;
  files: PolicyTestFile[];
  pathFor: (attachment: Attachment) => string;
}): Promise<NeededValidation[]> {
  const { organizationId, after, attached, pathFor } = params;
  if (attached.length === 0) return [];
  const [tools, deployed, inspected] = await Promise.all([
    InternalMcpCatalogModel.findIdsVisibleToOrganization(organizationId).then(
      (visible) =>
        ToolModel.getToolNamesByPrefixes({
          scopeCatalogIds: visible,
          prefixes: attached.map(({ server }) => server),
          catalogIds: [],
        }),
    ),
    openappaBatteriesService.deployedBatteries({
      organizationId,
      resolution: after,
      deploy: viewedDeployment,
    }),
    params.files.length > 0 ? inspectValidations(params.files) : { files: [] },
  ]);
  const installed = new Set(tools.map((tool) => tool.name));
  const called = new Set(inspected.files.flatMap((file) => file.tools));
  const needed = attached.flatMap(({ entry, battery, namespaces, server }) => {
    const policy = deployed.get(entry);
    if (!policy) return [];
    const rules = effectiveToolRules(deployedFiles(policy)).flatMap((rule) => {
      const tool = toolUnder(rule.entry.name, namespaces);
      return tool !== null && installed.has(`${server}__${baseName(tool)}`)
        ? [{ ...rule.entry, name: `mcp/${server}/${tool}` }]
        : [];
    });
    const covered = rules.some(({ name }) => called.has(baseName(name)));
    return rules.length === 0 || covered ? [] : [{ battery, server, rules }];
  });
  const shown = Math.max(4, Math.floor(RULES_SHOWN / needed.length));
  return needed.map(({ battery, server, rules }) => ({
    battery,
    server,
    path: pathFor({ battery, server }),
    rules: rules.slice(0, shown),
    ...(rules.length > shown ? { rulesOmitted: rules.length - shown } : {}),
  }));
}

/**
 * The saved validations with the ones a change adds. A policy change adds
 * validations only: one already saved is changed on its own, where its case is
 * shown.
 */
async function withAdded(params: {
  saved: PolicyTestFile[];
  added: PolicyTestFile[];
  directory: string;
}): Promise<PolicyTestFile[]> {
  const { saved, added, directory } = params;
  if (added.length === 0) return saved;
  const paths = new Set(saved.map((file) => file.path));
  for (const { path } of added) {
    if (
      !path.startsWith(`${directory}/`) ||
      path.slice(directory.length + 1).includes("/")
    )
      throw new ApiError(400, `Save ${path} directly in ${directory}`);
    if (paths.has(path))
      throw new ApiError(
        400,
        `${path} is already saved. Leave it out of this change, or give the new validation another name.`,
      );
  }
  const inspected = await inspectValidations(added);
  const errors = inspected.files.flatMap((file) =>
    file.error === null ? [] : [`${file.path}: ${file.error}`],
  );
  if (errors.length > 0) throw new ApiError(400, errors.join("\n"));
  const files = PolicyTestFilesSchema.safeParse([...saved, ...added]);
  if (!files.success)
    throw new ApiError(
      400,
      files.error.issues[0]?.message ?? "The validations exceed their limits",
    );
  return files.data;
}

async function resolved(
  organizationId: string,
  content: string,
): Promise<PolicyResolution> {
  const bound = await openappaDeclarations.resolveWithBindings({
    organizationId,
    content,
  });
  return bound.resolution;
}

/** Which servers each battery a policy includes governs, by the prefix of their tools. */
function attachments(resolution: PolicyResolution) {
  return resolution.entries.flatMap(({ entry, battery }) => {
    if (!battery) return [];
    const servers = new Map<string, string[]>();
    for (const namespace of battery.namespaces) {
      const bound = resolution.aliases.filter(
        (alias) => alias.namespace === namespace,
      );
      // A namespace no alias binds names the server that carries it.
      for (const server of bound.length > 0
        ? bound.flatMap((alias) => alias.servers)
        : [namespace])
        servers.set(server, [...(servers.get(server) ?? []), namespace]);
    }
    return [...servers].map(([server, namespaces]) => ({
      entry,
      battery: battery.name,
      namespaces,
      server,
    }));
  });
}

function keyOf(attachment: Attachment): string {
  return `${attachment.battery}\n${attachment.server}`;
}

/** The tool a battery's rule names under one of its namespaces, with its argument selector. */
function toolUnder(name: string, namespaces: string[]): string | null {
  const prefix = namespaces
    .map((namespace) => `mcp/${namespace}/`)
    .find((candidate) => name.startsWith(candidate));
  return prefix === undefined ? null : name.slice(prefix.length);
}

/** A rule's name without its argument selector. */
function baseName(name: string): string {
  return name.split("(", 1)[0] ?? name;
}

/** How many rules one preview shows across the servers that need a validation. */
const RULES_SHOWN = 60;
