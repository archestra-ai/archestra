import { execFileSync } from "node:child_process";
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { InvalidSshKeyError, parseSshPrivateKey } from "./ssh-key";

const dir = mkdtempSync(join(tmpdir(), "ssh-key-"));
afterAll(() => rmSync(dir, { recursive: true }));

function sshKeygen(name: string, ...args: string[]) {
  const file = join(dir, name);
  execFileSync("ssh-keygen", ["-q", "-C", "test", "-f", file, ...args]);
  return {
    privateKey: readFileSync(file, "utf8"),
    publicKey: readFileSync(`${file}.pub`, "utf8")
      .split(" ")
      .slice(0, 2)
      .join(" "),
  };
}

describe("parseSshPrivateKey", () => {
  it.each([
    ["ed25519", ["-t", "ed25519"]],
    ["rsa", ["-t", "rsa", "-b", "2048"]],
    ["ecdsa-256", ["-t", "ecdsa", "-b", "256"]],
    ["ecdsa-384", ["-t", "ecdsa", "-b", "384"]],
    ["ecdsa-521", ["-t", "ecdsa", "-b", "521"]],
    ["rsa-pem", ["-t", "rsa", "-b", "2048", "-m", "PEM"]],
    ["ecdsa-pem", ["-t", "ecdsa", "-m", "PEM"]],
  ])("reads what ssh-keygen writes: %s", (name, args) => {
    const written = sshKeygen(name, "-N", "", ...args);
    // As pasted on Windows, without the last newline.
    const parsed = parseSshPrivateKey(
      written.privateKey.trim().replaceAll("\n", "\r\n"),
    );

    expect(parsed.publicKey).toBe(written.publicKey);
    // As a single-line field pastes it, without line breaks.
    expect(parseSshPrivateKey(written.privateKey.replaceAll("\n", ""))).toEqual(
      parsed,
    );
    const key = createPrivateKey(parsed.privateKey);
    const digest = name === "ed25519" ? null : "sha256";
    const data = Buffer.from("data");
    expect(
      verify(digest, data, createPublicKey(key), sign(digest, data, key)),
    ).toBe(true);
  });

  it.each([
    ["OpenSSH", []],
    ["PEM", ["-m", "PEM"]],
  ])("says when an %s key has a passphrase", (name, args) => {
    const { privateKey } = sshKeygen(
      `locked-${name}`,
      ...["-t", "rsa", "-b", "2048", "-N", "passphrase", ...args],
    );
    expect(() => parseSshPrivateKey(privateKey)).toThrow(/has a passphrase/);
  });

  it("refuses a short RSA key and a key type SSH does not use", () => {
    const pem = (key: ReturnType<typeof createPrivateKey>) =>
      key.export({ type: "pkcs8", format: "pem" }).toString();
    for (const { privateKey } of [
      generateKeyPairSync("rsa", { modulusLength: 1024 }),
      generateKeyPairSync("x25519"),
    ])
      expect(() => parseSshPrivateKey(pem(privateKey))).toThrow(
        /Use an Ed25519/,
      );
  });

  it("refuses anything else without quoting it", () => {
    const { publicKey, privateKey } = sshKeygen("cut", "-N", "", "-t", "rsa");
    for (const value of [
      "hunter2",
      publicKey,
      `${privateKey.slice(0, 400)}\n-----END OPENSSH PRIVATE KEY-----`,
    ]) {
      const error = (() => {
        try {
          parseSshPrivateKey(value);
        } catch (thrown) {
          return thrown as Error;
        }
      })();
      expect(error).toBeInstanceOf(InvalidSshKeyError);
      expect(error?.message).not.toContain(value.slice(0, 7));
    }
  });
});
