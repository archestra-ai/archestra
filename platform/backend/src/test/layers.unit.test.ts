import { globSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
// A namespace import keeps the module specifier on the directive's line.
// @ts-expect-error — plain ESM module that dependency-cruiser loads
import * as layersModule from "../../layers.mjs";

// The layer rules name a layer's files in a different form than `layerOf`
// does, to keep the patterns dependency-cruiser parses short. Both have to
// put every file in the same layer.
const BACKEND_DIR = path.resolve(__dirname, "../..");
const SUFFIX = "-imports-no-higher-layer";

interface Condition {
  path?: string | string[];
  pathNot?: string | string[];
}

interface LayerRule {
  name: string;
  from: Condition;
  to: Condition;
}

const { default: layerRules, layerOf } = layersModule as {
  default: { forbidden: LayerRule[] };
  layerOf: (file: string) => { name: string } | undefined;
};

/** Whether a file meets a rule condition, as dependency-cruiser decides it. */
function matcher(condition: Condition): (file: string) => boolean {
  const compile = (patterns: string | string[] | undefined) =>
    patterns === undefined
      ? undefined
      : new RegExp([patterns].flat().join("|"));
  const include = compile(condition.path);
  const exclude = compile(condition.pathNot);
  return (file) =>
    (include?.test(file) ?? true) && !(exclude?.test(file) ?? false);
}

describe("layer rules", () => {
  const rules = layerRules.forbidden
    .filter((rule) => rule.name.endsWith(SUFFIX))
    .map((rule) => ({
      layer: rule.name.slice(0, -SUFFIX.length),
      from: matcher(rule.from),
      to: matcher(rule.to),
    }));
  const files = globSync("src/**/*.ts", { cwd: BACKEND_DIR }).map((file) =>
    file.split(path.sep).join("/"),
  );

  /** A layer's position in the order; the last layer has no rule of its own. */
  function position(file: string): number | undefined {
    const layer = layerOf(file);
    if (!layer) return undefined;
    const index = rules.findIndex((rule) => rule.layer === layer.name);
    return index === -1 ? rules.length : index;
  }

  test("there are source files and a rule for every layer but the last", () => {
    expect(files.length).toBeGreaterThan(1000);
    expect(rules.length).toBeGreaterThan(5);
  });

  test("a rule's importers are exactly the files of its layer", () => {
    const wrong = files.flatMap((file) => {
      const own = position(file);
      return rules
        .filter((rule, index) => rule.from(file) !== (own === index))
        .map((rule) => `${file} as an importer in ${rule.layer}`);
    });

    expect(wrong).toEqual([]);
  });

  test("a rule's forbidden imports are exactly the files of the layers above", () => {
    const wrong = files.flatMap((file) => {
      const own = position(file);
      return rules
        .filter(
          (rule, index) => rule.to(file) !== (own !== undefined && own > index),
        )
        .map((rule) => `${file} as an import above ${rule.layer}`);
    });

    expect(wrong).toEqual([]);
  });
});
