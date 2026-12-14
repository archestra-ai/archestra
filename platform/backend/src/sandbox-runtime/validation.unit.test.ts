import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import {
  validateArtifactPath,
  validateCommandId,
  validateCwd,
  validateHistory,
  validateHostFile,
  validateSecretEnv,
  validateUploadPath,
} from "./validation";

const ok = (check: () => void) => expect(check).not.toThrow();
const refused = (check: () => void) =>
  expect(check).toThrow(
    expect.objectContaining({ code: "ARCHESTRA_INVALID_INPUT" }),
  );

describe("upload paths", () => {
  test.each([
    ["/home/sandbox/input.csv", true],
    ["/skills/alpha/data/in.bin", true],
    ["input.csv", false],
    ["/etc/passwd", false],
    ["/home/sandbox/../etc/passwd", false],
    ["/home/sandbox/", false],
    ['/home/sandbox/a"b', false],
    ["/home/sandbox/a$b", false],
    ["/home/sandbox/a`b", false],
    ["/home/sandbox/a\\b", false],
    ["/home/sandbox/a\nb", false],
    ["/home/sandbox/a\0b", false],
  ])("%j accepted: %s", (uploadPath, accepted) => {
    (accepted ? ok : refused)(() => validateUploadPath(uploadPath));
  });
});

describe("artifact paths", () => {
  test.each([
    ["/skills/alpha/result.txt", true],
    ["out/report.txt", true],
    ["/etc/passwd", false],
    ["a/../b.txt", false],
    ["a\0b.txt", false],
    ["/skills/alpha/foo$bar", false],
  ])("%j accepted: %s", (artifactPath, accepted) => {
    (accepted ? ok : refused)(() => validateArtifactPath(artifactPath));
  });
});

test("a cwd stays under the sandbox roots", () => {
  ok(() => validateCwd("/home/sandbox"));
  ok(() => validateCwd("/skills/alpha"));
  refused(() => validateCwd("/tmp"));
  refused(() => validateCwd("relative"));
  refused(() => validateCwd("/home/sandbox/../../etc"));
});

test("secret variables are upper-case, unreserved, unique and bounded", () => {
  ok(() => validateSecretEnv([{ name: "TOKEN", value: "x" }]));
  ok(() => validateSecretEnv([{ name: "_LEADING", value: "x" }]));
  refused(() => validateSecretEnv([{ name: "lower", value: "x" }]));
  refused(() => validateSecretEnv([{ name: "_", value: "x" }]));
  refused(() => validateSecretEnv([{ name: "PATH", value: "x" }]));
  refused(() =>
    validateSecretEnv([{ name: "ARCHESTRA_SANDBOX_COMMAND_ID", value: "x" }]),
  );
  refused(() =>
    validateSecretEnv([
      { name: "A", value: "x" },
      { name: "A", value: "y" },
    ]),
  );
  refused(() =>
    validateSecretEnv([{ name: "BIG", value: "x".repeat(64 * 1024 + 1) }]),
  );
  refused(() =>
    validateSecretEnv(
      Array.from({ length: 17 }, (_, index) => ({
        name: `V${index}`,
        value: "x",
      })),
    ),
  );
});

test("command ids are short and plain", () => {
  ok(() => validateCommandId("0f9c-a_b"));
  refused(() => validateCommandId(""));
  refused(() => validateCommandId("a b"));
  refused(() => validateCommandId("x".repeat(129)));
});

describe("host-synced files", () => {
  const root = mkdtempSync(path.join(tmpdir(), "spool-"));
  const outside = mkdtempSync(path.join(tmpdir(), "outside-"));
  writeFileSync(path.join(root, "upload"), "bytes");
  writeFileSync(path.join(outside, "secret"), "bytes");
  mkdirSync(path.join(root, "dir"));
  symlinkSync(path.join(outside, "secret"), path.join(root, "escape"));

  test("only a regular file inside the spool root is read", () => {
    ok(() => validateHostFile(path.join(root, "upload"), root));
    refused(() => validateHostFile(path.join(outside, "secret"), root));
    refused(() => validateHostFile(path.join(root, "escape"), root));
    refused(() => validateHostFile(path.join(root, "dir"), root));
    refused(() => validateHostFile(path.join(root, "missing"), root));
  });

  test("a history step names its file's source exactly once", () => {
    const file = (extra: object) => [
      {
        kind: "file",
        file: {
          path: "/home/sandbox/a",
          encoding: "binary",
          content: "",
          ...extra,
        },
      },
    ];
    ok(() =>
      validateHistory(file({ hostPath: path.join(root, "upload") }), root),
    );
    refused(() =>
      validateHistory(file({ hostPath: path.join(root, "upload") }), undefined),
    );
    refused(() =>
      validateHistory(
        file({ hostPath: path.join(root, "upload"), content: "inline" }),
        root,
      ),
    );
    refused(() => validateHistory(file({}), root));
    ok(() => validateHistory(file({ encoding: "utf8", content: "hi" }), root));
  });

  test("a skill mount stays inside its own root", () => {
    const mount = (skillName: string, filePath: string) => [
      {
        kind: "skill_mount",
        skillMount: {
          skillName,
          files: [{ skillName, path: filePath, encoding: "utf8", content: "" }],
        },
      },
    ];
    ok(() => validateHistory(mount("alpha", "lib/a.py"), undefined));
    refused(() => validateHistory(mount("", "a.py"), undefined));
    refused(() => validateHistory(mount("..", "a.py"), undefined));
    refused(() => validateHistory(mount("alpha", "../a.py"), undefined));
    refused(() => validateHistory(mount("alpha", "/etc/a.py"), undefined));
  });
});
