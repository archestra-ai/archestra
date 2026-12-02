import { beforeEach, describe, expect, test, vi } from "vitest";

const counterInc = vi.fn();

vi.mock("prom-client", () => {
  return {
    default: {
      Counter: class {
        inc(...args: unknown[]) {
          return counterInc(...args);
        }
      },
    },
  };
});

import {
  initializeScheduleTriggerMetrics,
  reportScheduleTriggerRun,
} from "./schedule-trigger";

describe("schedule-trigger metrics", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    initializeScheduleTriggerMetrics();
  });

  test("reports successful run", () => {
    reportScheduleTriggerRun("My Agent", "success");

    expect(counterInc).toHaveBeenCalledWith({
      agent_name: "My Agent",
      status: "success",
    });
  });
});
