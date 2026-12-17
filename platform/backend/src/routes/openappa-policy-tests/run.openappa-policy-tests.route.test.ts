import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { ARCHESTRA_MCP_CATALOG_ID } from "@archestra/shared";
import { eq } from "drizzle-orm";
import { vi } from "vitest";
import { WebSocket as WS } from "ws";
import config from "@/config";
import db, { schema } from "@/database";
import EnvironmentModel from "@/models/environment";
import GuardrailsEnvironmentPolicyModel from "@/models/guardrails-environment-policy";
import GuardrailsPolicyModel from "@/models/guardrails-policy";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import OpenAppaGithubSyncModel from "@/models/openappa-github-sync";
import OpenAppaPolicyTestsModel from "@/models/openappa-policy-tests";
import ToolModel from "@/models/tool";
import { openappaBatteriesService } from "@/openappa/batteries";
import {
  type OpenappaReplayOwner,
  openappaReplayOwner,
} from "@/openappa/replay-owner";
import {
  GUARDRAILS_NOOP_ANNOTATOR_PATH,
  OPENAPPA_ARCHESTRA_ANNOTATOR_PATH,
} from "@/routes/route-paths";
import {
  guardrailsPolicyService,
  initialPolicy,
} from "@/services/guardrails-policy";
import { beforeEach, describe, expect, onTestFinished, test } from "@/test";
import { useRouteTestApp } from "@/test/route-test-app";
import websocketService from "@/websocket";
import routes from "./openappa-policy-tests.routes";

