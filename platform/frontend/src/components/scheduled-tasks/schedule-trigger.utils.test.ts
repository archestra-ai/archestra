// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  buildCronFromSchedule,
  buildScheduleCron,
  buildScheduleTriggerPayload,
  DEFAULT_FORM_STATE,
  getScheduledRunChatState,
  isValidCronExpression,
  parseCronToMode,
  parseScheduleFrequency,
} from "./schedule-trigger.utils";

describe("parseCronToMode", () => {
  it("maps a plain hourly expression to the hourly preset", () => {
    expect(parseCronToMode("0 * * * *").mode).toBe("hourly");
  });

  it("keeps an hourly expression's minute offset", () => {
    expect(parseCronToMode("15 * * * *")).toEqual({
      mode: "hourly",
      hour: "9",
      minute: "15",
      days: [0, 1, 2, 3, 4, 5, 6],
    });
  });

  it("maps a daily weekday expression to the daily preset", () => {
    expect(parseCronToMode("0 9 * * 1-5")).toEqual({
      mode: "daily",
      hour: "9",
      minute: "0",
      days: [1, 2, 3, 4, 5],
    });
  });

  it("expands a daily wildcard weekday to all seven days", () => {
    expect(parseCronToMode("30 8 * * *")).toEqual({
      mode: "daily",
      hour: "8",
      minute: "30",
      days: [0, 1, 2, 3, 4, 5, 6],
    });
  });

  it("parses comma-separated weekdays for the daily preset", () => {
    expect(parseCronToMode("0 9 * * 1,3,5").days).toEqual([1, 3, 5]);
  });

  it.each([
    ["a stepped minute", "*/15 * * * *"],
    ["a stepped hour", "0 */2 * * *"],
    ["a day-of-month constraint", "0 9 1 * *"],
    ["a month constraint", "0 9 * 6 *"],
    ["a stepped weekday", "0 9 * * */2"],
    ["a six-field expression", "0 0 9 * * 1-5"],
    ["a non-numeric field", "0 9 * * MON"],
  ])("routes %s to custom mode", (_label, expression) => {
    expect(parseCronToMode(expression).mode).toBe("custom");
  });

  it("round-trips daily and hourly presets through buildCronFromSchedule", () => {
    for (const expression of ["0 * * * *", "0 9 * * 1-5", "30 8 * * *"]) {
      const parsed = parseCronToMode(expression);
      // `custom` is never produced for these inputs, so the cast is safe.
      const rebuilt = buildCronFromSchedule(
        parsed.mode as "hourly" | "daily",
        parsed.hour,
        parsed.minute,
        parsed.days,
      );
      expect(parseCronToMode(rebuilt).mode).toBe(parsed.mode);
    }
  });
});

describe("parseScheduleFrequency", () => {
  it("treats a disabled trigger as manual before inspecting its expression", () => {
    expect(parseScheduleFrequency("0 */6 * * *", false)).toBe("manual");
  });

  it.each([
    ["0 */6 * * *", "6h"],
    ["0 */12 * * *", "12h"],
    ["0 * * * *", "hourly"],
    ["0 9 * * 1-5", "daily"],
    ["0 9 * * 1", "weekly"],
    ["*/15 * * * *", "custom"],
  ] as const)("detects %s as %s", (expression, frequency) => {
    expect(parseScheduleFrequency(expression, true)).toBe(frequency);
  });

  it("uses the default weekday schedule as a daily frequency", () => {
    const defaultState = DEFAULT_FORM_STATE();

    expect(parseScheduleFrequency(defaultState.cronExpression, true)).toBe(
      "daily",
    );
    expect(parseCronToMode(defaultState.cronExpression).days).toEqual([
      1, 2, 3, 4, 5,
    ]);
  });
});

describe("buildCronFromSchedule", () => {
  it("builds an hourly expression at the given minute", () => {
    expect(buildCronFromSchedule("hourly", "9", "0", [1, 2])).toBe("0 * * * *");
  });

  it("collapses a full week to a wildcard weekday", () => {
    expect(
      buildCronFromSchedule("daily", "9", "0", [0, 1, 2, 3, 4, 5, 6]),
    ).toBe("0 9 * * *");
  });

  it("sorts and joins a weekday subset", () => {
    expect(buildCronFromSchedule("daily", "9", "0", [5, 1, 3])).toBe(
      "0 9 * * 1,3,5",
    );
  });

  it.each([
    [[1, 2, 3], "0 9 * * 1-3"],
    [[1, 2, 3, 5], "0 9 * * 1-3,5"],
    [[1, 3, 5], "0 9 * * 1,3,5"],
  ] as const)("compresses weekday runs in %j", (days, expression) => {
    expect(buildCronFromSchedule("daily", "9", "0", [...days])).toBe(
      expression,
    );
  });
});

