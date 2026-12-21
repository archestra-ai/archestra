import { describe, expect, test } from "vitest";
import {
  bindingsToFollow,
  buildCoverageMap,
  type ChangedCode,
  changedCode,
  selectTests,
} from "./coverage-map";

const SOURCE = `import { thing } from "./thing";
import type { Shape } from "./shape";

// A comment about limits.
/** Limits, documented. */
export const LIMITS = { max: 10 };

type Local = { a: number };

export function create(input: Shape) {
  return [1, 2].map((n) => n * LIMITS.max + input.size);
}

export const update = async (id: string) => {
  return thing(id);
};

export class Store {
  size = 3;

  get count() {
    return this.size;
  }

  remove(id: string) {
    return id;
  }
}

register(() => {
  return 1;
});
`;

/** The 1-based line numbers of the source lines containing `text`. */
function linesOf(...texts: string[]): number[] {
  const lines = SOURCE.split("\n");
  return texts.map((text) => {
    const index = lines.findIndex((line) => line.includes(text));
    if (index < 0) throw new Error(`no line contains ${text}`);
    return index + 1;
  });
}

function changed(...texts: string[]) {
  const code = changedCode("backend/src/store.ts", SOURCE, linesOf(...texts));
  return { ...code, functions: [...code.functions].sort() };
}

describe("changedCode", () => {
  test("names the function a changed line belongs to, as V8 names it", () => {
    expect(changed("return thing(id)").functions).toEqual(["update"]);
    expect(changed("export const update = async").functions).toEqual([
      "update",
    ]);
    expect(changed("return this.size").functions).toEqual(["get count"]);
    expect(changed("remove(id: string)").functions).toEqual(["remove"]);
    expect(changed("export function create").functions).toEqual(["create"]);
  });

  test("a line in an anonymous callback is anonymous, not its parent", () => {
    expect(changed("(n) => n * LIMITS.max")).toMatchObject({
      anonymous: true,
      topLevel: false,
    });
  });

  test("comments, blank lines, imports and types change nothing", () => {
    expect(
      changed(
        "A comment about limits",
        "Limits, documented",
        "import type { Shape }",
        "import { thing }",
        "type Local",
      ),
    ).toEqual({
      functions: [],
      anonymous: false,
      owners: new Map(),
      bindings: new Map(),
      topLevel: false,
    });
  });

  test("top-level code is followed by binding and property", () => {
    const limits = changed("export const LIMITS");
    expect(limits.topLevel).toBe(false);
    expect(limits.bindings.get("LIMITS")).toEqual([[], ["max"]]);
    expect(changed("size = 3").bindings.get("Store")).toEqual([[]]);
  });

  test("a top-level statement that binds nothing cannot be followed", () => {
    expect(changed("register(() => {").topLevel).toBe(true);
  });
});

describe("selectTests", () => {
  const map = buildCoverageMap([
    {
      test: "src/a.test.ts",
      ran: ["backend/src/store.ts#update", "backend/src/store.ts#"],
      loaded: ["backend/src/boot.ts#start"],
    },
    {
      test: "src/b.test.ts",
      ran: ["backend/src/store.ts#remove"],
      loaded: [],
    },
    { test: "src/c.test.ts", ran: ["backend/src/other.ts#x"], loaded: [] },
  ]);
  const code = (overrides: Partial<ChangedCode>): ChangedCode => ({
    functions: new Set(),
    anonymous: false,
    owners: new Map(),
    bindings: new Map(),
    topLevel: false,
    ...overrides,
  });
  const select = (path: string, after: ChangedCode) => {
    const { tests, byImports } = selectTests(map, [{ path, after }]);
    return { tests: [...tests].sort(), byImports: [...byImports] };
  };

  test("a changed function selects only the tests that ran it", () => {
    expect(
      select("backend/src/store.ts", code({ functions: new Set(["remove"]) })),
    ).toEqual({ tests: ["src/b.test.ts"], byImports: [] });
  });

  test("a function no test ran, or an anonymous one, selects the whole file", () => {
    for (const after of [
      code({ functions: new Set(["brandNew"]) }),
      code({ anonymous: true }),
    ]) {
      expect(select("backend/src/store.ts", after)).toEqual({
        tests: ["src/a.test.ts", "src/b.test.ts"],
        byImports: [],
      });
    }
  });

  test("a top-level statement that binds nothing selects by imports", () => {
    expect(
      select("backend/src/store.ts", code({ topLevel: true })).byImports,
    ).toEqual(["backend/src/store.ts"]);
  });

  test("a function that ran at load counts for the test that loaded it, and its binding is followed", () => {
    const start = code({
      functions: new Set(["start"]),
      owners: new Map([["start", [{ name: "start", path: [] }]]]),
    });
    expect(select("backend/src/boot.ts", start)).toEqual({
      tests: ["src/a.test.ts"],
      byImports: [],
    });
    expect(
      bindingsToFollow(map, [{ path: "backend/src/boot.ts", after: start }]),
    ).toEqual(new Map([["backend/src/boot.ts", new Map([["start", [[]]]])]]));
    // A function that ran only inside tests is not followed.
    const remove = code({
      functions: new Set(["remove"]),
      owners: new Map([["remove", [{ name: "Store", path: [] }]]]),
    });
    expect(
      bindingsToFollow(map, [{ path: "backend/src/store.ts", after: remove }]),
    ).toEqual(new Map());
  });

  test("a file no test ran a function of selects nothing", () => {
    expect(
      select("backend/src/unused.ts", code({ functions: new Set(["f"]) })),
    ).toEqual({ tests: [], byImports: [] });
  });

  test("both sides of a change count", () => {
    const { tests } = selectTests(map, [
      {
        path: "backend/src/store.ts",
        before: code({ functions: new Set(["update"]) }),
        after: code({ functions: new Set(["remove"]) }),
      },
    ]);
    expect([...tests].sort()).toEqual(["src/a.test.ts", "src/b.test.ts"]);
  });
});
