import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";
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
import { usePolicyDownload } from "./use-policy-download";
import type { PolicyWorkspace } from "./use-policy-workspace";

describe("usePolicyDownload", () => {
  it("zips every policy file at its path, with the effective policy beside them", async () => {
    const client = cachedClient();
    client.setQueryData(guardrailsPolicyQuery.queryKey, {
      content: "root",
    } as never);
    client.setQueryData(batteryPolicySourceQuery("github").queryKey, {
      entry: "github",
      name: "github",
      kind: "battery",
      content: "bundled battery",
    });
    client.setQueryData(
      batteryPolicySourceQuery("batteries/team/appa.toml").queryKey,
      {
        entry: "batteries/team/appa.toml",
        name: "team",
        kind: "battery",
        content: "uploaded battery",
      },
    );
    client.setQueryData(
      batteryPolicySourceQuery("rules/internal.toml").queryKey,
      {
        entry: "rules/internal.toml",
        name: "rules/internal.toml",
        kind: "repository",
        content: "repository file",
      },
    );
    client.setQueryData(effectivePolicyQuery.queryKey, {
      content: "composed",
    } as never);

    const download = renderDownload(client, {
      files: [
        file({ kind: "root", path: "appa.toml", entry: null }),
        file({ kind: "battery", entry: "github" }),
        file({ kind: "battery", entry: "batteries/team/appa.toml" }),
        // An unavailable battery has no source to read.
        file({ kind: "battery", entry: "slack", disabled: true }),
        file({ kind: "repository", entry: "rules/internal.toml" }),
        file({ kind: "validation", entry: "traces/deploy.json" }),
      ],
      validations: {
        files: [
          { path: "traces/deploy.json", content: "trace" },
          // Another environment's validation is not among the files listed.
          { path: "environments/Production/merge.appa", content: "merge" },
        ],
      },
    });

    expect(download?.name).toBe("openappa-policy");
    expect(await download?.files()).toEqual([
      { path: "appa.toml", content: "root" },
      { path: "batteries/github.toml", content: "bundled battery" },
      { path: "batteries/team/appa.toml", content: "uploaded battery" },
      { path: "rules/internal.toml", content: "repository file" },
      { path: "traces/deploy.json", content: "trace" },
      { path: "effective-policy.toml", content: "composed" },
    ]);
  });

  it("zips another environment's own rules, the files of its folder and its validations, with the policy as that environment follows it, and no rules file for one that has none", async () => {
    const client = cachedClient();
    client.setQueryData(
      guardrailsEnvironmentPolicyQuery("env-production").queryKey,
      { content: "production rules" } as never,
    );
    client.setQueryData(
      guardrailsEnvironmentPolicyQuery("env-staging").queryKey,
      { content: "" } as never,
    );
    // The policy every environment composes is not what one of them follows.
    client.setQueryData(effectivePolicyQuery.queryKey, {
      content: "composed",
    } as never);
    client.setQueryData(
      guardrailsEnvironmentEffectivePolicyQuery("env-production").queryKey,
      { content: "as Production follows it" },
    );
    client.setQueryData(
      guardrailsEnvironmentEffectivePolicyQuery("env-staging").queryKey,
      { content: "as Staging follows it" },
    );
    client.setQueryData(
      guardrailsEnvironmentPolicyFilesQuery("env-production").queryKey,
      [
        {
          path: "environments/Production/mcp/payments_api.toml",
          name: "mcp/payments_api.toml",
          content: "production server rules",
          mcpServerRules: true,
        },
      ] as never,
    );
    const rulesOf = (environmentId: string, name: string) =>
      file({
        kind: "environment",
        entry: null,
        path: `environments/${name}/appa.toml`,
        environmentId,
      });
    const validations = {
      files: [
        { path: "traces/deploy.json", content: "trace" },
        { path: "environments/Production/merge.appa", content: "merge" },
      ],
    };

    const withRules = renderDownload(client, {
      files: [
        rulesOf("env-production", "Production"),
        // A file of its folder is read with the environment's own files,
        // not among the files the policy includes.
        file({
          kind: "repository",
          entry: "environments/Production/mcp/payments_api.toml",
          ownerEnvironmentId: "env-production",
        }),
        file({
          kind: "validation",
          entry: "validation:environments/Production/merge.appa",
          path: "environments/Production/merge.appa",
        }),
      ],
      validations,
    });
    expect(await withRules?.files()).toEqual([
      {
        path: "environments/Production/appa.toml",
        content: "production rules",
      },
      {
        path: "environments/Production/mcp/payments_api.toml",
        content: "production server rules",
      },
      { path: "environments/Production/merge.appa", content: "merge" },
      { path: "effective-policy.toml", content: "as Production follows it" },
    ]);

    const withoutRules = renderDownload(client, {
      files: [rulesOf("env-staging", "Staging")],
      validations,
    });
    expect(await withoutRules?.files()).toEqual([
      { path: "effective-policy.toml", content: "as Staging follows it" },
    ]);
  });

  it("gives a reader of MCP servers' rules only their rules files", async () => {
    const client = cachedClient();
    client.setQueryData(
      batteryPolicySourceQuery("mcp/github.toml", { serverRules: true })
        .queryKey,
      {
        entry: "mcp/github.toml",
        name: "mcp/github.toml",
        kind: "repository",
        content: "server rules",
      },
    );

    const download = renderDownload(client, {
      scoped: true,
      files: [file({ kind: "repository", entry: "mcp/github.toml" })],
      validations: null,
    });

    expect(download?.name).toBe("mcp-server-rules");
    expect(await download?.files()).toEqual([
      { path: "mcp/github.toml", content: "server rules" },
    ]);
  });

  it("offers nothing while the reader's access is unknown", () => {
    const download = renderDownload(cachedClient(), {
      isPending: true,
      files: [],
      validations: null,
    });
    expect(download).toBeNull();
  });
});

// Cached answers never go stale, so the hook reads them instead of fetching.
function cachedClient() {
  return new QueryClient({
    defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY } },
  });
}

function renderDownload(
  client: QueryClient,
  workspace: {
    files: PolicyFile[];
    validations: { files: { path: string; content: string }[] } | null;
    scoped?: boolean;
    isPending?: boolean;
  },
) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(
    () =>
      usePolicyDownload({
        scoped: false,
        isPending: false,
        ...workspace,
      } as unknown as PolicyWorkspace),
    { wrapper },
  );
  return result.current;
}

function file(
  overrides: Pick<PolicyFile, "kind" | "entry"> & Partial<PolicyFile>,
): PolicyFile {
  const path = overrides.path ?? overrides.entry ?? "";
  return {
    key: path,
    path,
    name: path.slice(path.lastIndexOf("/") + 1),
    label: path,
    disabled: false,
    ...overrides,
  };
}
