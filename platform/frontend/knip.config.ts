import type { KnipConfig } from "knip";

const config: KnipConfig = {
  entry: [
    "src/main.tsx",
    "src/app/**/{page,layout}.tsx",
    "src/mocks/**/*.ts",
    // Bundled by the local build (`vite.local.config.ts`) only, as an alias.
    "src/local/no-error-reporting.ts",
    // The JSX runtime `not-kit-plugin.ts` gives `/next` pages.
    "src/app/_parts/not-kit-jsx.ts",
  ],
  project: ["src/**/*.{ts,tsx}", "tests-integration/**/*.{ts,tsx}"],
  ignore: [],
  ignoreDependencies: [
    // Used in globals.css via @import
    "tw-animate-css",
    // Provides tsrs, which scripts/type-check.ts runs for `pnpm type-check`.
    "tsrs",
  ],
  ignoreBinaries: [
    // oxlint, oxfmt and tsx are in the workspace root package.json
    "oxlint",
    "oxfmt",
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
