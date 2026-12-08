// This file contains Enterprise regions licensed under LICENSE_ENTERPRISE.
import { randomUUID } from "node:crypto";
import type { z } from "zod";
import {
  assertLabelsWritable,
  assertNotManaged,
} from "@/auth/iac-managed-lock";
import { getPluginPermissionChecker } from "@/auth/plugin-permissions";
import { PluginModel, PluginTeamModel } from "@/models";
import ResourcePermissionSubjectModel from "@/models/resource-permission-subject";
import {
  normalizePluginRepoUrl,
  PluginImportError,
} from "@/plugins/github-import";
import { findPluginNameProblem } from "@/plugins/plugin-name";
import {
  assertPluginSourceHost,
  pluginSourceGitHost,
  resolvePluginImportAccess,
} from "@/plugins/plugin-source-access";
import { ResourcePermissions } from "@/services/resource-permissions";
import {
  ApiError,
  type CreatePluginSchema,
  type UpdatePluginSchema,
} from "@/types";

type PluginCaller = { userId: string; organizationId: string };

/**
 * Authorize one action on one plugin through its grants. A caller who cannot
 * even read the plugin gets 404, so its existence is not disclosed; one who
 * can see it but not act on it gets 403.
 */
export async function requirePluginAction(
  params: PluginCaller & {
    pluginId: string;
    action: "read" | "update" | "delete";
  },
): Promise<void> {
  const checker = await getPluginPermissionChecker({
    userId: params.userId,
    organizationId: params.organizationId,
  });
  if (checker.allowsScoped(params.pluginId, params.action)) return;
  if (!checker.allowsScoped(params.pluginId, "read")) {
    throw new ApiError(404, "Plugin not found");
  }
  throw new ApiError(
    403,
    `You do not have permission to ${params.action} this plugin`,
  );
}

/** Runs a Git import step, reporting what the repository lacks as a 400. */
export async function runGithubImport<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof PluginImportError) {
      throw new ApiError(400, error.message);
    }
    throw error;
  }
}

/** The plugins the caller may read, or the trash for one who manages all. */
export async function listPlugins(
  params: PluginCaller & {
    labels?: Record<string, string[]>;
    status?: "active" | "deleted";
    access?: Omit<
      Parameters<typeof ResourcePermissionSubjectModel.resolveAccessFilter>[0],
      "userId" | "organizationId"
    >;
  },
) {
  const { userId, organizationId, status } = params;
  const checker = await getPluginPermissionChecker({ userId, organizationId });
  if (!checker.canRead) {
    throw new ApiError(403, "You do not have permission to view plugins");
  }
  // The trash is an admin surface, as it is for skills: it takes `update`
  // on every plugin. Restore itself is still authorized per plugin.
  if (status === "deleted" && !checker.canUpdateAll) {
    throw new ApiError(403, "Forbidden");
  }
  // The trash is not narrowed to the plugins the caller can read. That
  // lookup knows live plugins only, so it would empty the trash for a
  // caller who manages every plugin without a read grant on every one.
  // Managing every plugin is what opened the trash, as it is for skills.
  const accessiblePluginIds =
    checker.canReadAll || status === "deleted"
      ? undefined
      : await PluginTeamModel.getUserAccessiblePluginIds({
          organizationId,
          userId,
        });
  return PluginModel.findByOrganization({
    organizationId,
    accessiblePluginIds,
    labels: params.labels,
    status,
    access: await ResourcePermissionSubjectModel.resolveAccessFilter({
      userId,
      organizationId,
      ...params.access,
    }),
  });
}

export async function getPlugin(params: PluginCaller & { id: string }) {
  await requirePluginAction({ ...params, pluginId: params.id, action: "read" });
  const plugin = await PluginModel.findById({
    id: params.id,
    organizationId: params.organizationId,
  });
  if (!plugin) throw new ApiError(404, "Plugin not found");
  return plugin;
}

export async function createPlugin(
  params: PluginCaller & { body: z.infer<typeof CreatePluginSchema> },
) {
  const { userId, organizationId, body } = params;
  const nameProblem = await findPluginNameProblem({
    organizationId,
    clientType: body.clientType,
    displayName: body.displayName,
    creatorUserId: userId,
  });
  if (nameProblem) throw new ApiError(409, nameProblem);
  await assertLabelsWritable({
    organizationId,
    kind: "plugin",
    currentIds: [],
    nextLabels: body.labels,
  });
  if (body.initialGrants?.length) {
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    await ResourcePermissions.validateInitialGrants({
      organizationId,
      userId,
      resource: "plugin",
      grants: body.initialGrants,
      target: {
        id: randomUUID(),
        name: body.displayName,
        authorId: userId,
      },
    });
    // SPDX-SnippetEnd
  }
  const plugin = await PluginModel.create({
    organizationId,
    userId,
    input: body,
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    initialPermissionGrants: body.initialGrants ?? [],
    // SPDX-SnippetEnd
  });
  if (!plugin) {
    throw new ApiError(409, "A plugin with this plugin identity exists");
  }
  return plugin;
}

