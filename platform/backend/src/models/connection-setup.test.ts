import { CONNECTION_SETUP_TOKEN_TTL_MS } from "@archestra/shared/connection-setup";
import { withDbTransaction } from "@/database";
import ConnectionSetupModel, {
  CONNECTION_SETUP_TOKEN_PREFIX,
} from "@/models/connection-setup";
import { describe, expect, test } from "@/test";

function futureExpiry(): Date {
  return new Date(Date.now() + CONNECTION_SETUP_TOKEN_TTL_MS);
}

describe("ConnectionSetupModel", () => {
  test("create returns a raw token that is never stored", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);

    const { setup, rawToken } = await ConnectionSetupModel.create({
      organizationId: org.id,
      userId: user.id,
      clientId: "claude-code",
      baseUrl: "http://localhost:9000",
      includeSkills: false,
      expiresAt: futureExpiry(),
    });

    expect(rawToken.startsWith(CONNECTION_SETUP_TOKEN_PREFIX)).toBe(true);
    expect(setup.tokenHash).not.toContain(rawToken);
    expect(setup.tokenStart).toBe(rawToken.slice(0, 22));
    expect(setup.consumedAt).toBeNull();
    expect(setup.clientId).toBe("claude-code");
  });

  test("concurrent claims: exactly one wins", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);

    const { rawToken } = await ConnectionSetupModel.create({
      organizationId: org.id,
      userId: user.id,
      clientId: "claude-code",
      baseUrl: "http://localhost:9000",
      includeSkills: false,
      expiresAt: futureExpiry(),
    });

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        withDbTransaction((tx) =>
          ConnectionSetupModel.claimByToken({ rawToken, tx }),
        ),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  test("claim rolls back with the surrounding transaction (token not burned)", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);

    const { rawToken } = await ConnectionSetupModel.create({
      organizationId: org.id,
      userId: user.id,
      clientId: "claude-code",
      baseUrl: "http://localhost:9000",
      includeSkills: false,
      expiresAt: futureExpiry(),
    });

    await expect(
      withDbTransaction(async (tx) => {
        const claimed = await ConnectionSetupModel.claimByToken({
          rawToken,
          tx,
        });
        expect(claimed).not.toBeNull();
        throw new Error("render failed");
      }),
    ).rejects.toThrow("render failed");

    const retry = await withDbTransaction((tx) =>
      ConnectionSetupModel.claimByToken({ rawToken, tx }),
    );
    expect(retry).not.toBeNull();
  });

  test("claimByToken rejects expired and unknown tokens", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);

    const { rawToken } = await ConnectionSetupModel.create({
      organizationId: org.id,
      userId: user.id,
      clientId: "cursor",
      baseUrl: "http://localhost:9000",
      includeSkills: false,
      expiresAt: new Date(Date.now() - 1000),
    });

    const expired = await withDbTransaction((tx) =>
      ConnectionSetupModel.claimByToken({ rawToken, tx }),
    );
    expect(expired).toBeNull();
    // but the row is still discoverable for 404-vs-410 decisions
    expect(await ConnectionSetupModel.findByToken(rawToken)).not.toBeNull();

    const unknown = await withDbTransaction((tx) =>
      ConnectionSetupModel.claimByToken({
        rawToken: `${CONNECTION_SETUP_TOKEN_PREFIX}does-not-exist`,
        tx,
      }),
    );
    expect(unknown).toBeNull();
    expect(
      await ConnectionSetupModel.findByToken(
        `${CONNECTION_SETUP_TOKEN_PREFIX}does-not-exist`,
      ),
    ).toBeNull();
  });
});