const content = `[policy]
version = 2
[[policy.tool]]
name = 'files__read'
delta = { trust = 'suspicious' }
[[policy.tool]]
name = 'mail__send'
delta = {}
requires = { trust = 'trusted' }
`;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const files = [
  {
    path: "traces/tainted.appa",
    content: "mcp/files/read {}\nexpect allow\nmcp/mail/send {}\nexpect deny\n",
  },
  { path: "traces/fresh.appa", content: "mcp/mail/send {}\nexpect allow\n" },
  { path: "traces/mismatch.appa", content: "mcp/mail/send {}\nexpect deny\n" },
];
describe("policy replay runs", () => {
  const ctx = useRouteTestApp(routes);
  beforeEach(async () => {
    config.openappa.enabled = true;
    await GuardrailsPolicyModel.save({
      organizationId: ctx.organizationId,
      content,
      contentHash: hash(content),
      updatedBy: ctx.user.id,
      expectedRevision: 0,
    });
  });
  async function saveFiles(scenarios = files) {
    const saved = await ctx.app.inject({
      method: "PUT",
      url: "/api/openappa/policy-tests",
      payload: { files: scenarios, expectedVersion: "empty" },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    return saved.json().version as string;
  }
  test("a disabled Git validation directory rejects both saved runs and editor previews", async () => {
    await OpenAppaGithubSyncModel.save(ctx.organizationId, {
      repo: "example/policy",
      path: "appa.toml",
      ref: "main",
      interval: "1h",
      githubPatId: null,
      githubAppConfigId: null,
      validationDirectory: "",
    });
    const collection = await ctx.app.inject({
      method: "GET",
      url: "/api/openappa/policy-tests",
    });
    for (const action of ["run", "preview"]) {
      const response = await ctx.app.inject({
        method: "POST",
        url: `/api/openappa/policy-tests/${action}`,
        payload: {
          files: [files[0]],
          sourceVersion: collection.json().version,
        },
      });
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json().error.message).toContain("Validation is disabled");
    }
    expect(
      await OpenAppaPolicyTestsModel.listRuns(ctx.organizationId),
    ).toHaveLength(0);
    await OpenAppaGithubSyncModel.setInterval(ctx.organizationId, null);
    const local = await ctx.app.inject({
      method: "GET",
      url: "/api/openappa/policy-tests",
    });
    expect(local.json()).toMatchObject({
      source: "local",
      directory: "traces",
      activeDirectory: "traces",
    });
  });
  test("editor preview uses real replay without creating or replacing a saved suite run", async () => {
    const sourceVersion = await saveFiles();
    const suite = await ctx.app.inject({
      method: "POST",
      url: "/api/openappa/policy-tests/run",
      payload: { files, sourceVersion },
    });
    expect(suite.statusCode, suite.body).toBe(200);
    const before = await ctx.app.inject({
      method: "GET",
      url: "/api/openappa/policy-tests/runs",
    });
    const draft = { ...files[1], content: "mcp/mail/send {}\nexpect deny\n" };
    const preview = await ctx.app.inject({
      method: "POST",
      url: "/api/openappa/policy-tests/preview",
      payload: { files: [draft], sourceVersion },
    });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json()).toMatchObject({
      draft: true,
      validation: { valid: true },
      files: [
        {
          path: draft.path,
          status: "failed",
          steps: [{ expected: "deny", actual: "allow", status: "failed" }],
        },
      ],
    });
    expect(preview.json()).not.toHaveProperty("id");
    const after = await ctx.app.inject({
      method: "GET",
      url: "/api/openappa/policy-tests/runs",
    });
    expect(after.json()).toEqual(before.json());
    expect(
      await OpenAppaPolicyTestsModel.listRuns(ctx.organizationId),
    ).toHaveLength(1);
    expect(
      (await OpenAppaPolicyTestsModel.find(ctx.organizationId))?.files,
    ).toEqual(files);
  });
  /** Open sockets on this replica, as the WebSocket server would hold them. */
  function openSockets(
    owners: { userId: string; organizationId: string }[],
  ): unknown[][] {
    const service = websocketService as unknown as {
      wss: { clients: Set<WS> } | null;
      clientContexts: Map<
        WS,
        (typeof owners)[number] & { userIsMcpServerAdmin: boolean }
      >;
    };
    const previous = service.wss;
    const sockets = owners.map((owner) => {
      const received: unknown[] = [];
      const socket = {
        readyState: WS.OPEN,
        send: (raw: string) => received.push(JSON.parse(raw)),
      } as unknown as WS;
      service.clientContexts.set(socket, {
        ...owner,
        userIsMcpServerAdmin: false,
      });
      return { socket, received };
    });
    service.wss = { clients: new Set(sockets.map(({ socket }) => socket)) };
    onTestFinished(() => {
      service.wss = previous;
      for (const { socket } of sockets) service.clientContexts.delete(socket);
    });
    return sockets.map(({ received }) => received);
  }
  test("a run with a progress token streams each file to the requesting user and stores its duration", async ({
    makeUser,
  }) => {
    const sourceVersion = await saveFiles();
    const other = await makeUser();
    const [own, foreign] = openSockets([
      { userId: ctx.user.id, organizationId: ctx.organizationId },
      { userId: other.id, organizationId: ctx.organizationId },
    ]);
    const token = randomUUID();
    const response = await ctx.app.inject({
      method: "POST",
      url: "/api/openappa/policy-tests/run",
      payload: { files, sourceVersion, progressToken: token },
    });
    expect(response.statusCode, response.body).toBe(200);
    const run = response.json();
    for (const file of run.files) expect(file.durationMs).toBeTypeOf("number");
    const [stored] = await OpenAppaPolicyTestsModel.listRuns(
      ctx.organizationId,
    );
    expect(
      (stored.result.files as { durationMs?: number }[]).map(
        (file) => file.durationMs,
      ),
    ).toEqual(run.files.map((file: { durationMs: number }) => file.durationMs));

    expect(foreign).toEqual([]);
    const payloads = own.map(
      (message) => (message as { type: string; payload: unknown }).payload,
    );
    expect(
      own.every(
        (message) =>
          (message as { type: string }).type === "openappa_validation_progress",
      ),
    ).toBe(true);
    expect(payloads).toEqual([
      { token, phase: "started", paths: files.map((file) => file.path) },
      ...run.files.flatMap(
        (file: { path: string; durationMs: number; status: string }) => [
          { token, phase: "file_started", path: file.path },
          expect.objectContaining({
            token,
            phase: "file_finished",
            path: file.path,
            status: file.status,
            durationMs: file.durationMs,
          }),
        ],
      ),
      { token, phase: "finished", runId: run.id },
    ]);
    expect(payloads[6]).toMatchObject({
      status: "failed",
      assertionCount: 1,
      steps: [{ expected: "deny", actual: "allow", status: "failed" }],
    });

    const quiet = await ctx.app.inject({
      method: "POST",
      url: "/api/openappa/policy-tests/run",
      payload: { files, sourceVersion },
    });
    expect(quiet.statusCode, quiet.body).toBe(200);
    expect(own).toHaveLength(payloads.length);
  });
  test("a run that cannot be recorded finishes its progress without a run id", async () => {
    await saveFiles();
    const [own] = openSockets([
      { userId: ctx.user.id, organizationId: ctx.organizationId },
    ]);
    const token = randomUUID();
    const response = await ctx.app.inject({
      method: "POST",
      url: "/api/openappa/policy-tests/run",
      payload: { files, sourceVersion: "stale", progressToken: token },
    });
    expect(response.statusCode, response.body).toBe(409);
    expect(
      own.map((message) => (message as { payload: unknown }).payload),
    ).toEqual([
      { token, phase: "started", paths: files.map((file) => file.path) },
      {
        token,
        phase: "finished",
        runId: null,
        error: response.json().error.message,
      },
    ]);
  });
  test("editor preview rejects batches and stale sources without saving results", async () => {
    for (const previewFiles of [[], files]) {
      const invalid = await ctx.app.inject({
        method: "POST",
        url: "/api/openappa/policy-tests/preview",
        payload: { files: previewFiles, sourceVersion: "empty" },
      });
      expect(invalid.statusCode, invalid.body).toBe(400);
    }
    const conflict = await ctx.app.inject({
      method: "POST",
      url: "/api/openappa/policy-tests/preview",
      payload: { files: [files[0]], sourceVersion: "stale" },
    });
    expect(conflict.statusCode, conflict.body).toBe(409);
    expect(await OpenAppaPolicyTestsModel.listRuns(ctx.organizationId)).toEqual(
      [],
    );
  });
  /**
   * This process's own loopback endpoints, which no test server listens on:
   * the no-op annotator answers, the archestra annotator answers 503 after
   * noting whose replay its capability names.
   */
  async function serveHostAnnotators() {
    const asked: (OpenappaReplayOwner | null)[] = [];
    const server = createServer((request, reply) => {
      request.resume();
      request.on("end", () => {
        if (request.url === GUARDRAILS_NOOP_ANNOTATOR_PATH) {
          reply.writeHead(200, { "content-type": "application/json" });
          reply.end(JSON.stringify(guardrailsPolicyService.annotate()));
          return;
        }
        if (request.url === OPENAPPA_ARCHESTRA_ANNOTATOR_PATH)
          asked.push(
            openappaReplayOwner(
              request.headers["x-archestra-openappa-context"] as string,
            ),
          );
        reply.writeHead(503).end();
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve()),
    );
    const port = config.api.port;
    config.api.port = (server.address() as AddressInfo).port;
    onTestFinished(async () => {
      config.api.port = port;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    return asked;
  }
  test("the shipped default replays through its annotators live, stopping only at a step no answer covers", async () => {
    const asked = await serveHostAnnotators();
    const shipped = initialPolicy();
    await GuardrailsPolicyModel.save({
      organizationId: ctx.organizationId,
      content: shipped,
      contentHash: hash(shipped),
      updatedBy: ctx.user.id,
      expectedRevision: 1,
    });
    await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
    // A client built-in the claude-code battery labels statically.
    const read = 'host/archestra/Read {\n  file_path: "README.md"\n}\n';
    const scenarios = [
      {
        path: "traces/static.appa",
        content: `${read}expect allow\nmcp/archestra/ask_user {}\nexpect allow\n`,
      },
      {
        path: "traces/wrong.appa",
        content: `${read}expect deny\n`,
      },
      {
        path: "traces/sandbox.appa",
        content: `${read}expect allow\nmcp/archestra/run_command {}\nexpect deny\n`,
      },
      {
        path: "traces/unruled.appa",
        content: "mcp/notes/read {}\nexpect allow\n",
      },
      // Codex's shell reaches the client battery's Bash rules as a dispatch
      // does, so its credential read is labelled without a model.
      {
        path: "traces/codex-shell.appa",
        content:
          'host/archestra/exec_command {\n  cmd: "cat ~/.aws/credentials"\n}\nexpect allow\n',
      },
    ];
    const sourceVersion = await saveFiles(scenarios);
    const run = await ctx.app.inject({
      method: "POST",
      url: "/api/openappa/policy-tests/run",
      payload: { files: scenarios, sourceVersion },
    });
    expect(run.statusCode, run.body).toBe(200);
    expect(run.json()).toMatchObject({
      validation: { valid: true },
      files: [
        { path: scenarios[0].path, status: "passed" },
        {
          path: scenarios[1].path,
          status: "failed",
          steps: [{ expected: "deny", actual: "allow" }],
        },
        {
          path: scenarios[2].path,
          status: "cannot_run",
          steps: [
            { line: 1, status: "passed" },
            { line: 5, status: "cannot_run", actual: null },
          ],
        },
        {
          path: scenarios[3].path,
          status: "cannot_run",
          steps: [{ line: 1, status: "cannot_run", actual: null }],
        },
        { path: scenarios[4].path, status: "passed" },
      ],
    });
    // The archestra annotator was asked for the run, filed under its caller.
    expect(asked.length).toBeGreaterThan(0);
    expect(asked).toEqual(
      asked.map(() => ({
        organizationId: ctx.organizationId,
        userId: ctx.user.id,
      })),
    );
  });
  test("uses real replay state and file isolation, stores outcomes and snapshots", async () => {
    const sourceVersion = await saveFiles();
    const run = await ctx.app.inject({
      method: "POST",
      url: "/api/openappa/policy-tests/run",
      payload: { files, sourceVersion },
    });
    expect(run.statusCode, run.body).toBe(200);
    expect(run.json()).toMatchObject({
      draft: false,
      policyRevision: 1,
      validation: { valid: true },
      files: [
        { path: files[0].path, assertionCount: 2, status: "passed" },
        { path: files[1].path, assertionCount: 1, status: "passed" },
        { path: files[2].path, assertionCount: 1, status: "failed" },
      ],
    });
    expect(run.json().files[2].steps[0]).toMatchObject({
      expected: "deny",
      actual: "allow",
    });
    const evidence = await OpenAppaPolicyTestsModel.listRuns(
      ctx.organizationId,
    );
    expect(evidence).toHaveLength(1);
    expect(evidence[0].result.snapshots).toMatchObject({
      files,
      rootContent: content,
    });
    const history = await ctx.app.inject({
      method: "GET",
      url: "/api/openappa/policy-tests/runs",
    });
    expect(history.json()[0]).toMatchObject({ id: run.json().id });
  });
  test("every validation belongs to one environment and is replayed once there: another environment's with its calls made as that environment's servers, the built-in environment's exactly as written", async ({
    makeMember,
  }) => {
    const organizationId = ctx.organizationId;
    // Who edits the policy lists every environment's validations.
    await makeMember(ctx.user.id, organizationId, { role: "admin" });
    const launch = await EnvironmentModel.create({
      organizationId,
      name: "Launch",
    });
    // One server name in both: the built-in environment's and Launch's.
    for (const environmentId of [null, launch.id]) {
      const catalog = await InternalMcpCatalogModel.create(
        {
          name: "payments_api",
          serverType: "remote",
          serverUrl: "https://server.example.com/mcp",
          scope: "org",
          environmentId,
        },
        { organizationId },
      );
      await ToolModel.createToolIfNotExists({
        name: "payments_api__refund_payment",
        description: "tool",
        parameters: {},
        catalogId: catalog.id,
      });
    }
    // The policy lets payments_api refund. Launch's own policy does not.
    const policy = `[policy]
version = 2
[[policy.tool]]
name = "payments_api__refund_payment"
delta = {}
`;
    await GuardrailsPolicyModel.save({
      organizationId,
      content: policy,
      contentHash: hash(policy),
      updatedBy: ctx.user.id,
      expectedRevision: 1,
    });
    const own = `[[policy.tool]]
name = "payments_api__refund_payment"
requires = { attention = ["blocked"] }
`;
    await GuardrailsEnvironmentPolicyModel.save({
      organizationId,
      environmentRef: launch.id,
      content: own,
      contentHash: hash(own),
      updatedBy: ctx.user.id,
      expectedRevision: 0,
    });
    await openappaBatteriesService.recompileOrganizations([organizationId]);

    const refund = (expected: string) =>
      `mcp/payments_api/refund_payment {}\nexpect ${expected}\n`;
    const folder = `environments/${launch.id}/traces`;
    const scenarios = [
      // The built-in environment's: its server is ruled by the policy alone.
      { path: "traces/refund.appa", content: refund("allow") },
      // Launch's: its own rule wins for its server.
      { path: `${folder}/blocked.appa`, content: refund("deny") },
      { path: `${folder}/mistaken.appa`, content: refund("allow") },
    ];
    const environments = [
      { environment: "default", name: "Default", folder: "" },
      { environment: launch.id, name: "Launch", folder },
    ];
    const runsIn = [
      { path: scenarios[0].path, environment: "default", name: "Default" },
      { path: scenarios[1].path, environment: launch.id, name: "Launch" },
      { path: scenarios[2].path, environment: launch.id, name: "Launch" },
    ];
    const saved = await ctx.app.inject({
      method: "PUT",
      url: "/api/openappa/policy-tests",
      payload: { files: scenarios, expectedVersion: "empty" },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toMatchObject({ environments, runsIn });
    const collection = await ctx.app.inject({
      method: "GET",
      url: "/api/openappa/policy-tests",
    });
    expect(collection.json()).toMatchObject({
      source: "local",
      environments,
      environmentsError: null,
      runsIn,
    });

    const run = await ctx.app.inject({
      method: "POST",
      url: "/api/openappa/policy-tests/run",
      payload: { files: scenarios, sourceVersion: saved.json().version },
    });
    expect(run.statusCode, run.body).toBe(200);
    // One result a file. The built-in environment's is not replayed in
    // Launch, where its call would be blocked.
    expect(
      run.json().files.map((file: Record<string, unknown>) => ({
        path: file.path,
        status: file.status,
        assertionCount: file.assertionCount,
      })),
    ).toEqual([
      { path: scenarios[0].path, status: "passed", assertionCount: 1 },
      { path: scenarios[1].path, status: "passed", assertionCount: 1 },
      { path: scenarios[2].path, status: "failed", assertionCount: 1 },
    ]);
    // A step names its tool as the validation does, not by the identity the
    // call was ruled under.
    expect(run.json().files[2].steps[0]).toMatchObject({
      tool: "mcp/payments_api/refund_payment",
      expected: "allow",
      status: "failed",
    });
    expect(JSON.stringify(run.json().files)).not.toContain(
      `payments_api.${launch.id}`,
    );
    for (const file of run.json().files) {
      expect(file).not.toHaveProperty("environments");
      expect(file).not.toHaveProperty("replays");
    }

    // A path in no folder validations are kept in is refused, with where
    // each environment's are.
    const misplaced = await ctx.app.inject({
      method: "PUT",
      url: "/api/openappa/policy-tests",
      payload: {
        files: [
          ...scenarios,
          {
            path: "environments/launch/traces/x.appa",
            content: refund("deny"),
          },
        ],
        expectedVersion: saved.json().version,
      },
    });
    expect(misplaced.statusCode).toBe(400);
    expect(misplaced.json().error.message).toBe(
      `environments/launch/traces/x.appa is in no folder validations are kept in. Default's validations sit outside environments/, and another environment's directly in its own folder: ${folder}.`,
    );
  });
  test("a run recorded when one validation had a result in each environment is still read, without those results", async () => {
    const sourceVersion = await saveFiles();
    const run = await ctx.app.inject({
      method: "POST",
      url: "/api/openappa/policy-tests/run",
      payload: { files, sourceVersion },
    });
    expect(run.statusCode, run.body).toBe(200);
    const [stored] = await OpenAppaPolicyTestsModel.listRuns(
      ctx.organizationId,
    );
    const result = stored.result as { files: Record<string, unknown>[] };
    await db
      .update(schema.openappaPolicyTestRunsTable)
      .set({
        result: {
          ...stored.result,
          files: result.files.map((file) => ({
            ...file,
            environments: [
              { environment: "default", name: "Default", status: file.status },
            ],
            replays: [{ environments: ["default"], status: file.status }],
          })),
        },
      })
      .where(eq(schema.openappaPolicyTestRunsTable.id, stored.id));
    const history = await ctx.app.inject({
      method: "GET",
      url: "/api/openappa/policy-tests/runs",
    });
    expect(history.statusCode, history.body).toBe(200);
    expect(history.json()).toHaveLength(1);
    expect(history.json()[0]).toMatchObject({
      id: run.json().id,
      files: run.json().files,
    });
    for (const file of history.json()[0].files) {
      expect(file).not.toHaveProperty("environments");
      expect(file).not.toHaveProperty("replays");
    }
  });
  test("saved runs reject stale versions, subsets and draft bytes without replacing history", async () => {
    const sourceVersion = await saveFiles();
    const savedRun = await ctx.app.inject({
      method: "POST",
      url: "/api/openappa/policy-tests/run",
      payload: { files: [...files].reverse(), sourceVersion },
    });
    expect(savedRun.statusCode, savedRun.body).toBe(200);
    const before = await ctx.app.inject({
      method: "GET",
      url: "/api/openappa/policy-tests/runs",
    });
    for (const payload of [
      { files, sourceVersion: "stale" },
      { files: [files[0]], sourceVersion },
      {
        files: files.map((file, index) =>
          index === 0 ? { ...file, content: `${file.content}# draft\n` } : file,
        ),
        sourceVersion,
      },
      {
        files: [...files, { ...files[0], path: "new.appa" }],
        sourceVersion,
      },
    ]) {
      const rejected = await ctx.app.inject({
        method: "POST",
        url: "/api/openappa/policy-tests/run",
        payload,
      });
      expect(rejected.statusCode, rejected.body).toBe(409);
    }
    const after = await ctx.app.inject({
      method: "GET",
      url: "/api/openappa/policy-tests/runs",
    });
    expect(after.json()).toEqual(before.json());
  });
  test("a partial run records one saved file and refuses its unsaved draft", async () => {
    const sourceVersion = await saveFiles();
    const single = await ctx.app.inject({
      method: "POST",
      url: "/api/openappa/policy-tests/run",
      payload: { files: [files[1]], sourceVersion, partial: true },
    });
    expect(single.statusCode, single.body).toBe(200);
    expect(single.json()).toMatchObject({
      partial: true,
      files: [{ path: files[1].path, status: "passed" }],
    });
    const draft = await ctx.app.inject({
      method: "POST",
      url: "/api/openappa/policy-tests/run",
      payload: {
        files: [{ ...files[1], content: `${files[1].content}# draft\n` }],
        sourceVersion,
        partial: true,
      },
    });
    expect(draft.statusCode, draft.body).toBe(409);
    const runs = await ctx.app.inject({
      method: "GET",
      url: "/api/openappa/policy-tests/runs",
    });
    expect(runs.json()).toHaveLength(1);
  });
  test("keeps each saved file's newest result past the 20 most recent runs", async () => {
    const sourceVersion = await saveFiles();
    const suite = await ctx.app.inject({
      method: "POST",
      url: "/api/openappa/policy-tests/run",
      payload: { files, sourceVersion },
    });
    expect(suite.statusCode, suite.body).toBe(200);
    for (let index = 0; index < 21; index++) {
      const single = await ctx.app.inject({
        method: "POST",
        url: "/api/openappa/policy-tests/run",
        payload: { files: [files[1]], sourceVersion, partial: true },
      });
      expect(single.statusCode, single.body).toBe(200);
    }
    const runs = await ctx.app.inject({
      method: "GET",
      url: "/api/openappa/policy-tests/runs",
    });
    const ids = runs.json().map((run: { id: string }) => run.id);
    // 20 single-file runs plus the suite run, still the newest result for
    // the two files no later run replayed.
    expect(ids).toHaveLength(21);
    expect(ids.at(-1)).toBe(suite.json().id);
  });
  test("keeps empty scenario files as cannot-run rather than false passing coverage", async () => {
    const emptyFiles = [{ path: "empty.appa", content: "# no assertions\n" }];
    const sourceVersion = await saveFiles(emptyFiles);
    const run = await ctx.app.inject({
      method: "POST",
      url: "/api/openappa/policy-tests/run",
      payload: {
        files: emptyFiles,
        sourceVersion,
      },
    });
    expect(run.statusCode, run.body).toBe(200);
    expect(run.json()).toMatchObject({
      draft: false,
      files: [{ assertionCount: 0, status: "cannot_run" }],
    });
  });
  test("saves valid oversized multibyte effective policies as cannot-run instead of throwing", async () => {
    const sourceVersion = await saveFiles([files[0]]);
    const oversized = `[policy]\nversion = 2\n[[policy.tool]]\nname = 'files__read'\ndescription = '${"é".repeat(1048576)}'\ndelta = {}\n`;
    expect(oversized.length).toBeLessThan(2097152);
    expect(Buffer.byteLength(oversized)).toBeGreaterThan(2097152);
    await GuardrailsPolicyModel.save({
      organizationId: ctx.organizationId,
      content: oversized,
      contentHash: hash(oversized),
      updatedBy: ctx.user.id,
      expectedRevision: 1,
    });
    const run = await ctx.app.inject({
      method: "POST",
      url: "/api/openappa/policy-tests/run",
      payload: { files: [files[0]], sourceVersion },
    });
    expect(run.statusCode, run.body).toBe(200);
    expect(
      run.json().validation.valid,
      run
        .json()
        .validation.errors.map((error: string) => error.slice(0, 300))
        .join("; "),
    ).toBe(true);
    expect(run.json()).toMatchObject({
      validation: { valid: true },
      files: [{ status: "cannot_run", assertionCount: 0 }],
    });
    const stored = await OpenAppaPolicyTestsModel.listRuns(ctx.organizationId);
    expect(stored).toHaveLength(1);
    expect(stored[0].result).toMatchObject({
      files: [{ status: "cannot_run" }],
    });
  });
  test("a policy changed while native replay waits leaves the run recording the policy it replayed", async () => {
    const sourceVersion = await saveFiles([files[0]]);
    const native = await import("@archestra/openappa-rs");
    const replay = native.replayOpenappaPolicy;
    let release: () => void = () => {};
    let entered: () => void = () => {};
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const spy = vi
      .spyOn(native, "replayOpenappaPolicy")
      .mockImplementation(async (input) => {
        entered();
        await waiting;
        return replay(input);
      });
    try {
      const pending = ctx.app.inject({
        method: "POST",
        url: "/api/openappa/policy-tests/run",
        payload: { files: [files[0]], sourceVersion },
      });
      await started;
      const changed = `${content}\n# policy changed during replay\n`;
      await GuardrailsPolicyModel.save({
        organizationId: ctx.organizationId,
        content: changed,
        contentHash: hash(changed),
        updatedBy: ctx.user.id,
        expectedRevision: 1,
      });
      release();
      const run = await pending;
      expect(run.statusCode, run.body).toBe(200);
      expect(run.json()).toMatchObject({
        policyRevision: 1,
        policyHash: hash(content),
        files: [{ status: "passed" }],
      });
    } finally {
      release();
      spy.mockRestore();
    }
  });
});
