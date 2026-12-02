import { describe, expect, it } from "vitest";
import {
  isObservedRead,
  RUNTIME_TOOL_PROOF_ARGUMENT,
  signRuntimeToolProof,
  stripRuntimeToolProofs,
  verifyRuntimeToolProof,
} from "./runtime-tool-claims";

const session = {
  organization_id: "org",
  caller_id: "user:owner",
  session_id: "user:owner|workspace:child",
  parent_id: "user:owner|workspace",
};
const request = {
  session,
  toolCallId: "call-start",
  action: "start_agent_run",
  arguments: {
    agent_id: "worker",
    prompt: "Prepare a report",
    attachments: [{ filename: "input.txt", text: "private input" }],
  },
  spawn: true,
  secret: "test-runtime-tool-signing-key",
};

function verify(
  overrides: Partial<Parameters<typeof verifyRuntimeToolProof>[0]> = {},
) {
  return verifyRuntimeToolProof({
    proof: signRuntimeToolProof(request),
    organizationId: session.organization_id,
    callerId: session.caller_id,
    action: request.action,
    arguments: request.arguments,
    secret: request.secret,
    ...overrides,
  });
}

describe("runtime tool origin proofs", () => {
  it("retains the native child source instead of the gateway's root", () => {
    expect(verify()).toEqual({
      session: { ...session, presenter: "delegated" },
      toolCallId: "call-start",
      spawn: true,
    });
  });

  it("carries that a call was signed while enforcement was off, and only then", () => {
    const observed = { ...request, spawn: false, observed: true as const };
    expect(
      verifyRuntimeToolProof({
        proof: signRuntimeToolProof(observed),
        organizationId: session.organization_id,
        callerId: session.caller_id,
        action: request.action,
        arguments: request.arguments,
        secret: request.secret,
      }),
    ).toEqual({
      session: { ...session, presenter: "delegated" },
      toolCallId: "call-start",
      spawn: false,
      observed: true,
    });
    expect(verify()).not.toHaveProperty("observed");
  });

  it("refuses a proof whose observed claim was added after signing", () => {
    const proof = signRuntimeToolProof({ ...request, spawn: false });
    if (!proof) throw new Error("no proof");
    const [payload, mac] = proof.split(".");
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    const forged = `${Buffer.from(
      JSON.stringify({ ...claims, observed: true }),
    ).toString("base64url")}.${mac}`;
    expect(verify({ proof: forged })).toBeNull();
  });

  it("tolerates key ordering but binds all nested attachment bytes", () => {
    expect(
      verify({
        arguments: {
          attachments: [{ text: "private input", filename: "input.txt" }],
          prompt: "Prepare a report",
          agent_id: "worker",
        },
      }),
    ).not.toBeNull();
    expect(
      verify({
        arguments: {
          ...request.arguments,
          attachments: [{ filename: "input.txt", text: "substituted" }],
        },
      }),
    ).toBeNull();
  });

  it.each([
    { organizationId: "another-org" },
    { callerId: "user:another-owner" },
    { callerId: undefined },
    { action: "write_workspace_file" },
    { secret: "another-key" },
    { arguments: { ...request.arguments, agent_id: "another-worker" } },
    { proof: "malformed" },
  ])(
    "refuses a proof replayed with different authority or data: %j",
    (change) => {
      expect(verify(change)).toBeNull();
    },
  );

  it("cannot authorize modified arguments beyond a log truncation boundary", () => {
    const prefix = "x".repeat(200_000);
    const args = { prompt: `${prefix}A` };
    const proof = signRuntimeToolProof({ ...request, arguments: args });
    expect(verify({ proof, arguments: args })).not.toBeNull();
    expect(verify({ proof, arguments: { prompt: `${prefix}B` } })).toBeNull();
  });

  it("does not sign missing keys or recursively cyclic arguments", () => {
    expect(signRuntimeToolProof({ ...request, secret: "" })).toBeUndefined();
    const args: Record<string, unknown> = {};
    args.self = args;
    expect(
      signRuntimeToolProof({ ...request, arguments: args }),
    ).toBeUndefined();
  });

  it("refuses expired and future proofs even when authority and arguments match", () => {
    const proof = signRuntimeToolProof({ ...request, now: 1_000 });
    expect(verify({ proof, now: 1_299 })).not.toBeNull();
    expect(verify({ proof, now: 1_300 })).toBeNull();
    expect(verify({ proof, now: 969 })).toBeNull();
  });

  it("rejects a shared-reference graph without expanding it exponentially", () => {
    let shared: unknown = { value: "leaf" };
    for (let depth = 0; depth < 40; depth++)
      shared = { left: shared, right: shared };
    expect(
      signRuntimeToolProof({ ...request, arguments: { graph: shared } }),
    ).toBeUndefined();
    expect(
      signRuntimeToolProof({
        ...request,
        arguments: { left: { value: "leaf" }, right: { value: "leaf" } },
      }),
    ).toBeDefined();
  });

  it("strips replayed proofs from structured history without looping", () => {
    const args = { prompt: "original", [RUNTIME_TOOL_PROOF_ARGUMENT]: "proof" };
    const body: Record<string, unknown> = { calls: [{ arguments: args }] };
    body.self = body;
    stripRuntimeToolProofs(body);
    expect(args).toEqual({ prompt: "original" });
  });

  it("removes proofs from Responses and run_tool JSON arguments", () => {
    const body = {
      input: [
        {
          arguments: JSON.stringify({
            task_id: "task",
            runtime_proof: "proof",
          }),
        },
        {
          arguments: JSON.stringify({
            tool_name: "archestra__steer_agent_run",
            tool_args: { message: "original", runtime_proof: "proof" },
          }),
        },
        { arguments: "non-JSON custom tool input" },
      ],
    };
    stripRuntimeToolProofs(body);
    expect(JSON.parse(body.input[0].arguments)).toEqual({ task_id: "task" });
    expect(JSON.parse(body.input[1].arguments)).toEqual({
      tool_name: "archestra__steer_agent_run",
      tool_args: { message: "original" },
    });
    expect(body.input[2].arguments).toBe("non-JSON custom tool input");
  });
  it("removes a host proof inside stringified dispatch arguments without changing unrelated bytes", () => {
    const unchanged = '{ "message" : "unchanged", "tool_args": "not JSON" }';
    const body = {
      input: [
        {
          arguments: JSON.stringify({
            tool_name: "archestra__steer_agent_run",
            tool_args: JSON.stringify({
              message: "original",
              runtime_proof: "proof",
            }),
          }),
        },
        { arguments: unchanged },
      ],
    };
    stripRuntimeToolProofs(body);
    const args = JSON.parse(body.input[0].arguments);
    expect(JSON.parse(args.tool_args)).toEqual({ message: "original" });
    expect(body.input[1].arguments).toBe(unchanged);
    expect(body.input[0].arguments).not.toContain("runtime_proof");
  });
  it("fails closed instead of leaving a deeply nested serialized proof", () => {
    let args: Record<string, unknown> = { runtime_proof: "proof" };
    for (let index = 0; index < 65; index++) args = { tool_args: args };
    expect(() =>
      stripRuntimeToolProofs({ arguments: JSON.stringify(args) }),
    ).toThrow("too deep");
  });
});

describe("runtime reads signed while enforcement is off", () => {
  it("names reads only, so a new transfer direction is not one", () => {
    const transfer = (args: Record<string, unknown>) =>
      isObservedRead({ action: "transfer_workspace_file", args });

    expect(isObservedRead({ action: "get_agent_run", args: {} })).toBe(true);
    expect(isObservedRead({ action: "read_workspace_file", args: {} })).toBe(
      true,
    );
    expect(transfer({ direction: "download" })).toBe(true);
    expect(transfer({ direction: "upload" })).toBe(false);
    expect(transfer({ direction: "sync" })).toBe(false);
    expect(transfer({})).toBe(false);
    for (const action of [
      "start_agent_run",
      "steer_agent_run",
      "write_workspace_file",
    ]) {
      expect(isObservedRead({ action, args: {} })).toBe(false);
    }
  });
});