describe("buildScheduleCron", () => {
  it.each([
    ["hourly", "15 * * * *"],
    ["6h", "0 */6 * * *"],
    ["12h", "0 */12 * * *"],
    ["daily", "0 9 * * 1-5"],
    ["weekly", "0 9 * * 1"],
  ] as const)(
    "builds and detects the %s frequency",
    (frequency, expression) => {
      const built = buildScheduleCron(
        frequency,
        "9",
        frequency === "hourly" ? "15" : "0",
        frequency === "weekly" ? [1] : [1, 2, 3, 4, 5],
      );

      expect(built).toBe(expression);
      expect(parseScheduleFrequency(built ?? "", true)).toBe(frequency);
    },
  );

  it("does not synthesize expressions for manual or custom input", () => {
    expect(buildScheduleCron("manual", "9", "0", [1])).toBeNull();
    expect(buildScheduleCron("custom", "9", "0", [1])).toBeNull();
  });
});

describe("isValidCronExpression", () => {
  it.each(["0 9 * * 1-5", "*/15 * * * *", "0 0 1 * *"])(
    "accepts the valid expression %s",
    (expression) => {
      expect(isValidCronExpression(expression)).toBe(true);
    },
  );

  it.each(["", "   ", "not a cron", "0 9 * *", "99 99 * * *"])(
    "rejects the invalid expression %j",
    (expression) => {
      expect(isValidCronExpression(expression)).toBe(false);
    },
  );
});

describe("getScheduledRunChatState", () => {
  it("treats a non-scheduled chat as neither scheduled nor in progress", () => {
    expect(
      getScheduledRunChatState({ context: null, runStatus: "running" }),
    ).toEqual({ isScheduledRunChat: false, isRunInProgress: false });
  });

  it("is a scheduled-run chat but not in progress when no run is pinned", () => {
    expect(
      getScheduledRunChatState({
        context: { triggerId: "t1", runId: null },
        runStatus: undefined,
      }),
    ).toEqual({ isScheduledRunChat: true, isRunInProgress: false });
  });

  it("is in progress while the pinned run is running", () => {
    expect(
      getScheduledRunChatState({
        context: { triggerId: "t1", runId: "r1" },
        runStatus: "running",
      }),
    ).toEqual({ isScheduledRunChat: true, isRunInProgress: true });
  });

  it.each(["success", "failed"] as const)(
    "is not in progress once the run is %s",
    (runStatus) => {
      expect(
        getScheduledRunChatState({
          context: { triggerId: "t1", runId: "r1" },
          runStatus,
        }),
      ).toEqual({ isScheduledRunChat: true, isRunInProgress: false });
    },
  );

  it("is not in progress while the run status is still loading", () => {
    expect(
      getScheduledRunChatState({
        context: { triggerId: "t1", runId: "r1" },
        runStatus: undefined,
      }),
    ).toEqual({ isScheduledRunChat: true, isRunInProgress: false });
  });
});

describe("buildScheduleTriggerPayload", () => {
  const validForm = () => ({
    ...DEFAULT_FORM_STATE(),
    name: "Daily summary",
    agentId: "agent-1",
    messageTemplate: "Do the thing",
  });

  it("returns a trimmed payload when all fields are valid", () => {
    const payload = buildScheduleTriggerPayload({
      ...validForm(),
      name: "  Daily summary  ",
      cronExpression: "  0 9 * * 1-5  ",
    });
    expect(payload).toMatchObject({
      name: "Daily summary",
      cronExpression: "0 9 * * 1-5",
    });
  });

  it("returns null when the cron expression is invalid", () => {
    expect(
      buildScheduleTriggerPayload({
        ...validForm(),
        cronExpression: "not a cron",
      }),
    ).toBeNull();
  });

  it("returns null when a required field is missing", () => {
    expect(
      buildScheduleTriggerPayload({ ...validForm(), messageTemplate: "" }),
    ).toBeNull();
  });
});
