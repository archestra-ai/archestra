// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.

import { describe, expect, test, vi } from "vitest";
import McpServerRuntimeManager from "@/k8s/mcp-server-runtime/manager";
import { McpServerWakeError } from "@/k8s/mcp-server-runtime/wake-errors.ee";
import {
  describeConsoleWakeFailure,
  runWhileAwake,
} from "./mcp-server-wake.ee";

describe("describeConsoleWakeFailure", () => {
  test("names the install whose shell is opening, not the one that loaded a shared deployment", () => {
    const { message } = describeConsoleWakeFailure(
      new McpServerWakeError("someone-elses-install", {
        concluded: true,
        detail: "no node has free capacity for it",
      }),
      "my-install",
    );

    expect(message).toContain("my-install");
    expect(message).toContain("no node has free capacity for it");
    expect(message).not.toContain("someone-elses-install");
  });
});

describe("runWhileAwake on a server with renewable credentials", () => {
  test("ends a spent budget in the cluster's verdict, not a generic timeout", async () => {
    // The refresh path wakes once before its callback, as the runtime does.
    vi.spyOn(
      McpServerRuntimeManager,
      "withFreshCredentials",
    ).mockImplementation(async (id, run) => {
      await McpServerRuntimeManager.ensureAwake(id);
      return run();
    });
    vi.spyOn(McpServerRuntimeManager, "ensureAwake")
      .mockRejectedValueOnce(
        new McpServerWakeError("orbit-tracker", {
          concluded: true,
          detail: "no node has free capacity for it",
        }),
      )
      // Every later attempt is still waiting when the budget runs out.
      .mockImplementation(() => new Promise<void>(() => {}));
    const run = vi.fn(async () => "inspected");

    await expect(
      runWhileAwake({
        mcpServerId: "server-1",
        mcpServerName: "orbit-tracker",
        hasCredentialEnvironment: true,
        budgetMs: 2_500,
        run,
      }),
    ).rejects.toThrow("no node has free capacity for it");
    expect(run).not.toHaveBeenCalled();
  });
});
