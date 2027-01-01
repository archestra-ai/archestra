import { beforeEach, describe, expect, test, vi } from "vitest";
import config from "@/config";
import {
  tagErrorReports,
  tagErrorReportsWithDeployment,
} from "./error-report-context";

const setTag = vi.hoisted(() => vi.fn());
const setTags = vi.hoisted(() => vi.fn());
const getIsolationScope = vi.hoisted(() => vi.fn());
vi.mock("@sentry/node", () => ({
  getIsolationScope,
  getGlobalScope: () => ({ setTags }),
}));

describe("tagErrorReports", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getIsolationScope.mockReturnValue({ setTag });
  });

  test("tags the current request's reports, skipping empty values", () => {
    tagErrorReports({
      llm_provider: "anthropic",
      session_id: null,
      source: undefined,
      mcp_server: "",
    });

    expect(setTag.mock.calls).toEqual([["llm_provider", "anthropic"]]);
  });

  test("never throws when error reporting is unavailable", () => {
    getIsolationScope.mockImplementation(() => {
      throw new Error("not initialized");
    });

    expect(() => tagErrorReports({ llm_provider: "anthropic" })).not.toThrow();
  });
});

describe("tagErrorReportsWithDeployment", () => {
  beforeEach(() => vi.clearAllMocks());

  test("names the installation and the kind of deployment on every report", () => {
    tagErrorReportsWithDeployment({ instanceId: "instance-1" });

    expect(setTags).toHaveBeenCalledWith(
      expect.objectContaining({
        instance_id: "instance-1",
        process_type: config.processType,
        license: expect.stringMatching(/^(enterprise|community)$/),
        install_method: expect.stringMatching(/^(helm|other)$/),
        orchestrator: expect.stringMatching(/^(off|kubernetes)$/),
      }),
    );
  });

  test("leaves the installation out when its id cannot be read", () => {
    tagErrorReportsWithDeployment({ instanceId: null });

    expect(setTags.mock.calls[0][0]).not.toHaveProperty("instance_id");
  });
});
