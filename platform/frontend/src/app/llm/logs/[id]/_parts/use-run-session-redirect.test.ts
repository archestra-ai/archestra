// @vitest-environment node
import { describe, expect, it } from "vitest";
import { runSessionHref } from "./use-run-session-redirect";

const TASK_ID = "6f1f7d0e-2c5b-4a57-9d55-0c8a4a3f2b11";
const RUN_SESSION = "agent-run-fix-the-build-1a2b3c4d";

describe("runSessionHref", () => {
  it("opens the one session that holds the run, keeping the link's query", () => {
    const sessions = [{ sessionId: RUN_SESSION, interactionId: null }];
    expect(runSessionHref({ id: TASK_ID, sessions, query: "" })).toBe(
      `/llm/logs/${RUN_SESSION}`,
    );
    expect(
      runSessionHref({ id: TASK_ID, sessions, query: "request=abc" }),
    ).toBe(`/llm/logs/${RUN_SESSION}?request=abc`);
  });

  it("opens a sessionless request by its own id", () => {
    expect(
      runSessionHref({
        id: TASK_ID,
        sessions: [{ sessionId: null, interactionId: "request-1" }],
        query: "",
      }),
    ).toBe("/llm/logs/request-1");
  });

  it("lists the sessions when the id's runs span several", () => {
    expect(
      runSessionHref({
        id: TASK_ID,
        sessions: [
          { sessionId: RUN_SESSION, interactionId: null },
          {
            sessionId: "agent-run-fix-the-build-9e8d7c6b",
            interactionId: null,
          },
        ],
        query: "request=abc",
      }),
    ).toBe(`/llm/logs?search=${TASK_ID}`);
  });

  it("goes nowhere when nothing else matches", () => {
    expect(runSessionHref({ id: TASK_ID, sessions: [], query: "" })).toBeNull();
    expect(
      runSessionHref({
        id: TASK_ID,
        sessions: [{ sessionId: TASK_ID, interactionId: null }],
        query: "",
      }),
    ).toBeNull();
  });
});