export async function updatePlugin(
  params: PluginCaller & {
    id: string;
    body: z.infer<typeof UpdatePluginSchema>;
  },
) {
  const { userId, organizationId, id, body } = params;
  await requirePluginAction({
    userId,
    organizationId,
    pluginId: id,
    action: "update",
  });
  await assertNotManaged({ organizationId, kind: "plugin", ids: [id] });
  await assertLabelsWritable({
    organizationId,
    kind: "plugin",
    currentIds: [id],
    nextLabels: body.labels,
  });
  const existing = await PluginModel.findById({ id, organizationId });
  if (!existing) throw new ApiError(404, "Plugin not found");
  if (body.files && existing.sourceKind === "github") {
    throw new ApiError(
      409,
      "GitHub-sourced plugin files are read-only; preview and approve a source update instead",
    );
  }
  if (body.githubSource && existing.sourceKind !== "github") {
    throw new ApiError(
      409,
      "Only GitHub-sourced plugins have GitHub source settings",
    );
  }
  const clientChanged =
    body.clientType !== undefined && body.clientType !== existing.clientType;
  if (clientChanged && existing.sourceKind === "github") {
    throw new ApiError(
      409,
      "A Git plugin's client is the one its repository was imported for. Import the repository again for another client.",
    );
  }
  // Asked of a rename and of a move to another client, and only of a
  // manual plugin: a plugin stored under a name its owner holds twice
  // keeps saving its other fields, and a Git plugin's name is its
  // repository's. A name is unique per client, so a new client is a new
  // place for the name to be taken in.
  const displayName = body.displayName ?? existing.displayName;
  if (
    existing.sourceKind !== "github" &&
    (clientChanged ||
      displayName.toLowerCase() !== existing.displayName.toLowerCase())
  ) {
    const nameProblem = await findPluginNameProblem({
      organizationId,
      clientType: body.clientType ?? existing.clientType,
      displayName,
      existing,
    });
    if (nameProblem) throw new ApiError(409, nameProblem);
  }
  const githubSource = body.githubSource;
  const authentication = githubSource?.authentication;
  if (
    authentication &&
    (authentication.githubAppConfigId ||
      authentication.githubPatId ||
      authentication.gitlabTokenId)
  ) {
    const access = await resolvePluginImportAccess({
      githubAppConfigId: authentication.githubAppConfigId ?? undefined,
      githubPatId: authentication.githubPatId ?? undefined,
      gitlabTokenId: authentication.gitlabTokenId ?? undefined,
      organizationId,
      userId,
    });
    assertPluginSourceHost({ plugin: existing, access });
  }
  const input = githubSource
    ? {
        ...body,
        githubSource: {
          ...githubSource,
          repoUrl: await runGithubImport(async () =>
            normalizePluginRepoUrl({
              repoUrl: githubSource.repoUrl,
              // parsing only needs the source's host, never its token
              access: { host: pluginSourceGitHost(existing) },
            }),
          ),
        },
      }
    : body;
  // The hash guards the files, so it is only asked when files are sent.
  const { baseContentHash, ...fields } = input;
  const plugin = await PluginModel.update({
    id,
    organizationId,
    userId,
    input: fields,
    expectedContentHash: fields.files ? baseContentHash : undefined,
  });
  if (!plugin) {
    // The plugin was there a moment ago, so a guarded save that wrote
    // nothing lost to another write, unless the plugin is gone.
    const stillThere =
      baseContentHash !== undefined &&
      (await PluginModel.findById({ id, organizationId }));
    if (stillThere) {
      throw new ApiError(
        409,
        `Plugin "${existing.displayName}" changed since its files were read. Load it again and retry.`,
      );
    }
    throw new ApiError(404, "Plugin not found");
  }
  return plugin;
}

/** Moves a plugin to the trash, returning it as it was. */
export async function deletePlugin(params: PluginCaller & { id: string }) {
  const { id, organizationId } = params;
  await requirePluginAction({ ...params, pluginId: id, action: "delete" });
  await assertNotManaged({
    organizationId: params.organizationId,
    kind: "plugin",
    ids: [id],
  });
  const existing = await PluginModel.findById({ id, organizationId });
  if (!existing) throw new ApiError(404, "Plugin not found");
  if (!(await PluginModel.delete({ id, organizationId }))) {
    throw new ApiError(404, "Plugin not found");
  }
  return existing;
}
