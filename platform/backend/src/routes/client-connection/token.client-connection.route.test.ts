import { vi } from "vitest";
import { cacheManager } from "@/cache-manager";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import ConnectionSetupModel from "@/models/connection-setup";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { loopbackProgram } from "@/test/loopback-program";
import type { User } from "@/types";
import routes from "./client-connection.routes";

vi.mock("@/cache-manager");
vi.mock("@/auth");

describe("the loopback sign-in's token exchange", () => {
  let app: FastifyInstanceWithZod;
  let user: User;
  let organizationId: string;
  beforeEach(async ({ makeUser, makeOrganization, makeMember }) => {
    user = await makeUser();
    organizationId = (await makeOrganization()).id;
    await makeMember(user.id, organizationId);
    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      request.user = user;
      request.organizationId = organizationId;
    });
    await app.register(routes);
  });
  afterEach(async () => {
    await app.close();
  });

  async function startAndApprove() {
    const program = loopbackProgram();
    const started = await app.inject({
      method: "POST",
      url: "/api/client-connections",
      payload: {
        clientId: "claude-code",
        platform: "linux",
        ...program.startFields,
      },
    });
    expect(started.statusCode).toBe(200);
    const { id, exchangeKey } = started.json<{
      id: string;
      exchangeKey: string;
    }>();
    const { setup } = await ConnectionSetupModel.create({
      organizationId,
      userId: user.id,
      clientId: "claude-code",
      platform: "linux",
      baseUrl: "http://localhost:3000/v1",
      expiresAt: new Date(Date.now() + 900_000),
    });
    const decision = await app.inject({
      method: "POST",
      url: `/api/client-connections/${id}/decision`,
      payload: { decision: "approve", setupId: setup.id },
    });
    expect(decision.statusCode).toBe(200);
    const redirectTo = decision.json<{ redirectTo: string }>().redirectTo;
    return { program, exchangeKey, redirectTo, setupId: setup.id };
  }

  async function token(payload: object) {
    return app.inject({
      method: "POST",
      url: "/api/client-connections/token",
      payload,
    });
  }

  test.each([
    "http://localhost:43123/callback",
    "https://127.0.0.1:43123/callback",
    "http://127.0.0.1/callback",
    "http://127.0.0.1:80/callback",
    "http://127.0.0.1:043123/callback",
    "http://127.0.0.1:65536/callback",
    "http://127.1:43123/callback",
    "http://127.0.0.1:43123/callback?next=x",
    "http://127.0.0.1:43123/callback#x",
    "http://user@127.0.0.1:43123/callback",
    "http://127.0.0.1:43123",
    // Only the program's own path: no other page of a local server.
    "http://127.0.0.1:43123/",
    "http://127.0.0.1:43123/admin/delete",
    "http://127.0.0.1:43123/callback/x",
    "http://attacker.example:43123/callback",
    "http://127.0.0.1.attacker.example:43123/callback",
  ])("a start with the redirect %s is refused", async (redirectUri) => {
    const response = await app.inject({
      method: "POST",
      url: "/api/client-connections",
      payload: {
        clientId: "claude-code",
        platform: "linux",
        ...loopbackProgram().startFields,
        redirectUri,
      },
    });
    expect(response.statusCode).toBe(400);
  });

  test("the poll of a program from before the loopback sign-in says it needs an update", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/client-connections/poll",
      payload: { deviceCode: "x".repeat(43) },
    });
    expect(response.statusCode).toBe(410);
    expect(response.json().error.message).toBe("Update archestra to sign in.");
  });

  test("a start needs the redirect, an S256 challenge and a state", async () => {
    const fields = loopbackProgram().startFields;
    for (const payload of [
      { redirectUri: fields.redirectUri, state: fields.state },
      { ...fields, codeChallenge: "plain-verifier" },
      { ...fields, state: "short" },
      { codeChallenge: fields.codeChallenge, state: fields.state },
    ]) {
      const response = await app.inject({
        method: "POST",
        url: "/api/client-connections",
        payload: { clientId: "claude-code", platform: "linux", ...payload },
      });
      expect(response.statusCode).toBe(400);
    }
    const ipv6 = await app.inject({
      method: "POST",
      url: "/api/client-connections",
      payload: {
        clientId: "claude-code",
        platform: "linux",
        ...fields,
        redirectUri: "http://[::1]:43123/callback",
      },
    });
    expect(ipv6.statusCode).toBe(200);
    expect(ipv6.json()).not.toHaveProperty("deviceCode");
    expect(ipv6.json()).not.toHaveProperty("userCode");
  });

  test("the code works once, with the program's verifier and exchange key", async () => {
    const approved = await startAndApprove();
    const body = approved.program.tokenBody(
      approved.redirectTo,
      approved.exchangeKey,
    );
    const exchanged = await token(body);
    expect(exchanged.statusCode).toBe(200);
    expect(exchanged.headers["cache-control"]).toBe("no-store");
    const { deviceCode } = exchanged.json<{ deviceCode: string }>();
    expect(exchanged.json()).toEqual({ status: "approved", deviceCode });
    expect(deviceCode).not.toBe(approved.exchangeKey);
    expect(
      (await ConnectionSetupModel.findByToken(`archestra_con_${deviceCode}`))
        ?.id,
    ).toBe(approved.setupId);
    expect((await token(body)).statusCode).toBe(400);
  });

  test("a wrong verifier is refused, and uses the code up", async () => {
    const approved = await startAndApprove();
    const body = approved.program.tokenBody(
      approved.redirectTo,
      approved.exchangeKey,
    );
    const wrong = await token({
      ...body,
      codeVerifier: loopbackProgram().codeVerifier,
    });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json().error.message).toBe(
      "This sign-in expired or was already used. Run archestra login again.",
    );
    expect((await token(body)).statusCode).toBe(400);
  });

  test("a wrong exchange key is refused", async () => {
    const approved = await startAndApprove();
    const other = await startAndApprove();
    expect(
      (
        await token(
          approved.program.tokenBody(approved.redirectTo, other.exchangeKey),
        )
      ).statusCode,
    ).toBe(400);
  });

  test("whoever holds only the start's answer cannot redeem the approval", async () => {
    // A request started elsewhere and approved by someone sent its link:
    // the code went to the approver's loopback address, never to the starter.
    const approved = await startAndApprove();
    const grant = await app.inject({
      method: "POST",
      url: "/api/client-connections/grant",
      payload: { deviceCode: approved.exchangeKey },
    });
    expect(grant.statusCode).toBe(410);
    expect(
      await ConnectionSetupModel.findByToken(
        `archestra_con_${approved.exchangeKey}`,
      ),
    ).toBeNull();
    // A code from another request does not open this one.
    const other = await startAndApprove();
    expect(
      (
        await token({
          ...other.program.tokenBody(other.redirectTo, approved.exchangeKey),
          codeVerifier: approved.program.codeVerifier,
        })
      ).statusCode,
    ).toBe(400);
  });

  test("a cache fault is unavailable and does not leak the code", async () => {
    const approved = await startAndApprove();
    const body = approved.program.tokenBody(
      approved.redirectTo,
      approved.exchangeKey,
    );
    const fault = vi
      .spyOn(cacheManager, "getAndDelete")
      .mockRejectedValueOnce(
        new Error(`ECONNRESET keyv:client-connection-code-${body.code}`),
      );
    const response = await token(body);
    fault.mockRestore();
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain(body.code);
    expect(response.body).not.toContain("client-connection");
    expect((await token(body)).statusCode).toBe(200);
  });
});
