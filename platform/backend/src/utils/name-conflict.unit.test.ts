import { describe, expect, test, vi } from "vitest";
import { saveWithNameCheck, violatesAny } from "./name-conflict";

const NAME_INDEX = "things_name_uidx";

/** A unique violation as Drizzle hands it over: the driver error is the cause. */
function uniqueViolation(constraint: string): Error {
  const driverError = Object.assign(
    new Error(`duplicate key value violates unique constraint "${constraint}"`),
    { code: "23505", constraint },
  );
  return new Error("Failed query: insert into things", { cause: driverError });
}

function save<T>(params: {
  write: () => Promise<T>;
  recheck?: () => Promise<void>;
}) {
  return saveWithNameCheck({
    checked: undefined,
    recheck: params.recheck ?? (async () => {}),
    write: params.write,
    isNameViolation: violatesAny(NAME_INDEX),
    taken: () => new Error("taken"),
  });
}

describe("saveWithNameCheck", () => {
  test("answers with the check's own error when the check now sees the winner", async () => {
    const write = vi.fn().mockRejectedValue(uniqueViolation(NAME_INDEX));
    const recheck = vi.fn().mockRejectedValue(new Error("held by Ops"));

    await expect(save({ write, recheck })).rejects.toThrow("held by Ops");
    expect(write).toHaveBeenCalledTimes(1);
  });

  test("writes once more when the winner is gone by the second check", async () => {
    const write = vi
      .fn()
      .mockRejectedValueOnce(uniqueViolation(NAME_INDEX))
      .mockResolvedValueOnce("saved");

    await expect(save({ write })).resolves.toBe("saved");
    expect(write).toHaveBeenCalledTimes(2);
  });

  test("hands the second check's result to the second write", async () => {
    const write = vi
      .fn<(checked: string) => Promise<string>>()
      .mockRejectedValueOnce(uniqueViolation(NAME_INDEX))
      .mockImplementationOnce(async (checked) => checked);

    await expect(
      saveWithNameCheck({
        checked: "first",
        recheck: async () => "second",
        write,
        isNameViolation: violatesAny(NAME_INDEX),
        taken: () => new Error("taken"),
      }),
    ).resolves.toBe("second");
    expect(write).toHaveBeenNthCalledWith(1, "first");
  });

  test("stops after two violations and answers that the name is taken", async () => {
    const write = vi.fn().mockRejectedValue(uniqueViolation(NAME_INDEX));

    await expect(save({ write })).rejects.toThrow("taken");
    expect(write).toHaveBeenCalledTimes(2);
  });

  test("passes any other error through without a second check", async () => {
    const recheck = vi.fn();
    const otherIndex = uniqueViolation("things_identifier_uidx");

    await expect(
      save({ write: () => Promise.reject(otherIndex), recheck }),
    ).rejects.toBe(otherIndex);
    await expect(
      save({ write: () => Promise.reject(new Error("timeout")), recheck }),
    ).rejects.toThrow("timeout");
    expect(recheck).not.toHaveBeenCalled();
  });
});
