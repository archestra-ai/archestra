import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { defaultRuntimeHandoffInstructions } from "@archestra/shared/consts";
import { parse as parseToml } from "smol-toml";
import { expect, test } from "vitest";
import { renderSetupScript } from "../index";
import { CODEX_HANDOFF_HELPER } from "../payloads/codex-handoff";
import { CODEX_GUARD_CLIENT, COPILOT_GUARD_CLIENT } from "./clients";
import {
  buildStartupGuardInstallSection,
  type StartupGuardContext,
} from "./startup-guard";

const exec = promisify(execFile);

test("Windows npm Codex shim preserves multiword handoff config at launch", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "codex shim "));
  const shim = path.join(home, "codex.cmd");
  const entry = path.join(home, "node_modules/@openai/codex/bin/codex.js");
  const helper = path.join(home, "handoff.cjs");
  const result = path.join(home, "args.json");
  const marker = path.join(home, "launched");
  const args = [
    "-c",
    `developer_instructions=${JSON.stringify(defaultRuntimeHandoffInstructions("Archestra"))}`,
    "-c",
    "model_provider=llm_proxy",
    "exec",
    "hello",
  ];
  try {
    await mkdir(path.dirname(entry), { recursive: true });
    await writeFile(shim, "npm shim placeholder");
    await writeFile(
      entry,
      "require('node:fs').writeFileSync(process.env.CODEX_TEST_RESULT, JSON.stringify({args:process.argv.slice(2),marker:process.env.ARCHESTRA_CODEX_LAUNCH_MARKER,codexHome:process.env.CODEX_HOME,path:process.env.PATH})); process.exit(23);",
    );
    await writeFile(helper, CODEX_HANDOFF_HELPER);
    await expect(
      exec(process.execPath, [helper, "--launch", shim], {
        env: {
          ...process.env,
          CODEX_HOME: home,
          CODEX_TEST_RESULT: result,
          ARCHESTRA_CODEX_LAUNCH_MARKER: marker,
          ARCHESTRA_CODEX_LAUNCH_ARGS: Buffer.from(
            JSON.stringify(args),
          ).toString("base64"),
        },
      }),
    ).rejects.toMatchObject({ code: 23 });
    expect(JSON.parse(await readFile(result, "utf8"))).toEqual({
      args,
      codexHome: home,
      path: process.env.PATH,
    });
    expect(await readFile(marker, "utf8")).toBe("");

    await writeFile(entry, "process.exit(125);");
    const exitMarker = path.join(home, "exit-125");
    await expect(
      exec(process.execPath, [helper, "--launch", shim], {
        env: {
          ...process.env,
          ARCHESTRA_CODEX_LAUNCH_MARKER: exitMarker,
          ARCHESTRA_CODEX_LAUNCH_ARGS: Buffer.from(
            JSON.stringify(args),
          ).toString("base64"),
        },
      }),
    ).rejects.toMatchObject({ code: 125 });
    expect(await readFile(exitMarker, "utf8")).toBe("");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Windows npm Codex shim prepares every model for direct calls", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "codex direct "));
  const shim = path.join(home, "codex.cmd");
  const entry = path.join(home, "node_modules/@openai/codex/bin/codex.js");
  const helper = path.join(home, "handoff.cjs");
  const codexHome = path.join(home, "config with spaces");
  try {
    await mkdir(path.dirname(entry), { recursive: true });
    await writeFile(shim, "npm shim placeholder");
    await writeFile(
      entry,
      `if (process.argv[2] !== 'debug') process.exit(1);
require('node:fs').writeFileSync(require('node:path').join(process.env.CODEX_HOME, 'models_cache.json'), JSON.stringify({fetched_at:new Date().toISOString()}));
process.stdout.write(JSON.stringify({models:[{slug:'one',tool_mode:'code_mode_only',supports_search_tool:true},{slug:'two',tool_mode:null,supports_search_tool:true}]}));`,
    );
    await writeFile(helper, CODEX_HANDOFF_HELPER);
    const { stdout } = await exec(
      process.execPath,
      [helper, "--direct", shim, "--output-base64"],
      { env: { ...process.env, CODEX_HOME: codexHome } },
    );
    const config = Buffer.from(stdout, "base64").toString("utf8");
    const catalog = JSON.parse(
      await readFile(JSON.parse(config.split("=")[1]), "utf8"),
    );
    expect(catalog.models).toEqual([
      { slug: "one", tool_mode: "direct", supports_search_tool: false },
      { slug: "two", tool_mode: "direct", supports_search_tool: false },
    ]);
    await writeFile(entry, "process.stdout.write('{}');");
    await expect(
      exec(process.execPath, [helper, "--direct", shim], {
        env: { ...process.env, CODEX_HOME: codexHome },
      }),
    ).rejects.toMatchObject({ code: 1 });
    expect(
      JSON.parse(await readFile(JSON.parse(config.split("=")[1]), "utf8")),
    ).toEqual(catalog);
    await rm(JSON.parse(config.split("=")[1]));
    await expect(
      exec(process.execPath, [helper, "--direct", shim], {
        env: { ...process.env, CODEX_HOME: codexHome },
      }),
    ).rejects.toMatchObject({ code: 1 });
    await expect(
      readFile(JSON.parse(config.split("=")[1]), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("nested network-blocked Codex shell reuses only a recent direct catalog without discovery or config writes", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "codex nested "));
  const shim = path.join(home, "codex.cmd");
  const entry = path.join(home, "node_modules/@openai/codex/bin/codex.js");
  const helper = path.join(home, "handoff.cjs");
  const codexHome = path.join(home, "config with spaces");
  const catalogPath = path.join(
    codexHome,
    "archestra-direct-model-catalog.json",
  );
  const seen = path.join(home, "seen.json");
  const config = `model = "gpt-6-luna"
approval_policy = "on-request"
sandbox_mode = "workspace-write"
`;
  const prepared = {
    fetched_at: new Date().toISOString(),
    models: [
      {
        slug: "gpt-6-luna",
        tool_mode: "direct",
        supports_search_tool: false,
      },
    ],
  };
  const nested = {
    ...process.env,
    CODEX_HOME: codexHome,
    CODEX_SANDBOX_NETWORK_DISABLED: "1",
    CODEX_SANDBOX: "seatbelt",
    CODEX_THREAD_ID: "thread-1",
    CODEX_SESSION_ID: "session-1",
  };
  try {
    await mkdir(path.dirname(entry), { recursive: true });
    await mkdir(codexHome);
    await writeFile(path.join(codexHome, "config.toml"), config);
    await writeFile(catalogPath, JSON.stringify(prepared));
    await writeFile(shim, "npm shim placeholder");
    await writeFile(
      entry,
      `const fs = require('node:fs');
const env = process.env;
fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({home: env.CODEX_HOME, sandbox: env.CODEX_SANDBOX, network: env.CODEX_SANDBOX_NETWORK_DISABLED, thread: env.CODEX_THREAD_ID, session: env.CODEX_SESSION_ID}));
process.exit(2);`,
    );
    await writeFile(helper, CODEX_HANDOFF_HELPER);
    // A new file can be slightly ahead of Date.now() on a high-resolution
    // filesystem. It remains recent; a substantial future timestamp does not.
    const slightlyAhead = new Date(Date.now() + 500);
    await utimes(catalogPath, slightlyAhead, slightlyAhead);
    for (const args of [
      ["exec", "--help"],
      ["exec", "verify the gateway"],
    ]) {
      const { stdout } = await exec(
        process.execPath,
        [helper, "--direct", shim, "--output-base64", ...args],
        { env: nested },
      );
      expect(Buffer.from(stdout, "base64").toString("utf8")).toBe(
        `model_catalog_json=${JSON.stringify(catalogPath)}`,
      );
    }
    await expect(readFile(seen)).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.parse(await readFile(catalogPath, "utf8"))).toEqual(prepared);
    expect(await readFile(path.join(codexHome, "config.toml"), "utf8")).toBe(
      config,
    );
    const farAhead = new Date(Date.now() + 60_000);
    await utimes(catalogPath, farAhead, farAhead);
    await expect(
      exec(process.execPath, [helper, "--direct", shim, "exec", "--help"], {
        env: nested,
      }),
    ).rejects.toMatchObject({ code: 1 });
    await writeFile(
      catalogPath,
      JSON.stringify({
        models: [
          {
            slug: "gpt-6-luna",
            tool_mode: "code_mode_only",
            supports_search_tool: true,
          },
        ],
      }),
    );
    await expect(
      exec(
        process.execPath,
        [helper, "--direct", shim, "exec", "verify the gateway"],
        { env: nested },
      ),
    ).rejects.toMatchObject({ code: 1 });
    await writeFile(
      catalogPath,
      JSON.stringify({
        ...prepared,
        fetched_at: new Date(Date.now() - 86400000 - 1000).toISOString(),
      }),
    );
    await expect(
      exec(process.execPath, [helper, "--direct", shim, "exec", "verify"], {
        env: nested,
      }),
    ).rejects.toMatchObject({ code: 1 });
    await writeFile(catalogPath, JSON.stringify(prepared));
    const stale = new Date(Date.now() - 86400000 - 1000);
    await utimes(catalogPath, stale, stale);
    await expect(
      exec(process.execPath, [helper, "--direct", shim, "exec", "--help"], {
        env: nested,
      }),
    ).rejects.toMatchObject({ code: 1 });
    await expect(
      exec(process.execPath, [helper, "--install-direct", shim], {
        env: nested,
      }),
    ).rejects.toMatchObject({ code: 1 });
    expect(await readFile(path.join(codexHome, "config.toml"), "utf8")).toBe(
      config,
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a normal launch still refuses a failed catalog refresh even when a prepared catalog exists", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "codex normal refuse "));
  const shim = path.join(home, "codex.cmd");
  const entry = path.join(home, "node_modules/@openai/codex/bin/codex.js");
  const helper = path.join(home, "handoff.cjs");
  const codexHome = path.join(home, "config");
  try {
    await mkdir(path.dirname(entry), { recursive: true });
    await mkdir(codexHome);
    await writeFile(
      path.join(codexHome, "config.toml"),
      'model = "gpt-6-luna"\n',
    );
    await writeFile(
      path.join(codexHome, "archestra-direct-model-catalog.json"),
      JSON.stringify({
        models: [
          {
            slug: "gpt-6-luna",
            tool_mode: "direct",
            supports_search_tool: false,
          },
        ],
      }),
    );
    await writeFile(shim, "npm shim placeholder");
    await writeFile(entry, "process.exit(2);");
    await writeFile(helper, CODEX_HANDOFF_HELPER);
    await expect(
      exec(process.execPath, [helper, "--direct", shim, "exec", "verify"], {
        env: {
          ...process.env,
          CODEX_HOME: codexHome,
          CODEX_THREAD_ID: "",
          CODEX_SANDBOX_NETWORK_DISABLED: "",
        },
      }),
    ).rejects.toMatchObject({ code: 1 });
    await expect(
      exec(process.execPath, [helper, "--direct", shim, "exec", "verify"], {
        env: {
          ...process.env,
          CODEX_HOME: codexHome,
          CODEX_SANDBOX_NETWORK_DISABLED: "1",
          CODEX_THREAD_ID: "",
        },
      }),
    ).rejects.toMatchObject({ code: 1 });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("nested Codex shell refuses when the prepared catalog lacks the selected model", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "codex nested model "));
  const shim = path.join(home, "codex.cmd");
  const entry = path.join(home, "node_modules/@openai/codex/bin/codex.js");
  const helper = path.join(home, "handoff.cjs");
  const codexHome = path.join(home, "config");
  const nested = {
    ...process.env,
    CODEX_HOME: codexHome,
    CODEX_SANDBOX_NETWORK_DISABLED: "1",
    CODEX_THREAD_ID: "thread-1",
  };
  try {
    await mkdir(path.dirname(entry), { recursive: true });
    await mkdir(codexHome);
    await writeFile(
      path.join(codexHome, "config.toml"),
      'model = "gpt-6-luna"\n',
    );
    await writeFile(
      path.join(codexHome, "archestra-direct-model-catalog.json"),
      JSON.stringify({
        models: [
          {
            slug: "gpt-6-luna",
            tool_mode: "direct",
            supports_search_tool: false,
          },
        ],
      }),
    );
    await writeFile(shim, "npm shim placeholder");
    await writeFile(
      entry,
      `require('node:fs').writeFileSync(require('node:path').join(process.env.CODEX_HOME, 'models_cache.json'), JSON.stringify({fetched_at: new Date().toISOString()}));
process.stdout.write(JSON.stringify({models:[{slug:'other', tool_mode:'code_mode_only'}]}));`,
    );
    await writeFile(helper, CODEX_HANDOFF_HELPER);
    await expect(
      exec(
        process.execPath,
        [helper, "--direct", shim, "exec", "-m", "other", "verify"],
        {
          env: nested,
        },
      ),
    ).rejects.toMatchObject({ code: 1 });
    await writeFile(entry, "process.exit(2);");
    await writeFile(
      path.join(codexHome, "archestra-direct-model-catalog.json"),
      JSON.stringify({
        models: [
          { slug: "other", tool_mode: "direct", supports_search_tool: false },
        ],
      }),
    );
    await expect(
      exec(process.execPath, [helper, "--direct", shim, "exec", "--help"], {
        env: nested,
      }),
    ).rejects.toMatchObject({ code: 1 });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Codex launch keeps the nested sandbox environment", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "codex launch env "));
  const shim = path.join(home, "codex.cmd");
  const entry = path.join(home, "node_modules/@openai/codex/bin/codex.js");
  const helper = path.join(home, "handoff.cjs");
  const result = path.join(home, "args.json");
  const marker = path.join(home, "launched");
  try {
    await mkdir(path.dirname(entry), { recursive: true });
    await writeFile(shim, "npm shim placeholder");
    await writeFile(
      entry,
      "require('node:fs').writeFileSync(process.env.CODEX_TEST_RESULT, JSON.stringify({network:process.env.CODEX_SANDBOX_NETWORK_DISABLED,thread:process.env.CODEX_THREAD_ID,sandbox:process.env.CODEX_SANDBOX})); process.exit(23);",
    );
    await writeFile(helper, CODEX_HANDOFF_HELPER);
    await expect(
      exec(process.execPath, [helper, "--launch", shim], {
        env: {
          ...process.env,
          CODEX_TEST_RESULT: result,
          ARCHESTRA_CODEX_LAUNCH_MARKER: marker,
          ARCHESTRA_CODEX_LAUNCH_ARGS: Buffer.from(
            JSON.stringify(["exec", "verify the gateway"]),
          ).toString("base64"),
          CODEX_SANDBOX_NETWORK_DISABLED: "1",
          CODEX_THREAD_ID: "thread-1",
          CODEX_SANDBOX: "seatbelt",
        },
      }),
    ).rejects.toMatchObject({ code: 23 });
    expect(JSON.parse(await readFile(result, "utf8"))).toEqual({
      network: "1",
      thread: "thread-1",
      sandbox: "seatbelt",
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test.each([
  "features = { code_mode_host = true, js_repl = false }",
  '"features" = { "code_mode_host" = true, js_repl = false } # keep comment',
  'features = { "co\\u0064e_mode_host" = true, js_repl = false }',
  'features = { "code_mode_host" = true, "escaped\\\\U00000022" = false }',
  'features = { js_repl = false, note = "code_mode_host = true, }", nested = { code_mode_host = true } }',
  "features = { js_repl = false }",
  '["features"]\n"code_mode_host" = true\njs_repl = false',
  '["feat\\U00000075res"]\ncode_mode_host = true\njs_repl = false',
  "['features']\n'code_mode_host' = true\njs_repl = false",
  '"features"."code_mode_host" = true\nfeatures.js_repl = false',
])(
  "Codex direct setup preserves and restores valid feature syntax: %s",
  async (features) => {
    const home = await mkdtemp(path.join(tmpdir(), "codex feature syntax "));
    const shim = path.join(home, "codex.cmd");
    const entry = path.join(home, "node_modules/@openai/codex/bin/codex.js");
    const helper = path.join(home, "handoff.cjs");
    const configFile = path.join(home, "config.toml");
    const original = `"model" = "fixture-model"\n"model_catalog_json" = "user-models.json"\n"web_search" = "live"\napproval_policy = "on-request"\nsandbox_mode = "workspace-write"\n${features}\n[tools]\nother_tool = "keep"\n`;
    const env = { ...process.env, CODEX_HOME: home };
    try {
      await mkdir(path.dirname(entry), { recursive: true });
      await writeFile(shim, "npm shim placeholder");
      await writeFile(
        entry,
        `const fs = require('node:fs');
if (fs.readFileSync(require('node:path').join(process.env.CODEX_HOME, 'config.toml'), 'utf8').includes('user-models.json')) process.exit(98);
fs.writeFileSync(require('node:path').join(process.env.CODEX_HOME, 'models_cache.json'), JSON.stringify({fetched_at:new Date().toISOString()}));
process.stdout.write(JSON.stringify({models:[{slug:'fixture-model',tool_mode:'code_mode_only'}]}));`,
      );
      await writeFile(helper, CODEX_HANDOFF_HELPER);
      await writeFile(configFile, original);
      const before = parseToml(original);
      for (let iteration = 0; iteration < 2; iteration++) {
        await exec(process.execPath, [helper, "--install-direct", shim], {
          env,
        });
        expect(parseToml(await readFile(configFile, "utf8"))).toEqual({
          ...before,
          web_search: "disabled",
          model_catalog_json: "archestra-direct-model-catalog.json",
          features: { ...(before.features as object), code_mode_host: false },
        });
      }
      await exec(process.execPath, [helper, "--remove-direct"], { env });
      expect(parseToml(await readFile(configFile, "utf8"))).toEqual(before);
      const restored = await readFile(configFile, "utf8");
      for (const line of features.split("\n")) expect(restored).toContain(line);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.each([
  {
    key: "web_search",
    assignment: 'web_search = """li\\\n  ve"""',
    value: "live",
  },
  {
    key: "model_catalog_json",
    assignment: '"model_catalog_json" = """user-\\\r\n  models.json"""',
    value: "user-models.json",
  },
])(
  "Codex direct setup rejects multiline managed root $key without writes",
  async ({ key, assignment, value }) => {
    const home = await mkdtemp(path.join(tmpdir(), "codex multiline root "));
    const shim = path.join(home, "codex.cmd");
    const entry = path.join(home, "node_modules/@openai/codex/bin/codex.js");
    const helper = path.join(home, "handoff.cjs");
    const configFile = path.join(home, "config.toml");
    const discovery = path.join(home, "discovery-started");
    const original = `model = "fixture-model"\n${assignment}\n[features]\ncode_mode_host = true\n`;
    try {
      await mkdir(path.dirname(entry), { recursive: true });
      await writeFile(shim, "npm shim placeholder");
      await writeFile(
        entry,
        `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(discovery)}, '');
fs.writeFileSync(require('node:path').join(process.env.CODEX_HOME, 'models_cache.json'), JSON.stringify({fetched_at:new Date().toISOString()}));
process.stdout.write(JSON.stringify({models:[{slug:'fixture-model'}]}));`,
      );
      await writeFile(helper, CODEX_HANDOFF_HELPER);
      await writeFile(configFile, original);
      expect(parseToml(original)[key]).toBe(value);
      await expect(
        exec(process.execPath, [helper, "--install-direct", shim], {
          env: { ...process.env, CODEX_HOME: home },
        }),
      ).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining(
          `Unsupported multiline Codex ${key} value; use a single-line string.`,
        ),
      });
      expect(await readFile(configFile)).toEqual(Buffer.from(original));
      expect(await readFile(configFile, "utf8")).not.toContain(
        "# >>> archestra:codex-direct:",
      );
      await expect(readFile(discovery)).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(
        readFile(path.join(home, "archestra-direct-model-catalog.json")),
      ).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test("Codex catalog checks honor quoted profile names and model keys", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "codex quoted profile "));
  const shim = path.join(home, "codex.cmd");
  const entry = path.join(home, "node_modules/@openai/codex/bin/codex.js");
  const helper = path.join(home, "handoff.cjs");
  const configFile = path.join(home, "config.toml");
  const original =
    '"model" = "fixture-model"\n[profiles."future.model"]\n"model" = "missing-model"\n';
  const env = { ...process.env, CODEX_HOME: home };
  try {
    await mkdir(path.dirname(entry), { recursive: true });
    await writeFile(shim, "npm shim placeholder");
    await writeFile(
      entry,
      `require('node:fs').writeFileSync(require('node:path').join(process.env.CODEX_HOME, 'models_cache.json'), JSON.stringify({fetched_at:new Date().toISOString()}));
process.stdout.write(JSON.stringify({models:[{slug:'fixture-model',tool_mode:'code_mode_only'}]}));`,
    );
    await writeFile(helper, CODEX_HANDOFF_HELPER);
    await writeFile(configFile, original);
    for (const args of [
      ["--profile", "future.model"],
      ["-c", '"profile"="future.model"'],
      ["-c", '"model"="missing-model"'],
      ["-c", '"model"="missing-model" # model selection'],
      [
        "--profile",
        "future.model",
        "-c",
        'profiles."future.model".model="other-missing"',
      ],
    ]) {
      await expect(
        exec(process.execPath, [helper, "--install-direct", shim, ...args], {
          env,
        }),
      ).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining("Selected model is missing"),
      });
      expect(await readFile(configFile, "utf8")).toBe(original);
    }
    await exec(
      process.execPath,
      [
        helper,
        "--install-direct",
        shim,
        "-c",
        'developer_instructions="Keep unrelated settings" # unrelated override',
      ],
      { env },
    );
    expect(parseToml(await readFile(configFile, "utf8"))).toMatchObject({
      model: "fixture-model",
      profiles: { "future.model": { model: "missing-model" } },
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test.each(["refresh", "file", "login", "logout", "failure", "auto", "keyring"])(
  "catalog discovery keeps native credentials without stale write-back during %s",
  async (operation) => {
    const home = await mkdtemp(path.join(tmpdir(), "codex credentials "));
    const shim = path.join(home, "codex.cmd");
    const cli = path.join(home, "node_modules/@openai/codex/bin/codex.js");
    const helper = path.join(home, "handoff.cjs");
    const codexHome = path.join(home, "native home");
    const authFile = path.join(codexHome, "auth.json");
    const configFile = path.join(codexHome, "config.toml");
    const probeFile = path.join(home, "discovery.json");
    const config =
      'model = "fixture-model"\napproval_policy = "on-request"\n' +
      (["auto", "keyring", "file"].includes(operation)
        ? `cli_auth_credentials_store = "${operation}" # credential backend\n`
        : "");
    try {
      await mkdir(path.dirname(cli), { recursive: true });
      await mkdir(codexHome);
      await writeFile(shim, "npm shim placeholder");
      await writeFile(helper, CODEX_HANDOFF_HELPER);
      await writeFile(configFile, config);
      await writeFile(authFile, JSON.stringify({ token: "fixture-original" }));
      const originalAuth = await stat(authFile);
      await writeFile(
        cli,
        `const fs = require('node:fs');
const path = require('node:path');
const nativeAuth = ${JSON.stringify(authFile)};
const shadowAuth = path.join(process.env.CODEX_HOME, 'auth.json');
const source = fs.statSync(nativeAuth, { bigint: true });
const linked = fs.statSync(shadowAuth, { bigint: true });
fs.writeFileSync(${JSON.stringify(probeFile)}, JSON.stringify({home:process.env.CODEX_HOME,shared:source.dev === linked.dev && source.ino === linked.ino}));
fs.writeFileSync(shadowAuth, JSON.stringify({token:'fixture-rotated'}));
if (${JSON.stringify(operation)} === 'login') {
  fs.writeFileSync(nativeAuth + '.login', JSON.stringify({token:'fixture-new-login'}));
  fs.renameSync(nativeAuth + '.login', nativeAuth);
}
if (${JSON.stringify(operation)} === 'logout') fs.unlinkSync(nativeAuth);
if (${JSON.stringify(operation)} === 'failure') process.exit(1);
fs.writeFileSync(path.join(process.env.CODEX_HOME, 'models_cache.json'), JSON.stringify({fetched_at:new Date().toISOString()}));
process.stdout.write(JSON.stringify({models:[{slug:'fixture-model',tool_mode:'code_mode_only'}]}));`,
      );
      const discovery = exec(process.execPath, [helper, "--direct", shim], {
        env: { ...process.env, CODEX_HOME: codexHome },
      });
      if (operation === "refresh" || operation === "file") {
        await discovery;
      } else if (operation === "auto" || operation === "keyring") {
        await expect(discovery).rejects.toMatchObject({
          code: 1,
          stderr: expect.stringContaining("requires file-backed credentials"),
        });
      } else {
        await expect(discovery).rejects.toMatchObject({ code: 1 });
      }
      if (operation === "auto" || operation === "keyring") {
        await expect(readFile(probeFile)).rejects.toMatchObject({
          code: "ENOENT",
        });
        expect(JSON.parse(await readFile(authFile, "utf8"))).toEqual({
          token: "fixture-original",
        });
        expect(await readFile(configFile, "utf8")).toBe(config);
        return;
      }
      const probe = JSON.parse(await readFile(probeFile, "utf8"));
      expect(probe.shared).toBe(true);
      await expect(stat(probe.home)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(configFile, "utf8")).toBe(config);
      if (operation === "logout") {
        await expect(readFile(authFile)).rejects.toMatchObject({
          code: "ENOENT",
        });
      } else {
        expect(JSON.parse(await readFile(authFile, "utf8"))).toEqual({
          token:
            operation === "login" ? "fixture-new-login" : "fixture-rotated",
        });
        if (operation !== "login") {
          expect((await stat(authFile)).ino).toBe(originalAuth.ino);
        }
      }
      if (operation !== "refresh" && operation !== "file") {
        await expect(
          readFile(path.join(codexHome, "archestra-direct-model-catalog.json")),
        ).rejects.toMatchObject({ code: "ENOENT" });
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test("Codex setup keeps fetched-only models direct in bare probes and restores user config on disconnect", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "codex fetched "));
  const entry = path.join(home, "codex.cmd");
  const cli = path.join(home, "node_modules/@openai/codex/bin/codex.js");
  const helper = path.join(home, "handoff.cjs");
  const codexHome = path.join(home, "config with spaces");
  const configFile = path.join(codexHome, "config.toml");
  const original = `model = "gpt-6-luna"
model_provider = "user-provider"
web_search = "live"
model_catalog_json = "user-models.json"
approval_policy = "never"
approvals_reviewer = "auto_review"
sandbox_mode = "danger-full-access"
[features]
js_repl = false
code_mode_host = true
[tools]
apply_patch_tool_type = "freeform"
other_tool = "keep"
`;
  try {
    await mkdir(path.dirname(cli), { recursive: true });
    await mkdir(codexHome);
    await writeFile(entry, "npm shim placeholder");
    await writeFile(
      cli,
      `if (process.argv[2] !== 'debug') process.exit(1);
require('node:fs').writeFileSync(require('node:path').join(process.env.CODEX_HOME, 'models_cache.json'), JSON.stringify({fetched_at:new Date().toISOString()}));
process.stdout.write(JSON.stringify({models:process.argv.includes('--bundled') ? [{slug:'old',tool_mode:null}] : [{slug:'old',tool_mode:null},{slug:'gpt-6-luna',tool_mode:'code_mode_only',supports_search_tool:true}]}));`,
    );
    await writeFile(helper, CODEX_HANDOFF_HELPER);
    await writeFile(configFile, original);
    const env = { ...process.env, CODEX_HOME: codexHome };
    await exec(process.execPath, [helper, "--install-direct", entry], { env });
    const installed = await readFile(configFile, "utf8");
    const config = parseToml(installed);
    expect(config).toMatchObject({
      model: "gpt-6-luna",
      model_provider: "user-provider",
      web_search: "disabled",
      approval_policy: "never",
      approvals_reviewer: "auto_review",
      sandbox_mode: "danger-full-access",
      features: {
        js_repl: false,
        code_mode_host: false,
      },
      tools: { apply_patch_tool_type: "freeform", other_tool: "keep" },
    });
    expect(
      JSON.parse(
        await readFile(
          path.join(codexHome, config.model_catalog_json as string),
          "utf8",
        ),
      ).models,
    ).toEqual([
      { slug: "old", tool_mode: "direct", supports_search_tool: false },
      { slug: "gpt-6-luna", tool_mode: "direct", supports_search_tool: false },
    ]);
    await writeFile(
      cli,
      `console.log(JSON.stringify({models:[{slug:'gpt-6-luna',tool_mode:'code_mode_only'}]}));`,
    );
    // Codex can exit successfully with a bundled fallback; that is not a refresh.
    await expect(
      exec(process.execPath, [helper, "--direct", entry], { env }),
    ).rejects.toMatchObject({ code: 1 });
    await writeFile(
      cli,
      `require('node:fs').writeFileSync(require('node:path').join(process.env.CODEX_HOME,'models_cache.json'),JSON.stringify({fetched_at:new Date(Date.now()-60000).toISOString()}));console.log(JSON.stringify({models:[{slug:'gpt-6-luna',tool_mode:'code_mode_only'}]}));`,
    );
    await expect(
      exec(process.execPath, [helper, "--direct", entry], { env }),
    ).rejects.toMatchObject({ code: 1 });
    expect(
      JSON.parse(
        await readFile(
          path.join(codexHome, config.model_catalog_json as string),
          "utf8",
        ),
      ).models,
    ).toHaveLength(2);
    await writeFile(
      cli,
      `require('node:fs').writeFileSync(require('node:path').join(process.env.CODEX_HOME,'models_cache.json'),JSON.stringify({fetched_at:new Date(Date.now()-500).toISOString()}));console.log(JSON.stringify({models:[{slug:'gpt-6-luna',tool_mode:'code_mode_only'}]}));`,
    );
    await expect(
      exec(process.execPath, [helper, "--direct", entry], { env }),
    ).resolves.toBeDefined();
    await writeFile(cli, "process.exit(99);");
    await expect(
      exec(process.execPath, [helper, "--direct", entry], { env }),
    ).rejects.toMatchObject({ code: 1 });
    await writeFile(
      path.join(codexHome, "auth.json"),
      JSON.stringify({ tokens: { access_token: "fixture-original" } }),
    );
    await writeFile(
      cli,
      `const fs = require('node:fs');
const path = require('node:path');
if (process.argv[2] !== 'debug') process.exit(1);
const config = fs.readFileSync(path.join(process.env.CODEX_HOME, 'config.toml'), 'utf8');
if (config.includes('model_catalog_json') || fs.existsSync(path.join(process.env.CODEX_HOME, 'models_cache.json'))) process.exit(98);
fs.writeFileSync(${JSON.stringify(path.join(home, "refresh-home"))}, process.env.CODEX_HOME);
fs.writeFileSync(path.join(process.env.CODEX_HOME, 'models_cache.json'), JSON.stringify({fetched_at:new Date().toISOString()}));
fs.writeFileSync(path.join(process.env.CODEX_HOME, 'auth.json'), JSON.stringify({tokens:{access_token:'fixture-refreshed'}}));
process.stdout.write(JSON.stringify({models:[{slug:'gpt-6-luna',tool_mode:'code_mode_only'}, {slug:'newly-released',tool_mode:'code_mode_only',supports_search_tool:true}]}));`,
    );
    await exec(
      process.execPath,
      [helper, "--direct", entry, "-m", "newly-released"],
      { env },
    );
    expect(
      JSON.parse(
        await readFile(
          path.join(codexHome, config.model_catalog_json as string),
          "utf8",
        ),
      ).models,
    ).toContainEqual({
      slug: "newly-released",
      tool_mode: "direct",
      supports_search_tool: false,
    });
    const refreshHome = await readFile(path.join(home, "refresh-home"), "utf8");
    await expect(
      readFile(path.join(refreshHome, "config.toml")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(
      JSON.parse(await readFile(path.join(codexHome, "auth.json"), "utf8")),
    ).toEqual({ tokens: { access_token: "fixture-refreshed" } });
    await expect(
      exec(
        process.execPath,
        [helper, "--direct", entry, "--model=missing-model"],
        { env },
      ),
    ).rejects.toMatchObject({ code: 1 });
    await expect(
      exec(
        process.execPath,
        [helper, "--direct", entry, "-c", 'model="missing-model"'],
        { env },
      ),
    ).rejects.toMatchObject({ code: 1 });
    await writeFile(
      configFile,
      `${installed}\n[profiles.future]\nmodel = "missing-model"\n`,
    );
    await expect(
      exec(
        process.execPath,
        [helper, "--direct", entry, "--profile", "future"],
        { env },
      ),
    ).rejects.toMatchObject({ code: 1 });
    await writeFile(configFile, installed);
    await expect(
      exec(
        process.execPath,
        [helper, "--direct", entry, "-m", "openai-codex/newly-released-dated"],
        { env },
      ),
    ).resolves.toBeDefined();
    await exec(process.execPath, [helper, "--install-direct", entry], { env });
    expect(parseToml(await readFile(configFile, "utf8"))).toEqual(config);
    await exec(process.execPath, [helper, "--remove-direct"], { env });
    expect(parseToml(await readFile(configFile, "utf8"))).toEqual(
      parseToml(original),
    );
    await expect(
      readFile(path.join(codexHome, config.model_catalog_json as string)),
    ).rejects.toMatchObject({
      code: "ENOENT",
    });
    await writeFile(
      configFile,
      original.replace(
        'approval_policy = "never"',
        'approval_policy = "on-request"',
      ),
    );
    await exec(process.execPath, [helper, "--install-direct", entry], { env });
    const existingPrompts = parseToml(await readFile(configFile, "utf8"));
    expect(existingPrompts.approval_policy).toBe("on-request");
    expect(existingPrompts.approvals_reviewer).toBe("auto_review");

    const multiline = [
      'model = "gpt-6-luna"',
      'developer_instructions = """',
      "[features]",
      "code_mode_host = true",
      '"""',
      "features.js_repl = false",
      "features.code_mode_host = true",
      "",
    ].join("\r\n");
    await writeFile(configFile, multiline);
    await exec(process.execPath, [helper, "--install-direct", entry], { env });
    const installedMultiline = await readFile(configFile, "utf8");
    expect(parseToml(installedMultiline)).toMatchObject({
      developer_instructions: "[features]\r\ncode_mode_host = true\r\n",
      features: { js_repl: false, code_mode_host: false },
    });
    expect(installedMultiline.match(/\[features\]/g)).toHaveLength(1);
    expect(installedMultiline.replaceAll("\r\n", "")).not.toContain("\n");
    await exec(process.execPath, [helper, "--remove-direct"], { env });
    expect(parseToml(await readFile(configFile, "utf8"))).toEqual(
      parseToml(multiline),
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

for (const shell of ["bash", "zsh"]) {
  for (const client of [CODEX_GUARD_CLIENT, COPILOT_GUARD_CLIENT]) {
    test(`${shell} ${client.binary} adds handoff without replacing user instructions`, async () => {
      const home = await mkdtemp(path.join(tmpdir(), "handoff client "));
      const instructions = 'Offer remote work.\n"quoted" $HOME 雪';
      let liveInstructions: string | null = instructions;
      const server = createServer((_request, response) => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ instructions: liveInstructions }));
      });
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("No address");
      const ctx: StartupGuardContext = {
        appName: "Test Platform",
        healthUrl: null,
        proxy:
          client.clientId === "codex"
            ? {
                provider: "openai",
                providerLabel: "OpenAI",
                url: "https://example.com/v1/openai/profile",
                ref: "profile",
                proxyName: "llm_proxy",
              }
            : null,
        skills: null,
        mcp: {
          serverName: "gateway",
          url: "https://example.com/mcp",
          ref: "gateway",
        },
        runtimeHandoffInstructions: instructions,
        managedInstructionsSource: {
          url: `http://127.0.0.1:${address.port}/instructions`,
          token: "installation-credential",
        },
      };
      const env = {
        ...process.env,
        HOME: home,
        ZDOTDIR: home,
        SHELL: `/bin/${shell}`,
        PATH: `${home}:${process.env.PATH}`,
        CODEX_HOME: path.join(home, "custom codex"),
        COPILOT_CUSTOM_INSTRUCTIONS_DIRS: "/existing/rules,/another/rules",
        ARCHESTRA_CODEX_GUARD: "0",
        ARCHESTRA_COPILOT_GUARD: "0",
        ARCH_C_OK: "",
        ARCH_C_RESET: "",
      };
      const profile = shell === "zsh" ? ".zshrc" : ".bashrc";
      const install = async (context: StartupGuardContext) => {
        const script = path.join(home, "install.sh");
        await writeFile(
          script,
          `set -eu\nsay() { :; }; ok() { :; }\n${buildStartupGuardInstallSection(context, client)}`,
        );
        await exec("bash", [script], { env });
      };
      const launch = async (args: string[], mode = "success") => {
        await expect(
          exec(
            shell,
            [
              "-c",
              `source "$HOME/${profile}"; ${client.binary} "$@"`,
              "test",
              ...args,
            ],
            { cwd: home, env: { ...env, HANDOFF_MODE: mode } },
          ),
        ).rejects.toMatchObject({ code: 23 });
        const result = JSON.parse(
          await readFile(path.join(home, "result.json"), "utf8"),
        );
        if (
          client.clientId === "codex" &&
          result.args[1] === "features.code_mode_host=false"
        ) {
          result.directArgs = result.args.splice(0, 6);
        }
        return result;
      };
      try {
        await mkdir(env.CODEX_HOME);
        await writeFile(
          path.join(env.CODEX_HOME, "AGENTS.md"),
          "User guidance stays intact.",
        );
        await writeFile(
          path.join(home, client.binary),
          `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
if (process.argv[2] === 'app-server') {
  require('node:readline').createInterface({input:process.stdin}).on('line', line => {
    const request = JSON.parse(line);
    if (request.method === 'initialize') console.log(JSON.stringify({id:request.id,result:{}}));
    if (request.method === 'config/read') {
      fs.writeFileSync(path.join(process.env.HOME, 'read.json'), JSON.stringify({cwd:request.params.cwd,home:process.env.CODEX_HOME}));
      if (process.env.HANDOFF_MODE === 'timeout') return;
      console.log(JSON.stringify(process.env.HANDOFF_MODE === 'error' ? {id:request.id,error:{code:-1}} : {id:request.id,result:{config:{developer_instructions:'Keep existing rules.\\nUse tests.'}}}));
    }
  });
} else {
  if (process.argv.includes('debug')) {
    if (process.env.HANDOFF_MODE === 'bad-catalog') {
      process.stdout.write('{}');
      process.exit(0);
    }
    fs.writeFileSync(path.join(process.env.CODEX_HOME, 'models_cache.json'), JSON.stringify({fetched_at:new Date().toISOString()}));
    process.stdout.write(JSON.stringify({models:[{slug:'selected',tool_mode:'code_mode_only',supports_search_tool:true},{slug:'other',tool_mode:null}]}));
    process.exit(0);
  }
  fs.writeFileSync(path.join(process.env.HOME, 'result.json'), JSON.stringify({args:process.argv.slice(2),dirs:process.env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS}));
  process.exit(23);
}
`,
        );
        await chmod(path.join(home, client.binary), 0o755);
        await install(ctx);
        await install(ctx);
        const args = [
          client.clientId === "codex" ? "exec" : "-p",
          "two words",
          "$literal",
        ];
        const result = await launch(args);
        if (client.clientId === "codex") {
          const config = result.directArgs;
          expect(config.slice(0, 4)).toEqual([
            "-c",
            "features.code_mode_host=false",
            "-c",
            'web_search="disabled"',
          ]);
          expect(config[4]).toBe("-c");
          expect(config[5]).toMatch(/^model_catalog_json=/);
          expect(
            JSON.parse(
              await readFile(JSON.parse(config[5].split("=")[1]), "utf8"),
            ).models,
          ).toEqual([
            {
              slug: "selected",
              tool_mode: "direct",
              supports_search_tool: false,
            },
            { slug: "other", tool_mode: "direct", supports_search_tool: false },
          ]);
          expect(result.args).toEqual([
            "-c",
            `developer_instructions=${JSON.stringify(`Keep existing rules.\nUse tests.\n\n${instructions}`)}`,
            ...args,
          ]);
          expect(
            JSON.parse(await readFile(path.join(home, "read.json"), "utf8")),
          ).toEqual({ cwd: await realpath(home), home: env.CODEX_HOME });
          const encoded = await exec(
            process.execPath,
            [
              path.join(home, `${client.scriptRelpath}.handoff.cjs`),
              path.join(home, `${client.scriptRelpath}.prompt.md`),
              "--output-base64",
            ],
            { cwd: home, env },
          );
          expect(Buffer.from(encoded.stdout, "base64").toString("utf8")).toBe(
            `developer_instructions=${JSON.stringify(`Keep existing rules.\nUse tests.\n\n${instructions}`)}`,
          );
          expect((await launch(args, "error")).args).toEqual(args);
          const providerArgs = ["-c", 'model_provider="gateway"', ...args];
          expect((await launch(providerArgs)).args).toEqual([
            ...result.args.slice(0, 2),
            ...providerArgs,
          ]);
          if (shell === "bash") {
            expect((await launch(args, "timeout")).args).toEqual(args);
          }
          for (const flags of [
            ["-c", 'developer_instructions="mine"'],
            ["--config=developer_instructions=mine"],
            ["--profile", "custom"],
            ["-C", "/elsewhere"],
          ]) {
            expect((await launch(flags)).args).toEqual(flags);
          }
          expect((await launch(["-m", "other", ...args])).args).toEqual([
            ...result.args.slice(0, 2),
            "-m",
            "other",
            ...args,
          ]);
          await expect(
            exec(
              shell,
              ["-c", `source "$HOME/${profile}"; codex "$@"`, "test", ...args],
              { cwd: home, env: { ...env, HANDOFF_MODE: "bad-catalog" } },
            ),
          ).rejects.toMatchObject({ code: 1 });
          await writeFile(path.join(home, client.skipRelpath), "proxy\n");
          const withoutProxy = await launch(args);
          expect(withoutProxy.args).toEqual(result.args);
          expect(withoutProxy.directArgs).toBeUndefined();
        } else {
          expect(result.args).toEqual(args);
          const directory = path.join(
            home,
            `${client.scriptRelpath}.instructions`,
          );
          expect(result.dirs).toBe(
            `${env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS},${directory}`,
          );
          expect(
            await readFile(path.join(directory, "AGENTS.md"), "utf8"),
          ).toBe(instructions);
        }

        for (const next of [
          "Updated managed guidance",
          null,
          "Re-enabled managed guidance",
        ]) {
          liveInstructions = next;
          const refreshed = await launch(args);
          if (client.clientId === "codex") {
            expect(refreshed.args).toEqual(
              next
                ? [
                    "-c",
                    `developer_instructions=${JSON.stringify(`Keep existing rules.\nUse tests.\n\n${next}`)}`,
                    ...args,
                  ]
                : args,
            );
          } else if (next) {
            expect(
              await readFile(
                path.join(
                  home,
                  `${client.scriptRelpath}.instructions/AGENTS.md`,
                ),
                "utf8",
              ),
            ).toBe(next);
          } else {
            expect(refreshed.dirs).toBe(env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS);
            await expect(
              readFile(
                path.join(
                  home,
                  `${client.scriptRelpath}.instructions/AGENTS.md`,
                ),
              ),
            ).rejects.toMatchObject({ code: "ENOENT" });
          }
          expect(
            await readFile(path.join(env.CODEX_HOME, "AGENTS.md"), "utf8"),
          ).toBe("User guidance stays intact.");
        }
        liveInstructions = instructions;
        const management = await launch(["mcp", "list"]);
        expect(management.args).toEqual(["mcp", "list"]);
        expect(management.dirs).toBe(env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS);
        if (client.clientId === "codex") {
          const debug = await exec(
            shell,
            ["-c", `source "$HOME/${profile}"; codex debug models --bundled`],
            { cwd: home, env },
          );
          expect(JSON.parse(debug.stdout).models[0].tool_mode).toBe(
            "code_mode_only",
          );
        }
        await writeFile(path.join(home, client.skipRelpath), "mcp\n");
        const disconnected = await launch(args);
        expect(disconnected.args).toEqual(args);
        if (client.clientId === "codex")
          expect(disconnected.directArgs).toEqual(result.directArgs);
        expect(disconnected.dirs).toBe(env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS);
        liveInstructions = null;
        await install({ ...ctx, runtimeHandoffInstructions: null });
        const disabled = await launch(args);
        expect(disabled.args).toEqual(args);
        if (client.clientId === "codex")
          expect(disabled.directArgs).toEqual(result.directArgs);
        expect(disabled.dirs).toBe(env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS);
        expect(
          await readFile(path.join(env.CODEX_HOME, "AGENTS.md"), "utf8"),
        ).toBe("User guidance stays intact.");
        if (client.clientId === "codex") {
          await rm(path.join(home, "result.json"));
          await rm(path.join(home, `${client.scriptRelpath}.handoff.cjs`));
          await expect(
            exec(shell, ["-c", `source "$HOME/${profile}"; codex exec check`], {
              cwd: home,
              env,
            }),
          ).rejects.toMatchObject({ code: 1 });
          await expect(
            readFile(path.join(home, "result.json")),
          ).rejects.toMatchObject({ code: "ENOENT" });
        }
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(home, { recursive: true, force: true });
      }
    });
  }
}

test("Cursor prints literal instructions for manual User Rules without editing project rules", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "cursor-handoff-"));
  try {
    const instructions =
      'Offer handoff.\n\'\n$(touch "$HOME/injected")\nARCHESTRA_CURSOR';
    const script = path.join(home, "setup.sh");
    await writeFile(
      script,
      renderSetupScript({
        clientId: "cursor",
        platform: "linux",
        appName: "Test Platform",
        mcp: {
          serverName: "gateway",
          toolPrefix: "archestra__",
          url: "https://example.com/mcp",
        },
        proxy: null,
        skills: null,
        runtimeHandoffInstructions: instructions,
      }),
    );
    const { stdout } = await exec("bash", [script], {
      cwd: home,
      env: { ...process.env, HOME: home },
    });
    expect(stdout).toContain(instructions);
    expect(stdout).toContain("Customize > Rules > User Rules");
    await expect(readFile(path.join(home, "injected"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(
      readFile(path.join(home, ".cursor/rules")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Codex direct mode removal keeps a gateway Codex added inside its block", async () => {
  const home = await mkdtemp(
    path.join(tmpdir(), "codex direct foreign table "),
  );
  const helper = path.join(home, "handoff.cjs");
  const configFile = path.join(home, "config.toml");
  const env = { ...process.env, CODEX_HOME: home };
  // Codex 0.162 writes a new table before the comments at the end of the
  // file: here, inside the features block. The approval tables come after.
  const config = `model = "fixture-model"
# >>> archestra:codex-direct:root >>>
# original: web_search = "live"
web_search = "disabled"
# <<< archestra:codex-direct:root <<<

# >>> archestra:codex-direct:features >>>
[features]
code_mode_host = false

[mcp_servers.gateway]
url = "https://example.com/v1/mcp/gateway"
# <<< archestra:codex-direct:features <<<

[mcp_servers."gateway".tools."gateway__ask_user"]
approval_mode = "approve"

# >>> archestra:codex-direct:tools >>>
[tools]
web_search = false
# <<< archestra:codex-direct:tools <<<
`;
  try {
    await writeFile(helper, CODEX_HANDOFF_HELPER);
    await writeFile(configFile, config);
    await exec(process.execPath, [helper, "--remove-direct"], { env });
    const restored = await readFile(configFile, "utf8");
    expect(parseToml(restored)).toEqual({
      model: "fixture-model",
      web_search: "live",
      mcp_servers: {
        gateway: {
          url: "https://example.com/v1/mcp/gateway",
          tools: { gateway__ask_user: { approval_mode: "approve" } },
        },
      },
    });
    expect(restored).not.toContain("archestra:codex-direct");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
