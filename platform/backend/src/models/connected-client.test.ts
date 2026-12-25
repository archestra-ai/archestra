import { ConnectedClientModel, ConnectionSetupModel } from "@/models";
import { beforeEach, describe, expect, test } from "@/test";
import type { ConnectionSetupClientId } from "@/types";

describe("ConnectedClientModel", () => {
  let organizationId: string;

  beforeEach(async ({ makeOrganization }) => {
    organizationId = (await makeOrganization()).id;
  });

  test("lists one entry per redeemed client, ignoring unredeemed setups", async ({
    makeUser,
    makeMember,
  }) => {
    const user = await makeUser();
    await makeMember(user.id, organizationId);
    const first = await redeem(user.id, "claude-code", "macos");
    await redeem(user.id, "claude-code", "linux");
    await redeem(user.id, "codex", "macos");
    await setup(user.id, "cursor");

    const clients = await ConnectedClientModel.listRedeemedForUser({
      organizationId,
      userId: user.id,
    });

    expect(clients.map((c) => c.clientId).sort()).toEqual([
      "claude-code",
      "codex",
    ]);
    const claude = clients.find((c) => c.clientId === "claude-code");
    // The latest setup describes the client; the first one dates it.
    expect(claude?.platform).toBe("linux");
    expect(claude?.connectedAt).toEqual(first.consumedAt);
    expect(claude?.lastConnectedAt.getTime()).toBeGreaterThanOrEqual(
      claude?.connectedAt.getTime() ?? 0,
    );
  });

  test("lists the distinct machines a client is connected on, most recent first", async ({
    makeUser,
    makeMember,
  }) => {
    const user = await makeUser();
    await makeMember(user.id, organizationId);
    await redeem(user.id, "claude-code", "macos", "work-laptop");
    await redeem(user.id, "claude-code", "linux");
    await redeem(user.id, "claude-code", "macos", "home-mac");
    await redeem(user.id, "claude-code", "macos", "work-laptop");
    await redeem(user.id, "codex", "macos");

    const clients = await ConnectedClientModel.listRedeemedForUser({
      organizationId,
      userId: user.id,
    });

    const byId = new Map(clients.map((c) => [c.clientId, c]));
    expect(byId.get("claude-code")?.deviceNames).toEqual([
      "work-laptop",
      "home-mac",
    ]);
    expect(byId.get("codex")?.deviceNames).toEqual([]);
  });

  test("a client is connected while one of its setups is; else it is disconnected on the machines it was on", async ({
    makeUser,
    makeMember,
  }) => {
    const user = await makeUser();
    await makeMember(user.id, organizationId);
    const list = async () =>
      new Map(
        (
          await ConnectedClientModel.listRedeemedForUser({
            organizationId,
            userId: user.id,
          })
        ).map((client) => [client.clientId, client]),
      );
    const disconnect = (id: string, at: string) =>
      ConnectionSetupModel.mergeConnectResult({
        id,
        report: { disconnectedAt: at },
      });
    const older = await redeem(user.id, "claude-code", "macos", "home-mac");
    await ConnectionSetupModel.mergeConnectResult({
      id: older.id,
      report: { parts: [{ part: "tools", label: "Tools", state: "done" }] },
    });
    const newer = await redeem(user.id, "claude-code", "linux", "work-laptop");
    const codex = await redeem(user.id, "codex", "macos", "work-laptop");

    // The newer setup is off its machine: the older one carries the client.
    await disconnect(newer.id, "2026-12-14T10:00:00.000Z");
    let clients = await list();
    expect(clients.get("claude-code")).toMatchObject({
      platform: "macos",
      deviceNames: ["home-mac"],
      lastConnectedAt: older.consumedAt,
      connectedAt: older.consumedAt,
      parts: [{ part: "tools", label: "Tools", state: "done" }],
    });
    expect(clients.get("claude-code")).not.toHaveProperty("disconnectedAt");
    expect(clients.get("codex")).not.toHaveProperty("disconnectedAt");

    // Both are off: the client is disconnected, as its newest setup says.
    await disconnect(older.id, "2026-12-14T11:00:00.000Z");
    await disconnect(codex.id, "2026-12-14T12:00:00.000Z");
    clients = await list();
    expect(clients.get("claude-code")).toMatchObject({
      platform: "linux",
      deviceNames: ["work-laptop", "home-mac"],
      disconnectedAt: "2026-12-14T10:00:00.000Z",
      lastConnectedAt: newer.consumedAt,
      connectedAt: older.consumedAt,
    });
    expect(clients.get("codex")).toMatchObject({
      deviceNames: ["work-laptop"],
      disconnectedAt: "2026-12-14T12:00:00.000Z",
    });

    // Connected again, as an applied result or a fresh plan leaves it.
    await ConnectionSetupModel.mergeConnectResult({
      id: newer.id,
      report: { disconnectedAt: null },
    });
    clients = await list();
    expect(clients.get("claude-code")).toMatchObject({
      deviceNames: ["work-laptop"],
    });
    expect(clients.get("claude-code")).not.toHaveProperty("disconnectedAt");
  });

  async function setup(userId: string, clientId: ConnectionSetupClientId) {
    const { setup: row, rawToken } = await ConnectionSetupModel.create({
      organizationId,
      userId,
      clientId,
      platform: "macos",
      baseUrl: "http://localhost:9000/v1",
      expiresAt: new Date(Date.now() + 60_000),
    });
    return { row, rawToken };
  }

  async function redeem(
    userId: string,
    clientId: ConnectionSetupClientId,
    platform: "macos" | "linux",
    deviceName?: string,
  ) {
    const { rawToken } = await ConnectionSetupModel.create({
      organizationId,
      userId,
      clientId,
      platform,
      deviceName,
      baseUrl: "http://localhost:9000/v1",
      expiresAt: new Date(Date.now() + 60_000),
    });
    // Redeems in one millisecond tie on consumedAt, and the list orders by it.
    await new Promise((resolve) => setTimeout(resolve, 2));
    const claimed = await ConnectionSetupModel.claimByToken({ rawToken });
    if (!claimed) throw new Error("setup was not claimed");
    return claimed;
  }
});
