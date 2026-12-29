import { execFileSync } from "node:child_process";
import { describe, expect, test } from "vitest";
import {
  buildContainerName,
  packSecretFiles,
  parseCpu,
} from "./container-spec";

describe("buildContainerName", () => {
  const id = "0b9d1c5e-5b0f-4c5e-9d0e-3f1f6a7b8c9d";

  test("stays a valid host name for any server name", () => {
    for (const name of ["GitHub", "a".repeat(200), "Ünï çødé / x", "--", ""]) {
      const result = buildContainerName(name, id);
      expect(result).toMatch(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])$/);
      expect(result.endsWith(id)).toBe(true);
    }
  });
});

describe("packSecretFiles", () => {
  test("unpacks to the files with their exact bytes, readable by any user", () => {
    const value = `line\n${"ü".repeat(600)}`;
    const tar = packSecretFiles([
      { key: "TOKEN", value },
      { key: "ca.pem", value: "" },
    ]);

    const list = execFileSync("tar", ["-tvf", "-"], { input: tar }).toString();
    expect(list).toMatch(/drwxr-xr-x.*secrets\//);
    expect(list).toMatch(/-r--r--r--.*secrets\/TOKEN/);
    expect(list).toMatch(/-r--r--r--.*secrets\/ca\.pem/);
    expect(
      execFileSync("tar", ["-xOf", "-", "secrets/TOKEN"], {
        input: tar,
      }).toString(),
    ).toBe(value);
  });

  test.each(["../etc/passwd", "a/b", "..", ""])(
    "refuses %j, which would leave the directory",
    (key) => {
      expect(() => packSecretFiles([{ key, value: "x" }])).toThrow(
        "cannot be delivered as a file",
      );
    },
  );
});

describe("parseCpu", () => {
  test("reads cores and millicores as billionths", () => {
    expect(parseCpu("2")).toBe(2e9);
    expect(parseCpu("250m")).toBe(250e6);
    expect(() => parseCpu("lots")).toThrow("not an amount of CPU");
  });
});
