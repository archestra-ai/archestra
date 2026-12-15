"use client";

import { ClientRedirect } from "@/components/client-redirect";
import { useServerRulesAccess } from "@/lib/openappa-github-sync.query";
import { POLICY_WORKSPACE_PATH } from "@/lib/openappa-policy-views";
import { PolicySourceEditor } from "../_parts/policy-source-editor";

/**
 * The policy of the selected environment: its source and the effective
 * rules. A reader of MCP servers' rules alone has no policy to read, so they
 * are sent to the file workspace, which lists their files.
 */
export function PolicyPage({
  sourceEntry,
  environment,
  focusLine,
}: {
  sourceEntry?: string;
  /** The environment the URL names, by id; the built-in one when left out. */
  environment?: string;
  focusLine?: number;
}) {
  const { scoped } = useServerRulesAccess();
  if (scoped === null) return null;
  if (scoped) return <ClientRedirect to={POLICY_WORKSPACE_PATH} keepQuery />;
  return (
    <PolicySourceEditor
      sourceEntry={sourceEntry}
      environment={environment}
      focusLine={focusLine}
    />
  );
}
