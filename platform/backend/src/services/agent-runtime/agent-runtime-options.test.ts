import { describe, expect, test } from "vitest";
import type { AgentRuntime, AgentRuntimeOption } from "@/types";
import { prepareAgentRuntimeOptionsWrite } from "./agent-runtime-options";

const runtime = {
  image: "example.com/coding-agent:latest",
  command: null,
  inferenceProtocol: "openai_responses",
  backend: "kubernetes",
  steerMode: "pipe",
  privileged: false,
  environment: null,
  credentials: null,
  ttlHours: null,
  idleTimeoutMinutes: null,
} satisfies AgentRuntime;

const stored: AgentRuntimeOption[] = [
  {
    name: "large-context",
    runtime: { ...runtime, image: "example.com/large" },
  },
];

function write(params: {
  options: AgentRuntimeOption[] | null | undefined;
  previous?: AgentRuntimeOption[] | null;
  runtime: AgentRuntime | null | undefined;
}) {
  return prepareAgentRuntimeOptionsWrite({
    organizationId: "organization-1",
    userId: "user-1",
    agentType: "agent",
    isAdmin: false,
    previous: params.previous ?? null,
    options: params.options,
    runtime: params.runtime,
  });
}

// The writes below decide before any permission or database check runs.
describe("prepareAgentRuntimeOptionsWrite", () => {
  test("a write that names no alternatives leaves the stored ones alone", async () => {
    expect(
      await write({ options: undefined, previous: stored, runtime }),
    ).toBeUndefined();
  });

  test("an agent whose own runtime is removed keeps no alternatives", async () => {
    expect(
      await write({ options: undefined, previous: stored, runtime: null }),
    ).toBeNull();
    expect(
      await write({ options: undefined, previous: null, runtime: null }),
    ).toBeUndefined();
  });

  test("null and an empty list both clear the alternatives", async () => {
    expect(
      await write({ options: null, previous: stored, runtime }),
    ).toBeNull();
    expect(await write({ options: [], previous: stored, runtime })).toBeNull();
  });

  test("alternatives need the agent to have a runtime of its own", async () => {
    await expect(write({ options: stored, runtime: null })).rejects.toThrow(
      "Runtime options need the agent to run in Agent Runtime",
    );
  });
});
