import { describe, expect, test } from "@/test";
import ExternalMcpSkillSessionPinModel from "./external-mcp-skill-session-pin";

const URI = "skill://ops/refund-policy/SKILL.md";
const digest = (letter: string) => `sha256:${letter.repeat(64)}`;

describe("ExternalMcpSkillSessionPinModel", () => {
  test("a session keeps the version it loaded first, whatever is pinned later", async ({
    makeInternalAgent,
    makeMcpServer,
  }) => {
    const agent = await makeInternalAgent();
    const server = await makeMcpServer();
    const scope = {
      organizationId: agent.organizationId,
      agentId: agent.id,
      principal: "user-1",
      sessionKey: "session-a",
      mcpServerId: server.id,
      uri: URI,
    };
    expect(await ExternalMcpSkillSessionPinModel.find(scope)).toBeNull();

    const first = await ExternalMcpSkillSessionPinModel.pin({
      ...scope,
      manifestDigest: digest("a"),
      resources: [{ uri: URI, digest: digest("a") }],
    });
    const second = await ExternalMcpSkillSessionPinModel.pin({
      ...scope,
      manifestDigest: digest("b"),
      resources: [{ uri: URI, digest: digest("b") }],
    });

    expect(first.manifestDigest).toBe(digest("a"));
    expect(second).toEqual(first);
    expect(await ExternalMcpSkillSessionPinModel.find(scope)).toEqual(first);
  });

  test("another session, principal or agent with the same session ID has its own pin", async ({
    makeInternalAgent,
    makeMcpServer,
  }) => {
    const agent = await makeInternalAgent();
    const otherAgent = await makeInternalAgent({
      organizationId: agent.organizationId,
    });
    const server = await makeMcpServer();
    const scope = {
      organizationId: agent.organizationId,
      agentId: agent.id,
      principal: "user-1",
      sessionKey: "session-a",
      mcpServerId: server.id,
      uri: URI,
    };
    await ExternalMcpSkillSessionPinModel.pin({
      ...scope,
      manifestDigest: digest("a"),
      resources: [],
    });

    for (const other of [
      { ...scope, sessionKey: "session-b" },
      { ...scope, principal: "user-2" },
      { ...scope, agentId: otherAgent.id },
    ]) {
      expect(await ExternalMcpSkillSessionPinModel.find(other)).toBeNull();
      const pinned = await ExternalMcpSkillSessionPinModel.pin({
        ...other,
        manifestDigest: digest("b"),
        resources: [],
      });
      expect(pinned.manifestDigest).toBe(digest("b"));
    }
    expect(
      (await ExternalMcpSkillSessionPinModel.find(scope))?.manifestDigest,
    ).toBe(digest("a"));
  });
});
