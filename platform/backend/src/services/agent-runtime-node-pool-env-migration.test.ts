import config from "@/config";
import { OrganizationModel } from "@/models";
import { afterEach, describe, expect, test } from "@/test";
import { migrateAgentRuntimeNodePoolEnv } from "./agent-runtime-node-pool-env-migration";

describe("migrateAgentRuntimeNodePoolEnv", () => {
  const previous = {
    namespace: config.agentRuntime.namespace,
    legacyNodePoolNames: config.orchestrator.kubernetes.legacyNodePoolNames,
  };

  afterEach(() => {
    config.agentRuntime.namespace = previous.namespace;
    config.orchestrator.kubernetes.legacyNodePoolNames =
      previous.legacyNodePoolNames;
  });

  test("copies the variables into each organization's defaults once, and keeps what an administrator chose", async ({
    makeOrganization,
  }) => {
    const untouched = await makeOrganization();
    const chosen = await makeOrganization();
    await OrganizationModel.patch(chosen.id, {
      agentRuntimeNodePool: "untrusted",
    });
    config.agentRuntime.namespace = "agent-runs";
    config.orchestrator.kubernetes.legacyNodePoolNames = [
      "agent-runtime",
      "agent-runtime-privileged",
    ];

    await migrateAgentRuntimeNodePoolEnv();

    expect(await OrganizationModel.getById(untouched.id)).toMatchObject({
      agentRuntimeNamespace: "agent-runs",
      agentRuntimeNodePool: "agent-runtime",
      agentRuntimePrivilegedNodePool: "agent-runtime-privileged",
      mcpServerNodePool: null,
    });
    expect(await OrganizationModel.getById(chosen.id)).toMatchObject({
      agentRuntimeNamespace: "agent-runs",
      agentRuntimeNodePool: "untrusted",
    });

    // The settings decide from here: a cleared default is not filled again,
    // and a changed variable is not copied.
    await OrganizationModel.patch(untouched.id, {
      agentRuntimeNamespace: null,
    });
    config.agentRuntime.namespace = "elsewhere";
    await migrateAgentRuntimeNodePoolEnv();
    expect(await OrganizationModel.getById(untouched.id)).toMatchObject({
      agentRuntimeNamespace: null,
      agentRuntimeNodePool: "agent-runtime",
    });
  });

  test("copies only what is set, and nothing when no variable is", async ({
    makeOrganization,
  }) => {
    const organization = await makeOrganization();
    config.agentRuntime.namespace = undefined;
    config.orchestrator.kubernetes.legacyNodePoolNames = [];
    await migrateAgentRuntimeNodePoolEnv();
    expect(await OrganizationModel.getById(organization.id)).toMatchObject({
      agentRuntimeNamespace: null,
      agentRuntimeNodePool: null,
      agentRuntimePrivilegedNodePool: null,
    });

    config.orchestrator.kubernetes.legacyNodePoolNames = ["agent-runtime"];
    await migrateAgentRuntimeNodePoolEnv();
    expect(await OrganizationModel.getById(organization.id)).toMatchObject({
      agentRuntimeNamespace: null,
      agentRuntimeNodePool: "agent-runtime",
      agentRuntimePrivilegedNodePool: null,
    });
  });
});
