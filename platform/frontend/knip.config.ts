import type { KnipConfig } from "knip";

const config: KnipConfig = {
  entry: ["src/mocks/**/*.ts", "sentry.*.config.ts"],
  project: ["src/**/*.{ts,tsx}", "tests-integration/**/*.{ts,tsx}"],
  ignore: [],
  ignoreDependencies: [
    // Used by Sentry for instrumentation
    "import-in-the-middle",
    "require-in-the-middle",
    // Used in globals.css via @import
    "tw-animate-css",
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
    // shadcn/ui components export all variants for completeness - intentional pattern
    exports: "off",
    types: "off",
  },
};

export default config;
