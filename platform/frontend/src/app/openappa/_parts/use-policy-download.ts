"use client";

import { useQueryClient } from "@tanstack/react-query";
import type {
  ArchiveFile,
  WorkspaceDownload,
} from "@/components/file-workspace/download-zip";
import {
  guardrailsEnvironmentEffectivePolicyQuery,
  guardrailsEnvironmentPolicyFilesQuery,
  guardrailsEnvironmentPolicyQuery,
  guardrailsPolicyQuery,
} from "@/lib/guardrails-policy.query";
import {
  batteryPolicySourceQuery,
  effectivePolicyQuery,
} from "@/lib/openappa-batteries.query";
import type { PolicyFile } from "./policy-files";
import type { PolicyWorkspace } from "./use-policy-workspace";

/**
 * The files the workspace lists, for the bar's download button, with the
 * composed policy the runtime enforces. For the built-in environment: the
 * policy itself at its repository path, each battery and repository file it
 * includes, and that environment's validations. For another: its own rules
 * when it has any, the files those include from its own folder, its
 * validations, and the policy as that environment follows it. A reader of
 * MCP servers' rules gets their rules files and nothing else. Files are
 * fetched on click, from the same queries the editor reads them with.
 */
export function usePolicyDownload(
  workspace: PolicyWorkspace,
): WorkspaceDownload | null {
  const queryClient = useQueryClient();
  if (workspace.isPending) return null;
  const { files, scoped, validations } = workspace;
  return {
    name: scoped ? "mcp-server-rules" : "openappa-policy",
    files: async () => {
      const sources = await Promise.all(
        files.map(async (file): Promise<ArchiveFile | null> => {
          // An unavailable battery has no source to read.
          if (file.disabled) return null;
          if (file.kind === "validation") {
            const content = validations?.files.find(
              (item) => item.path === file.path,
            )?.content;
            return content === undefined ? null : { path: file.path, content };
          }
          if (file.kind === "root") {
            const policy = await queryClient.fetchQuery(guardrailsPolicyQuery);
            return policy ? { path: file.path, content: policy.content } : null;
          }
          if (file.kind === "environment") {
            if (!file.environmentId) return null;
            const rules = await queryClient.fetchQuery(
              guardrailsEnvironmentPolicyQuery(file.environmentId),
            );
            // An environment with no rules of its own has no file to give.
            return rules && rules.content.trim() !== ""
              ? { path: file.path, content: rules.content }
              : null;
          }
          if (file.ownerEnvironmentId) {
            // A file of another environment's folder is read with that
            // environment's own files, as the editor reads it.
            const own = await queryClient.fetchQuery(
              guardrailsEnvironmentPolicyFilesQuery(file.ownerEnvironmentId),
            );
            const content = own.find(
              (item) => item.path === file.path,
            )?.content;
            return content === undefined ? null : { path: file.path, content };
          }
          const source = await queryClient.fetchQuery(
            batteryPolicySourceQuery(file.entry ?? file.path, {
              serverRules: scoped,
            }),
          );
          return { path: archivePath(file), content: source.content };
        }),
      );
      // Another environment's files come with the policy as that
      // environment follows it.
      const environment =
        files.find((file) => file.kind === "environment")?.environmentId ??
        files.find((file) => file.ownerEnvironmentId)?.ownerEnvironmentId;
      const effective = scoped
        ? null
        : environment
          ? await queryClient.fetchQuery(
              guardrailsEnvironmentEffectivePolicyQuery(environment),
            )
          : await queryClient.fetchQuery(effectivePolicyQuery);
      return [
        ...sources.filter((file): file is ArchiveFile => file !== null),
        ...(effective?.content
          ? [{ path: EFFECTIVE_POLICY_PATH, content: effective.content }]
          : []),
      ];
    },
  };
}

// ============================================================================
// Internal helpers
// ============================================================================

/** The composed document, beside the sources it was composed from. */
const EFFECTIVE_POLICY_PATH = "effective-policy.toml";

/**
 * Where a file goes in the archive. A bundled battery's entry is its bare
 * name, so it gets a file under `batteries/`; an uploaded battery's entry and
 * a repository file are already paths.
 */
function archivePath(file: PolicyFile): string {
  const entry = file.entry ?? file.path;
  if (file.kind !== "battery" || entry.includes("/")) return entry;
  return `batteries/${entry.endsWith(".toml") ? entry : `${entry}.toml`}`;
}
