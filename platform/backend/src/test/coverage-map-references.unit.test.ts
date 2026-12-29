import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { functionAt } from "./coverage-map";
import { ReferenceIndex } from "./coverage-map-references";

const FILES: Record<string, string> = {
  "shared/package.json": JSON.stringify({
    exports: { ".": "./index.ts", "./routes": "./routes.ts" },
  }),
  "shared/index.ts": `export * from "./routes";\n`,
  "shared/routes.ts": `export const RouteId = {
  GetAgents: "getAgents",
  GetTools: "getTools",
} as const;
`,
  "backend/src/agents.ts": `import { RouteId } from "@archestra/shared";
export function agentsRoute() {
  return RouteId.GetAgents;
}
`,
  "backend/src/tools.ts": `import { RouteId } from "@archestra/shared/routes";
export const toolsRoute = () => RouteId.GetTools;
`,
  "backend/src/all-routes.ts": `import * as routes from "@archestra/shared";
const ALL = Object.values(routes.RouteId);
export function listRoutes() {
  return ALL;
}
`,
  "backend/src/config.ts": `const config = {
  mcp: { oauth: { allowPrivate: false }, timeout: 5 },
  chat: { model: "x" },
};
export default config;
`,
  "backend/src/oauth.ts": `import config from "@/config";
export function oauthAllowed() {
  return config.mcp.oauth.allowPrivate;
}
export function chatModel() {
  const { chat } = config;
  return chat.model;
}
export function everything() {
  return JSON.stringify(config);
}
`,
  "backend/src/startup.ts": `import config from "@/config";
const { mcp: { timeout: limit }, chat } = config;
export function timeout() {
  return limit;
}
export function model() {
  return chat.model;
}
`,
  "backend/src/register.ts": `import config from "@/config";
registerHook(config.mcp.timeout);
`,
  "backend/src/limits.ts": `export function base() {
  return 1;
}
export function makeLimits() {
  return base() + 1;
}
`,
  "backend/src/boot.ts": `import { makeLimits } from "./limits";
export const LIMITS = makeLimits();
export function check() {
  return LIMITS;
}
`,
  "backend/src/agents.test.ts": `import { RouteId } from "@archestra/shared";
test("ids", () => expect(RouteId.GetAgents).toBe("getAgents"));
`,
};

let platform: string;
beforeAll(() => {
  platform = mkdtempSync(join(tmpdir(), "coverage-map-refs-"));
  for (const [path, source] of Object.entries(FILES)) {
    mkdirSync(dirname(join(platform, path)), { recursive: true });
    writeFileSync(join(platform, path), source);
  }
});
afterAll(() => rmSync(platform, { recursive: true, force: true }));

function uses(file: string, name: string, ...paths: string[][]) {
  const result = new ReferenceIndex(platform, functionAt).uses(
    new Map([[file, new Map([[name, paths]])]]),
  );
  return {
    functions: Object.fromEntries(
      [...result.functions].map(([f, names]) => [f, [...names].sort()]),
    ),
    tests: [...result.tests],
    unbound: [...result.unbound],
  };
}

describe("ReferenceIndex", () => {
  test("a changed property reaches its readers through re-exports and namespaces, not its siblings' readers", () => {
    expect(uses("shared/routes.ts", "RouteId", ["GetAgents"])).toEqual({
      functions: {
        "backend/src/agents.ts": ["agentsRoute"],
        // Reads every property through ALL, computed at load.
        "backend/src/all-routes.ts": ["listRoutes"],
      },
      tests: ["src/agents.test.ts"],
      unbound: [],
    });
  });

  test("a default-exported object narrows by property, destructuring included", () => {
    expect(
      uses("backend/src/config.ts", "config", ["mcp", "oauth", "allowPrivate"]),
    ).toEqual({
      functions: { "backend/src/oauth.ts": ["everything", "oauthAllowed"] },
      tests: [],
      unbound: [],
    });
    expect(uses("backend/src/config.ts", "config", ["chat", "model"])).toEqual({
      functions: {
        "backend/src/oauth.ts": ["chatModel", "everything"],
        "backend/src/startup.ts": ["model"],
      },
      tests: [],
      unbound: [],
    });
  });

  test("a top-level statement that binds nothing is reported, not followed", () => {
    const timeout = uses("backend/src/config.ts", "config", ["mcp", "timeout"]);
    expect(timeout.unbound).toEqual(["backend/src/register.ts"]);
    // Nested destructuring at the top level narrows too.
    expect(timeout.functions["backend/src/startup.ts"]).toEqual(["timeout"]);
  });

  test("a function that ran at load continues to the top-level code around it", () => {
    const changed = new Map([
      ["backend/src/limits.ts", new Map([["base", [[]]]])],
    ]);
    const functions = (ranAtLoad: (file: string, name: string) => boolean) =>
      Object.fromEntries(
        [
          ...new ReferenceIndex(platform, functionAt, ranAtLoad).uses(changed)
            .functions,
        ].map(([f, names]) => [f, [...names]]),
      );
    // makeLimits calls base; it ran at load for LIMITS, which check() reads.
    expect(
      functions(
        (file, name) =>
          file === "backend/src/limits.ts" && name === "makeLimits",
      ),
    ).toEqual({
      "backend/src/limits.ts": ["makeLimits"],
      "backend/src/boot.ts": ["check"],
    });
    // Had makeLimits run only inside tests, coverage covers its callers.
    expect(functions(() => false)).toEqual({
      "backend/src/limits.ts": ["makeLimits"],
    });
  });
});
