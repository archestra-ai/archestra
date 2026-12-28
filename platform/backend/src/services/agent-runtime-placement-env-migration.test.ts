import config from "@/config";
import { OrganizationModel } from "@/models";
import { afterEach, describe, expect, test } from "@/test";
import { migrateAgentRuntimePlacementEnv } from "./agent-runtime-placement-env-migration";

describe("migrateAgentRuntimePlacementEnv", () => {
  const previous = {
    namespace: config.agentRuntime.namespace,
    legacyNodePlacementNames:
      config.orchestrator.kubernetes.legacyNodePlacementNames,
  };

  afterEach(() => {
    config.agentRuntime.namespace = previous.namespace;
    config.orchestrator.kubernetes.legacyNodePlacementNames =
      previous.legacyNodePlacementNames;
  });

  test("copies the variables into each organization's defaults once, and keeps what an administrator chose", async ({
    makeOrganization,
  }) => {
    const untouched = await makeOrganization();
    const chosen = await makeOrganization();
    await OrganizationModel.patch(chosen.id, {
      agentRuntimePlacement: "untrusted",
    });
    config.agentRuntime.namespace = "agent-runs";
    config.orchestrator.kubernetes.legacyNodePlacementNames = [
      "agent-runtime",
      "agent-runtime-privileged",
    ];

    await migrateAgentRuntimePlacementEnv();

    expect(await OrganizationModel.getById(untouched.id)).toMatchObject({
      agentRuntimeNamespace: "agent-runs",
      agentRuntimePlacement: "agent-runtime",
      agentRuntimePrivilegedPlacement: "agent-runtime-privileged",
      mcpServerPlacement: null,
    });
    expect(await OrganizationModel.getById(chosen.id)).toMatchObject({
      agentRuntimeNamespace: "agent-runs",
      agentRuntimePlacement: "untrusted",
    });

    // The settings decide from here: a cleared default is not filled again,
    // and a changed variable is not copied.
    await OrganizationModel.patch(untouched.id, {
      agentRuntimeNamespace: null,
    });
    config.agentRuntime.namespace = "elsewhere";
    await migrateAgentRuntimePlacementEnv();
    expect(await OrganizationModel.getById(untouched.id)).toMatchObject({
      agentRuntimeNamespace: null,
      agentRuntimePlacement: "agent-runtime",
    });
  });

  test("copies only what is set, and nothing when no variable is", async ({
    makeOrganization,
  }) => {
    const organization = await makeOrganization();
    config.agentRuntime.namespace = undefined;
    config.orchestrator.kubernetes.legacyNodePlacementNames = [];
    await migrateAgentRuntimePlacementEnv();
    expect(await OrganizationModel.getById(organization.id)).toMatchObject({
      agentRuntimeNamespace: null,
      agentRuntimePlacement: null,
      agentRuntimePrivilegedPlacement: null,
    });

    config.orchestrator.kubernetes.legacyNodePlacementNames = ["agent-runtime"];
    await migrateAgentRuntimePlacementEnv();
    expect(await OrganizationModel.getById(organization.id)).toMatchObject({
      agentRuntimeNamespace: null,
      agentRuntimePlacement: "agent-runtime",
      agentRuntimePrivilegedPlacement: null,
    });
  });
});
