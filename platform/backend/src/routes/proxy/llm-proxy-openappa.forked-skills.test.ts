import { vi } from "vitest";
import db, * as database from "@/database";
import { openappaActor } from "@/openappa/actor";
import { describe, expect, test } from "@/test";
import { spyOnLogger } from "@/test/logging";
import { native } from "@/test/openappa-native-mock";
import { useOpenAppaProxyHarness } from "@/test/openappa-proxy-harness";

vi.mock(
  "@archestra/openappa-rs",
  async () => (await import("@/test/openappa-native-mock")).native,
);
vi.mock("@/cache-manager");

spyOnLogger();

// Claude Code runs a skill whose frontmatter sets `context: fork` in a
// subagent of its own. The parent makes no spawn call for it when the user
// types the skill's command, and a background `Skill` call returns before
// the subagent starts, so the subagent's first request finds no fork.
describe("a Claude Code skill that forks a subagent", () => {
  const h = useOpenAppaProxyHarness();
  const lead = "6a0e1b2c-3d4e-4f5a-8b6c-7d8e9f0a1b2c";
  const child = "a37fd1e72bfa2c45b";
  const scoped = (id: string) => `user:${h.userId}|${id}`;
  const launchCall = `host-launch-${child}`;
  const skillOpening = {
    role: "user",
    content: [
      {
        type: "text",
        text: "<system-reminder>\nAs you answer, use this context.\n</system-reminder>",
      },
      {
        type: "text",
        text: "Base directory for this skill: /repo/.claude/skills/review\n\nReview the diff.\n",
      },
    ],
  };
  const send = (
    agentId: string | undefined,
    messages: unknown[],
    headers: Record<string, string> = {},
  ) =>
    h.app.inject({
      method: "POST",
      url: h.url(),
      remoteAddress: "127.0.0.1",
      headers: {
        ...h.externalClientHeaders(),
        "user-agent": "claude-cli/2.1.348 (external, cli)",
        "x-claude-code-session-id": lead,
        ...(agentId ? { "x-claude-code-agent-id": agentId } : {}),
        ...headers,
      },
      payload: h.payload(true, messages),
    });
  const answerText = () => {
    h.options = { includeToolUse: false, streamStopReason: "end_turn" };
  };
  /** Answers the events `answer` rules on; the default runtime answers the rest. */
  const runtime = (
    answer: (event: Record<string, unknown>) => unknown | undefined,
  ) => {
    const fallback = native.dispatchHook.getMockImplementation();
    native.dispatchHook.mockImplementation(async (raw: string) => {
      const event = JSON.parse(raw);
      const decision = answer(event);
      if (decision === undefined) {
        if (!fallback) throw new Error("missing native mock");
        return fallback(raw);
      }
      h.events.push(event);
      return JSON.stringify(decision);
    });
  };
  const launches = () =>
    h.events.filter(
      (event) =>
        event.event === "tool_call" &&
        event.operation_id === `call:${launchCall}`,
    );
  const childStarts = () =>
    h.events.filter(
      (event) =>
        event.event === "session_start" &&
        event.session_id === scoped(`${lead}:${child}`),
    );

  test("its subagent starts on a spawn the parent's policy rules as the skill", async () => {
    answerText();
    const opened = await send(undefined, [
      { role: "user", content: "/review" },
    ]);
    expect(opened.statusCode, opened.body).toBe(200);
    h.events.length = 0;

    const response = await send(child, [skillOpening]);

    expect(response.statusCode, response.body).toBe(200);
    expect(h.providerRequests).toHaveLength(2);
    const [launch] = launches();
    expect(launch).toMatchObject({
      session_id: scoped(lead),
      spawn: true,
      fan_out_spawn: true,
      fan_out_keyed: true,
      declares: { label: {} },
    });
    expect(launch.parent_id).toBeUndefined();
    expect(String(launch.tool)).toMatch(/(^|\/)Skill$/);
    expect(JSON.stringify(launch.arguments)).toContain('"review"');
    expect(childStarts()).toContainEqual(
      expect.objectContaining({
        parent_id: scoped(lead),
        spawn_call_id: launchCall,
        fan_out_child: true,
      }),
    );
    // The spawn is released before the child binds to it.
    const order = h.events.map((event) =>
      event.operation_id === `call:${launchCall}`
        ? "launch"
        : event.session_id === scoped(`${lead}:${child}`) &&
            event.event === "session_start"
          ? "child"
          : undefined,
    );
    expect(order.indexOf("launch")).toBeLessThan(order.indexOf("child"));
  });

  test("a subagent that starts before its parent's first turn starts the parent first", async () => {
    answerText();

    const response = await send(child, [skillOpening]);

    expect(response.statusCode, response.body).toBe(200);
    const parentStart = h.events.findIndex(
      (event) =>
        event.event === "session_start" && event.session_id === scoped(lead),
    );
    expect(parentStart).toBeGreaterThanOrEqual(0);
    expect(parentStart).toBeLessThan(h.events.indexOf(launches()[0]));
  });

  test("every turn of the subagent replays the same launch", async () => {
    answerText();
    const first = await send(child, [skillOpening]);
    const second = await send(child, [
      skillOpening,
      { role: "assistant", content: "Reading the diff." },
      { role: "user", content: "Continue." },
    ]);

    expect(first.statusCode, first.body).toBe(200);
    expect(second.statusCode, second.body).toBe(200);
    const operations = new Set(launches().map((event) => event.operation_id));
    expect(operations).toEqual(new Set([`call:${launchCall}`]));
  });

  test("a launch the parent's policy refuses refuses the subagent once", async () => {
    answerText();
    h.block = true;

    const response = await send(child, [skillOpening]);

    expect(response.statusCode, response.body).toBe(409);
    expect(response.headers["x-should-retry"]).toBe("false");
    expect(response.json().error.message).toContain("NATIVE REFUSAL");
    expect(h.providerRequests).toHaveLength(0);
    expect(childStarts()).toHaveLength(0);
  });

  test("a launch released without a fork is withdrawn and refused as an unforked spawn", async () => {
    answerText();
    runtime((event) =>
      event.event === "tool_call" && event.operation_id === `call:${launchCall}`
        ? { decision: "allow_call" }
        : event.event === "cancel_call"
          ? { decision: "ack" }
          : undefined,
    );

    const response = await send(child, [skillOpening]);

    expect(response.statusCode, response.body).toBe(409);
    expect(response.headers["x-should-retry"]).toBe("false");
    expect(response.json().error.message).toContain(
      "Enable policy.deployment.context_control",
    );
    expect(h.events).toContainEqual(
      expect.objectContaining({
        event: "cancel_call",
        tool_call_id: launchCall,
        session_id: scoped(lead),
      }),
    );
    expect(h.providerRequests).toHaveLength(0);
    expect(childStarts()).toHaveLength(0);
  });

  test("a skill a subagent forks starts under that subagent, not the root", async () => {
    answerText();
    const subagent = "a33b19043c214a309";
    const opened = await send(undefined, [
      { role: "user", content: "Audit the triggers with a subagent." },
    ]);
    expect(opened.statusCode, opened.body).toBe(200);
    // The subagent's session, as the runtime records a child of the root.
    await db.insert(database.schema.openappaSessionsTable).values({
      actor: openappaActor(scoped(`${lead}:${subagent}`)),
      root: openappaActor(scoped(lead)),
      organizationId: h.agent.organizationId,
      callerId: `user:${h.userId}`,
      sessionId: scoped(`${lead}:${subagent}`),
      parentId: scoped(lead),
      startDecision: { decision: "ack" },
    });
    h.events.length = 0;

    const response = await send(child, [skillOpening], {
      "x-claude-code-parent-agent-id": subagent,
    });

    expect(response.statusCode, response.body).toBe(200);
    const [launch] = launches();
    expect(launch).toMatchObject({
      session_id: scoped(`${lead}:${subagent}`),
      parent_id: scoped(lead),
      spawn: true,
    });
    expect(h.events).toContainEqual(
      expect.objectContaining({
        event: "session_start",
        session_id: scoped(`${lead}:${subagent}:${child}`),
        parent_id: scoped(`${lead}:${subagent}`),
        spawn_call_id: launchCall,
      }),
    );
    expect(childStarts()).toHaveLength(0);
  });

  test("a skill forked by a subagent the family does not hold is refused, not started under the root", async () => {
    answerText();

    const response = await send(child, [skillOpening], {
      "x-claude-code-parent-agent-id": "a0000000000000000",
    });

    expect(response.statusCode, response.body).toBe(409);
    expect(response.headers["x-should-retry"]).toBe("false");
    expect(launches()).toHaveLength(0);
    expect(h.providerRequests).toHaveLength(0);
  });

  test.each([
    ["later", 503, "true"],
    ["after_repair", 409, "false"],
  ])(
    "a launch refused for a fact not obtained, to retry %s, answers %d",
    async (retry, status, shouldRetry) => {
      answerText();
      runtime((event) =>
        event.event === "tool_call" &&
        event.operation_id === `call:${launchCall}`
          ? {
              decision: "deny_call",
              feedback: "[appa] A check this call needs could not be made.",
              outcomes: ["missing_fact"],
              deciding: "missing_fact",
              retry,
            }
          : undefined,
      );

      const response = await send(child, [skillOpening]);

      expect(response.statusCode, response.body).toBe(status);
      expect(response.headers["x-should-retry"]).toBe(shouldRetry);
      expect(h.providerRequests).toHaveLength(0);
      expect(childStarts()).toHaveLength(0);
    },
  );

  test("a subagent that opens with anything but a skill launches nothing", async () => {
    answerText();

    await send(child, [{ role: "user", content: "Audit the triggers." }]);

    expect(launches()).toHaveLength(0);
    expect(
      h.events.filter(
        (event) =>
          event.event === "tool_call" &&
          String(event.operation_id).startsWith("call:host-launch-"),
      ),
    ).toHaveLength(0);
  });

  test("the lead's own request launches nothing, even when it opens with a skill", async () => {
    answerText();

    const response = await send(undefined, [skillOpening]);

    expect(response.statusCode, response.body).toBe(200);
    expect(
      h.events.filter(
        (event) =>
          event.event === "tool_call" &&
          String(event.operation_id).startsWith("call:host-launch-"),
      ),
    ).toHaveLength(0);
  });
});
