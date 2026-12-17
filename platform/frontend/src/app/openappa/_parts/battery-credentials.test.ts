// @vitest-environment node
import { expect, test } from "vitest";
import type { PolicyBattery } from "@/lib/openappa-batteries.query";
import {
  batteryCredentials,
  environmentBatteryCredentials,
} from "./battery-credentials";

const GITHUB_TOKEN = "APPA_PROVIDER_GITHUB_TOKEN";
const JEV_KEY = "APPA_PROVIDER_JEV_API_KEY";

const included = (
  name: string,
  credentials: PolicyBattery["credentials"],
): PolicyBattery => ({
  entry: `batteries/${name}/appa.toml`,
  name,
  source: "bundled",
  packageHash: null,
  status: "active",
  scope: "catalogs",
  composed: true,
  line: 1,
  servers: [],
  credentials,
  helpers: [],
  organization: true,
  connections: [],
  served: { status: "active", composed: true },
});

test("an included battery shows what its composition binds, not the stored row", () => {
  const composed = {
    variable: GITHUB_TOKEN,
    key: "repo-token",
    source: "policy" as const,
    readers: ["github"],
  };
  expect(
    batteryCredentials({
      declarations: {
        batteries: [included("github", [composed])],
        credentialBindings: [{ variable: GITHUB_TOKEN, key: "stored-token" }],
      },
      name: "github",
      variables: [GITHUB_TOKEN],
    }),
  ).toEqual([composed]);
});

test("a battery not included yet takes another reader's key, then a stored binding, then none", () => {
  const composed = {
    variable: GITHUB_TOKEN,
    key: "repo-token",
    source: "policy" as const,
    readers: ["github"],
  };
  expect(
    batteryCredentials({
      declarations: {
        batteries: [included("github", [composed])],
        credentialBindings: [
          { variable: GITHUB_TOKEN, key: "stored-token" },
          { variable: JEV_KEY, key: "jev-key" },
        ],
      },
      name: "scanner",
      variables: [GITHUB_TOKEN, JEV_KEY, "APPA_PROVIDER_LINEAR_TOKEN"],
    }),
  ).toEqual([
    composed,
    { variable: JEV_KEY, key: "jev-key", source: "binding", readers: [] },
    {
      variable: "APPA_PROVIDER_LINEAR_TOKEN",
      key: null,
      source: null,
      readers: [],
    },
  ]);
});

const PRODUCTION = "env-production";

test("an environment's own connection shows the keys bound for that environment, not the organization's", () => {
  const github = {
    ...included("github", [
      {
        variable: GITHUB_TOKEN,
        key: "organization-token",
        source: "binding",
        readers: ["github"],
      },
    ]),
    connections: [
      {
        environment: PRODUCTION,
        status: "active" as const,
        ready: true,
        credentials: [{ variable: GITHUB_TOKEN, key: "production-token" }],
        servers: [],
      },
    ],
  };
  expect(
    environmentBatteryCredentials({
      declarations: { batteries: [github], environmentCredentialBindings: [] },
      name: "github",
      environment: PRODUCTION,
      variables: [GITHUB_TOKEN],
    }),
  ).toEqual([
    {
      variable: GITHUB_TOKEN,
      key: "production-token",
      source: "binding",
      readers: ["github"],
    },
  ]);
});

test("an environment that does not connect the battery yet shows what is saved for it, and nothing of another environment's", () => {
  const rows = environmentBatteryCredentials({
    declarations: {
      batteries: [],
      environmentCredentialBindings: [
        { environment: PRODUCTION, variable: GITHUB_TOKEN, key: "saved-token" },
        { environment: "env-staging", variable: JEV_KEY, key: "staging-key" },
      ],
    },
    name: "github",
    environment: PRODUCTION,
    variables: [GITHUB_TOKEN, JEV_KEY],
  });
  expect(rows).toEqual([
    {
      variable: GITHUB_TOKEN,
      key: "saved-token",
      source: "binding",
      readers: [],
    },
    { variable: JEV_KEY, key: null, source: null, readers: [] },
  ]);
});
