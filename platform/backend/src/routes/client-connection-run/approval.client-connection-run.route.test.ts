import { vi } from "vitest";
import { userHasPermission } from "@/auth";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import ConnectionSetupModel from "@/models/connection-setup";
import {
  CONNECT_PLAN_BUILDERS,
  type ConnectPlanBuilder,
} from "@/services/agent-connection-setup/plans";
import { connectTicket } from "@/services/connect-tickets";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import {
  type ConnectionSetupClientId,
  readConnectionSetupResult,
  type User,
} from "@/types";
import clientConnectionRoutes from "../client-connection/client-connection.routes";
import routes from "./client-connection-run.routes";

vi.mock("@/auth");
// The real cache: runs are shared by every replica through it.
setupTestCacheManager();

/**
 * The program's side, mocked: it takes the run from the link, names it at
 * the start of the approval, redeems the plan and reports the result.
 */
describe("connect runs: the page follows the approval and the result", () => {
  let app: FastifyInstanceWithZod;
  const claudeCodeBuilder = CONNECT_PLAN_BUILDERS["claude-code"];
  const codexBuilder = CONNECT_PLAN_BUILDERS.codex;
  let user: User;
  let viewer: User;
  let organizationId: string;
  beforeEach(async ({ makeUser, makeOrganization, makeMember }) => {
    user = await makeUser();
    viewer = user;
    organizationId = (await makeOrganization()).id;
    await makeMember(user.id, organizationId);
    vi.mocked(userHasPermission).mockResolvedValue(true);
    CONNECT_PLAN_BUILDERS["claude-code"] = testBuilder;
    CONNECT_PLAN_BUILDERS.codex = testBuilder;
    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      request.user = viewer;
      request.organizationId = organizationId;
    });
    registerAuditLogHook(app);
    await app.register(routes);
    await app.register(clientConnectionRoutes);
  });
  afterEach(async () => {
    CONNECT_PLAN_BUILDERS["claude-code"] = claudeCodeBuilder;
    CONNECT_PLAN_BUILDERS.codex = codexBuilder;
    vi.useRealTimers();
    await app.close();
  });

  /** `choices`: what the page's "Choose what to include" asked for. */
  async function takenRun(
    clientId: ConnectionSetupClientId = "claude-code",
    choices: Record<string, unknown> = {},
  ) {
    const made = await app.inject({
      method: "POST",
      url: "/api/client-connections/runs",
      payload: { clientId, platform: "windows", ...choices },
    });
    expect(made.statusCode, made.body).toBe(200);
    const { id } = made.json<{ id: string }>();
    const taken = await app.inject({
      method: "POST",
      url: "/api/client-connections/runs/take",
      payload: { run: id },
    });
    expect(taken.statusCode, taken.body).toBe(200);
    return id;
  }
  async function startApproval(payload: Record<string, unknown>) {
    const response = await app.inject({
      method: "POST",
      url: "/api/client-connections",
      payload: {
        clients: [{ clientId: "claude-code", mode: "new" }],
        platform: "windows",
        deviceName: "work-laptop",
        programVersion: "0.2.0",
        ...payload,
      },
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<{ id: string; deviceCode: string }>();
  }
  async function newSetup(clientId: ConnectionSetupClientId = "claude-code") {
    const { setup } = await ConnectionSetupModel.create({
      organizationId,
      userId: user.id,
      clientId,
      platform: "windows",
      baseUrl: "http://localhost:3000/v1",
      expiresAt: new Date(Date.now() + 900_000),
    });
    return setup;
  }
  function decide(id: string, body: Record<string, unknown>) {
    return app.inject({
      method: "POST",
      url: `/api/client-connections/${id}/decision`,
      payload: body,
    });
  }
  async function revokeTokenOf(deviceCode: string) {
    const response = await app.inject({
      method: "POST",
      url: "/api/client-connections/plan",
      payload: {
        ticket: connectTicket({ deviceCode, clientId: "claude-code" }),
        programVersion: "0.2.0",
      },
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<{ plan: { revokeToken: string } }>().plan.revokeToken;
  }
  function report(payload: Record<string, unknown>) {
    return app.inject({
      method: "POST",
      url: "/api/client-connections/result",
      payload,
    });
  }
  async function runOf(id: string) {
    const response = await app.inject({
      url: `/api/client-connections/runs/${id}`,
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<{
      state: string;
      approval?: { expiresAt: string };
      approvedByAnotherAccount?: true;
      plan?: { signIn: { howTo: string } | null };
      result?: Record<string, unknown>;
    }>();
  }

  test("taken, then the approval, the setup, the parts and the sign-in", async () => {
    const run = await takenRun();
    const request = await startApproval({ run });
    const waiting = await runOf(run);
    expect(waiting.state).toBe("approval");
    expect(waiting.approval?.expiresAt).toEqual(expect.any(String));

    const setup = await newSetup();
    const approved = await decide(request.id, {
      decision: "approve",
      setups: [{ clientId: "claude-code", setupId: setup.id }],
    });
    expect(approved.statusCode, approved.body).toBe(200);
    expect(await runOf(run)).toEqual(
      expect.objectContaining({ state: "working" }),
    );
    expect((await runOf(run)).result).toBeUndefined();
    expect((await runOf(run)).plan).toBeUndefined();

    // The plan says that a sign-in to the gateway ends this connect, and the
    // setup keeps how to do it by hand.
    const token = await revokeTokenOf(request.deviceCode);
    expect((await runOf(run)).plan).toEqual({
      signIn: { howTo: "Start the app and sign in to the gateway." },
    });
    expect(
      readConnectionSetupResult(
        (await ConnectionSetupModel.findById(setup.id))?.connectResult,
      ),
    ).toEqual({ signInHowTo: "Start the app and sign in to the gateway." });
    const parts = [
      { part: "tools", label: "Tools", state: "done" },
      {
        part: "plugins",
        label: "Plugins",
        state: "needs_step",
        detail: "Install the plugin in the app.",
      },
    ];
    const first = await report({
      token,
      outcome: "applied",
      parts,
      signIn: { state: "needed" },
    });
    expect(first.statusCode, first.body).toBe(204);
    const setUp = await runOf(run);
    expect(setUp.state).toBe("done");
    expect(setUp.result).toEqual({
      clientId: "claude-code",
      outcome: "applied",
      parts,
      signIn: { state: "needed" },
      reportedAt: expect.any(String),
    });

    // The second report, after the sign-in: only the sign-in changes.
    expect(
      (
        await report({
          token,
          outcome: "applied",
          signIn: { state: "done", at: "2026-12-12T10:00:00Z" },
        })
      ).statusCode,
    ).toBe(204);
    expect((await runOf(run)).result).toEqual(
      expect.objectContaining({
        parts,
        signIn: { state: "done", at: "2026-12-12T10:00:00Z" },
      }),
    );
  });

  test("the approval starts the run's app from the page's choices", async () => {
    const run = await takenRun("claude-code", {
      exclude: ["proxy"],
      gateway: "my-gateway",
      plugins: ["review"],
    });
    const request = await startApproval({
      run,
      clients: [
        { clientId: "claude-code", mode: "update" },
        { clientId: "codex", mode: "new" },
      ],
    });
    const review = await app.inject({
      url: `/api/client-connections/${request.id}`,
    });
    expect(review.statusCode, review.body).toBe(200);
    expect(review.json().clients).toEqual([
      expect.objectContaining({
        clientId: "claude-code",
        fromPage: {
          exclude: ["proxy"],
          gateway: "my-gateway",
          plugins: ["review"],
        },
      }),
      expect.objectContaining({ clientId: "codex", fromPage: null }),
    ]);

    // A run that names no choices leaves the row where it starts.
    const plain = await takenRun();
    const plainRequest = await startApproval({ run: plain });
    const plainReview = await app.inject({
      url: `/api/client-connections/${plainRequest.id}`,
    });
    expect(plainReview.json().clients).toEqual([
      expect.objectContaining({ clientId: "claude-code", fromPage: null }),
    ]);
  });

  test("an app the program names parts for starts from them; the page's choices win", async () => {
    const request = await startApproval({
      clients: [
        { clientId: "claude-code", mode: "update", exclude: ["skills"] },
        { clientId: "codex", mode: "new" },
      ],
    });
    const review = await app.inject({
      url: `/api/client-connections/${request.id}`,
    });
    expect(review.statusCode, review.body).toBe(200);
    const [claude, codex] = review.json().clients;
    expect(claude).toEqual(
      expect.objectContaining({
        clientId: "claude-code",
        fromPage: null,
        fromProgram: { exclude: ["skills"] },
      }),
    );
    expect(codex.fromProgram).toBeUndefined();

    // The run of the Connect page names the app: its choices win.
    const run = await takenRun("claude-code", { exclude: ["proxy"] });
    const fromPage = await startApproval({
      run,
      clients: [
        { clientId: "claude-code", mode: "update", exclude: ["skills"] },
      ],
    });
    const pageReview = await app.inject({
      url: `/api/client-connections/${fromPage.id}`,
    });
    const [onlyPage] = pageReview.json().clients;
    expect(onlyPage.fromPage).toEqual({
      exclude: ["proxy"],
      gateway: null,
      plugins: null,
    });
    expect(onlyPage.fromProgram).toBeUndefined();

    // An unknown part is refused: the body is strict.
    const unknown = await app.inject({
      method: "POST",
      url: "/api/client-connections",
      payload: {
        clients: [
          { clientId: "claude-code", mode: "new", exclude: ["launch"] },
        ],
        platform: "windows",
      },
    });
    expect(unknown.statusCode).toBe(400);
  });

  test("a failed setup fails the run; a program of before reports no parts", async () => {
    const run = await takenRun();
    const request = await startApproval({ run });
    const setup = await newSetup();
    await decide(request.id, {
      decision: "approve",
      setups: [{ clientId: "claude-code", setupId: setup.id }],
    });
    const token = await revokeTokenOf(request.deviceCode);
    expect((await report({ token, outcome: "failed" })).statusCode).toBe(204);
    expect(await runOf(run)).toEqual(
      expect.objectContaining({
        state: "failed",
        result: {
          clientId: "claude-code",
          outcome: "failed",
          reportedAt: expect.any(String),
        },
      }),
    );
  });

  test("a denial, or an approval without the run's app, declines the run", async () => {
    const denied = await takenRun();
    const deniedRequest = await startApproval({ run: denied });
    expect(
      (await decide(deniedRequest.id, { decision: "deny" })).statusCode,
    ).toBe(200);
    expect((await runOf(denied)).state).toBe("declined");

    const leftOut = await takenRun();
    const leftOutRequest = await startApproval({
      run: leftOut,
      clients: [
        { clientId: "claude-code", mode: "new" },
        { clientId: "codex", mode: "new" },
      ],
    });
    const codex = await newSetup("codex");
    expect(
      (
        await decide(leftOutRequest.id, {
          decision: "approve",
          setups: [{ clientId: "codex", setupId: codex.id }],
        })
      ).statusCode,
    ).toBe(200);
    expect((await runOf(leftOut)).state).toBe("declined");
  });

  test("an approval that expires expires the run", async () => {
    const run = await takenRun();
    await startApproval({ run });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 10 * 60_000 + 1000);
    expect((await runOf(run)).state).toBe("expired");
  });

  test("a run follows no approval it does not fit, and never blocks one", async () => {
    // Not taken: the program did not take it from the page.
    const made = await app.inject({
      method: "POST",
      url: "/api/client-connections/runs",
      payload: { clientId: "claude-code", platform: "windows" },
    });
    const notTaken = made.json<{ id: string }>().id;
    await startApproval({ run: notTaken });
    expect((await runOf(notTaken)).state).toBe("waiting");

    // Another app, another system, an unknown run: the approval starts.
    const forCodex = await takenRun("codex");
    await startApproval({ run: forCodex });
    expect((await runOf(forCodex)).state).toBe("taken");
    const otherSystem = await takenRun();
    await startApproval({ run: otherSystem, platform: "linux" });
    expect((await runOf(otherSystem)).state).toBe("taken");
    await startApproval({ run: "0".repeat(32) });

    // Followed once only.
    const run = await takenRun();
    await startApproval({ run });
    const second = await startApproval({ run });
    const setup = await newSetup();
    await decide(second.id, {
      decision: "approve",
      setups: [{ clientId: "claude-code", setupId: setup.id }],
    });
    expect((await runOf(run)).state).toBe("approval");
  });

  test("another account's decision ends the run for its own user", async ({
    makeUser,
    makeMember,
  }) => {
    const other = await makeUser();
    await makeMember(other.id, organizationId);

    // Another account approves: the app connects to that account.
    const run = await takenRun();
    const request = await startApproval({ run });
    const { setup } = await ConnectionSetupModel.create({
      organizationId,
      userId: other.id,
      clientId: "claude-code",
      platform: "windows",
      baseUrl: "http://localhost:3000/v1",
      expiresAt: new Date(Date.now() + 900_000),
    });
    viewer = other;
    const approved = await decide(request.id, {
      decision: "approve",
      setups: [{ clientId: "claude-code", setupId: setup.id }],
    });
    expect(approved.statusCode, approved.body).toBe(200);
    viewer = user;
    expect(await runOf(run)).toEqual(
      expect.objectContaining({
        state: "declined",
        approvedByAnotherAccount: true,
      }),
    );

    // Another account denies: nothing changes on the computer.
    const denied = await takenRun();
    const deniedRequest = await startApproval({ run: denied });
    viewer = other;
    expect(
      (await decide(deniedRequest.id, { decision: "deny" })).statusCode,
    ).toBe(200);
    viewer = user;
    const read = await runOf(denied);
    expect(read.state).toBe("declined");
    expect(read.approvedByAnotherAccount).toBeUndefined();
  });

  test("a batch start with a malformed run is refused", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/client-connections",
      payload: {
        clients: [{ clientId: "claude-code", mode: "new" }],
        platform: "windows",
        run: "not-a-run",
      },
    });
    expect(response.statusCode).toBe(400);
  });
});

const testBuilder: ConnectPlanBuilder = ({ plan }) => ({
  ...plan,
  needsGit: false,
  steps: [{ id: "note", type: "note", level: "ok", text: "Connected." }],
  ending: {
    parts: [],
    signIn:
      plan.clientId === "claude-code"
        ? { argv: null, howTo: "Start the app and sign in to the gateway." }
        : null,
    launch: null,
    notes: [],
  },
});
