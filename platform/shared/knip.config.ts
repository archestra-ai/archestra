import type { KnipConfig } from "knip";

const config: KnipConfig = {
  entry: ["hey-api/**/*.ts", "themes/**/*.ts"],
  project: ["**/*.ts"],
  ignore: [],
  ignoreDependencies: [
    // Provides tsrs, which scripts/type-check.ts runs for `pnpm type-check`.
    "tsrs",
  ],
  ignoreBinaries: [
    // biome and tsx are in the workspace root package.json
    "biome",
    "tsx",
  ],
  rules: {
    // knip runs per workspace, outside the root that holds pnpm's catalog,
    // so it cannot resolve `catalog:`; pnpm install already fails on a bad one.
    catalogReferences: "off",
  },
};

export default config;
