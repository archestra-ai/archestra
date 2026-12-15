import GuardrailsEnvironmentPolicyModel from "@/models/guardrails-environment-policy";
import OpenAppaGithubSyncModel from "@/models/openappa-github-sync";
import {
  ENVIRONMENT_MANIFEST_FILE,
  ENVIRONMENT_POLICY_FILE,
  environmentLevelScaffold,
  environmentManifestText,
  placedEnvironmentFolders,
} from "@/openappa/environment-folders";
import { serverRulesFolderOf } from "@/openappa/policy-text";
import { liveEnvironmentNames } from "@/services/openappa-github-sync";

/**
 * The environments' folders a Git sync policy repository holds once it is in
 * line with the organization's environments as they are now: for each
 * environment but the built-in one, which has no folder, the manifest and the
 * level Archestra would write into a repository that has none, by path. A fake repository whose
 * every commit holds these files gets no pull request for the environments'
 * folders after a pull, so a test about something else starts from where an
 * installation is once that pull request has merged.
 *
 * Call it after the organization's environments exist and its source is
 * saved: the level includes the source's self-service folder. An environment
 * created, renamed or deleted later puts the repository out of line again,
 * as it does in the product.
 *
 * Paths are from the policy file's folder; `policyFolder` names that folder
 * for a policy kept below the repository's root, and the paths are then from
 * the root.
 */
export async function environmentFoldersInLine(params: {
  organizationId: string;
  /** The policy file's folder, such as `guardrails`; the root unless given. */
  policyFolder?: string;
}): Promise<Record<string, string>> {
  const { organizationId } = params;
  const [live, stored, source] = await Promise.all([
    liveEnvironmentNames(organizationId),
    GuardrailsEnvironmentPolicyModel.findLatestForOrganization(organizationId),
    OpenAppaGithubSyncModel.find(organizationId),
  ]);
  const levels = new Map(
    stored.map((level) => [level.environmentRef, level.content]),
  );
  const servers = serverRulesFolderOf(source);
  // Placed as a write places them in a repository without any folder.
  const placed = placedEnvironmentFolders({
    listings: [],
    organizationId,
    wanted: [...live].map(([key, name]) => ({ key, name })),
  });
  const prefix = params.policyFolder ? `${params.policyFolder}/` : "";
  const files: Record<string, string> = {};
  for (const [key, { folder }] of placed) {
    files[`${prefix}${folder}/${ENVIRONMENT_MANIFEST_FILE}`] =
      environmentManifestText({
        key,
        name: live.get(key) ?? "",
        organizationId,
      });
    files[`${prefix}${folder}/${ENVIRONMENT_POLICY_FILE}`] =
      await environmentLevelScaffold({ level: levels.get(key) ?? "", servers });
  }
  return files;
}
