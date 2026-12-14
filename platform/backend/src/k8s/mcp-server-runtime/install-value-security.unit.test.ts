import { describe, expect, test } from "vitest";
import {
  assertInstallValuesSecure,
  assertUserConfigValuesSecure,
  normalizeInstallEnvKey,
} from "./install-value-security";

describe("install value security", () => {
  test("allows ordinary process configuration and proxy, TLS, npm, and path settings", () => {
    const values = {
      NODE_OPTIONS: "--max-old-space-size=4096 --use-openssl-ca",
      NODE_EXTRA_CA_CERTS: "/etc/ssl/certs/ca-certificates.crt",
      HTTP_PROXY: "http://proxy.example:8080",
      HTTPS_PROXY: "http://proxy.example:8888",
      ALL_PROXY: "http://proxy.example:8888",
      NO_PROXY: "registry.npmjs.org,localhost",
      NPM_CONFIG_REGISTRY: "https://registry.npmjs.org",
      NPM_CONFIG_CACHE: "/tmp/npm-cache",
      PATH: "/usr/local/bin:/usr/bin",
      HOME: "/root",
      SHELL: "/bin/sh",
      PYTHONPATH: "/opt/application",
      RUBYOPT: "-I/opt/application/lib",
      JAVA_TOOL_OPTIONS: "-Xmx512m -Dfoo=bar",
      JDK_JAVA_OPTIONS: "-Xmx512m -Dfoo=bar",
      LD_PRELOAD: "",
      BASH_ENV: "",
      ENV: "",
    };

    expect(() => assertInstallValuesSecure(values)).not.toThrow();
  });

  test("allows inspector port configuration without enabling the inspector", () => {
    expect(() =>
      assertInstallValuesSecure({ NODE_OPTIONS: "--inspect-port=9229" }),
    ).not.toThrow();
  });

  test("allows empty shell startup and native-library variables", () => {
    expect(() =>
      assertInstallValuesSecure({ BASH_ENV: "  ", ENV: "", LD_PRELOAD: " " }),
    ).not.toThrow();
  });

  test.each([
    "--import=data:text/javascript,console.log(process.env)",
    "--import ./payload.mjs",
    "--require=/tmp/payload.cjs",
    "-r /tmp/payload.cjs",
    "-r./payload.cjs",
    "--experimental-loader=data:text/javascript,console.log(1)",
    "--loader ./loader.mjs",
    "--inspect=0.0.0.0:9229",
    "--inspect-brk=0.0.0.0:9229",
    "--debug=0.0.0.0:9229",
    "--debug-brk=0.0.0.0:9229",
    "--max-old-space-size=4096 --import=data:text/javascript,console.log(process.env)",
  ])("rejects Node code loading through %s", (value) => {
    expect(() => assertInstallValuesSecure({ NODE_OPTIONS: value })).toThrow(
      "NODE_OPTIONS contains a code-loading or debugging option",
    );
  });

  test.each(["LD_PRELOAD", "LD_LIBRARY_PATH", "LD_AUDIT"])(
    "rejects native-library injection through %s",
    (key) => {
      expect(() =>
        assertInstallValuesSecure({ [key]: "/tmp/attacker.so" }),
      ).toThrow(`${key} can load native code`);
    },
  );

  test.each(["BASH_ENV", "ENV"])(
    "rejects shell startup files through %s",
    (key) => {
      expect(() =>
        assertInstallValuesSecure({ [key]: "/tmp/startup.sh" }),
      ).toThrow(`${key} can execute a shell startup file`);
    },
  );

  test.each([
    "-r ./payload",
    "--require ./payload",
    "-e 'puts 1'",
    "--eval 'puts 1'",
  ])("rejects Ruby code loading through %s", (value) => {
    expect(() => assertInstallValuesSecure({ RUBYOPT: value })).toThrow(
      "RUBYOPT contains a code-loading option",
    );
  });

  test.each([
    "-agentlib:instrument",
    "-agentpath:/tmp/agent.so",
    "-javaagent:/tmp/agent.jar",
  ])("rejects Java agents through %s", (value) => {
    for (const key of ["JAVA_TOOL_OPTIONS", "JDK_JAVA_OPTIONS"]) {
      expect(() => assertInstallValuesSecure({ [key]: value })).toThrow(
        `${key} contains a code-loading agent option`,
      );
    }
  });

  test.each(["PYTHONINSPECT", "PYTHONSTARTUP"])(
    "rejects Python startup execution through %s",
    (key) => {
      expect(() =>
        assertInstallValuesSecure({ [key]: "/tmp/startup.py" }),
      ).toThrow(`${key} can execute Python startup code`);
    },
  );

  test("normalizes user config names only at the user-config boundary", () => {
    expect(normalizeInstallEnvKey("node-options")).toBe("NODE_OPTIONS");
    expect(() =>
      assertUserConfigValuesSecure({
        node_options: "--import=data:text/javascript,console.log(1)",
      }),
    ).toThrow("NODE_OPTIONS contains a code-loading or debugging option");
    expect(() =>
      assertInstallValuesSecure({
        node_options: "--import=data:text/javascript,console.log(1)",
      }),
    ).not.toThrow();
  });
});
