import { expect, test } from "vitest";
import type { PolicyBattery } from "@/lib/openappa-batteries.query";
import {
  batteryEnvironmentStatus,
  batteryEnvironmentStatusHint,
  batteryEnvironmentStatusLabel,
  batteryServersIn,
  batteryStatusHint,
  batteryTableStatus,
} from "./battery-table-status";

const battery = (fields: Partial<PolicyBattery> = {}): PolicyBattery => ({
  entry: "grain",
  name: "grain",
  source: "bundled",
  packageHash: null,
  status: "active",
  scope: "catalogs",
  composed: true,
  line: 1,
  servers: [{ target: "grain", environment: null, catalogId: "catalog-grain" }],
  credentials: [],
  helpers: [],
  organization: true,
  connections: [],
  served: null,
  ...fields,
});
const credential = (key: string | null) => ({
  variable: "GRAIN_API_KEY",
  key,
  source: key === null ? null : ("binding" as const),
  readers: ["grain"],
});
const hint = (fields: Partial<PolicyBattery>) =>
  batteryStatusHint({
    battery: battery(fields),
    catalogName: (catalogId) => `name of ${catalogId}`,
  });

test("each backend status maps to one table status", () => {
  expect(batteryTableStatus(null)).toBe("not_configured");
  expect(batteryTableStatus(battery({ status: "active" }))).toBe("configured");
  expect(batteryTableStatus(battery({ status: "unrouted" }))).toBe(
    "configured",
  );
  expect(batteryTableStatus(battery({ status: "refused" }))).toBe("configured");
  expect(batteryTableStatus(battery({ status: "missing_credentials" }))).toBe(
    "credential",
  );
  expect(batteryTableStatus(battery({ status: "server_missing" }))).toBe(
    "server",
  );
  expect(batteryTableStatus(battery({ status: "naming_conflict" }))).toBe(
    "conflict",
  );
  expect(batteryTableStatus(battery({ status: "unavailable" }))).toBe(
    "not_configured",
  );
});

test("a configured or absent battery has no hint", () => {
  expect(hint({ status: "active" })).toBeNull();
  expect(
    batteryStatusHint({ battery: null, catalogName: () => "" }),
  ).toBeNull();
});

test("a missing credential says whether to choose one or to add its value", () => {
  expect(
    hint({ status: "missing_credentials", credentials: [credential(null)] }),
  ).toBe(
    "Choose a credential for this battery. Open the battery and select one under Credentials.",
  );
  expect(
    hint({
      status: "missing_credentials",
      credentials: [credential("grain-key")],
    }),
  ).toBe(
    "The credential grain-key has no value for the organization. Add the value in Settings › Credentials.",
  );
});

test("a missing server says whether none is attached or it was uninstalled", () => {
  expect(hint({ status: "server_missing", servers: [] })).toMatch(
    /^This battery is not attached to an MCP server\./,
  );
  expect(
    hint({
      status: "server_missing",
      servers: [{ target: "grain", environment: null, catalogId: null }],
    }),
  ).toMatch(/^The MCP server attached to this battery was uninstalled\./);
});

test("a server conflict names the shared prefix or the server with a bad prefix", () => {
  expect(
    hint({
      status: "naming_conflict",
      servers: [{ target: "jira", environment: null, catalogId: null }],
    }),
  ).toBe(
    "More than one MCP server has the tool prefix jira. The battery cannot tell which server to check.",
  );
  expect(hint({ status: "naming_conflict" })).toBe(
    'The tools of name of catalog-grain have "__" in their prefix. Batteries cannot check these tools.',
  );
});

const PRODUCTION = "env-production";
const STAGING = "env-staging";
/** Where each catalog entry is, for a server that names no environment. */
const environmentOf = (catalogId: string) =>
  catalogId === "catalog-production" ? PRODUCTION : null;
const connection = (
  fields: Partial<PolicyBattery["connections"][number]> = {},
): PolicyBattery["connections"][number] => ({
  environment: PRODUCTION,
  status: "active",
  ready: true,
  credentials: [{ variable: "GRAIN_API_KEY", key: "grain-production" }],
  servers: [],
  ...fields,
});
const statusIn = (environment: string, fields: Partial<PolicyBattery>) =>
  batteryEnvironmentStatus({
    battery: battery(fields),
    environment,
    environmentOf,
  });

test("an environment whose own connection has every credential reads as its own connection", () => {
  expect(statusIn(PRODUCTION, { connections: [connection()] })).toBe("own");
});

test("an own connection still missing a credential needs one, whatever the organization has", () => {
  const waiting = connection({
    ready: false,
    status: "missing_credentials",
    credentials: [{ variable: "GRAIN_API_KEY", key: null }],
  });
  expect(statusIn(PRODUCTION, { connections: [waiting] })).toBe("credential");
  expect(
    statusIn(PRODUCTION, { organization: false, connections: [waiting] }),
  ).toBe("credential");
});

test("an environment without its own connection follows the organization's where that one rules a server of it", () => {
  // The server names its environment where servers are told apart.
  expect(
    statusIn(PRODUCTION, {
      servers: [{ target: "grain", environment: PRODUCTION, catalogId: null }],
    }),
  ).toBe("follows");
  // One that names none is placed by its catalog entry.
  expect(
    statusIn(PRODUCTION, {
      servers: [
        { target: "grain", environment: null, catalogId: "catalog-production" },
      ],
    }),
  ).toBe("follows");
  // A built-in server serves every environment.
  expect(
    statusIn(PRODUCTION, {
      servers: [
        {
          target: "archestra",
          environment: null,
          catalogId: "00000000-0000-4000-8000-000000000001",
        },
      ],
    }),
  ).toBe("follows");
  // Another environment's own connection is not this one's.
  expect(
    statusIn(STAGING, {
      connections: [connection()],
      servers: [{ target: "grain", environment: PRODUCTION, catalogId: null }],
    }),
  ).toBe("not_connected");
});

test("an environment the battery rules no server of is not connected", () => {
  expect(
    batteryEnvironmentStatus({
      battery: null,
      environment: PRODUCTION,
      environmentOf,
    }),
  ).toBe("not_connected");
  // The organization's connection rules servers elsewhere only.
  expect(statusIn(PRODUCTION, {})).toBe("not_connected");
  // Only other environments connect it: there is nothing to follow.
  expect(
    statusIn(STAGING, {
      organization: false,
      connections: [connection()],
      servers: [{ target: "grain", environment: STAGING, catalogId: null }],
    }),
  ).toBe("not_connected");
});

test("a battery that rules the organization is followed by every environment once the policy includes it", () => {
  expect(statusIn(PRODUCTION, { scope: "organization", servers: [] })).toBe(
    "follows",
  );
});

test("the servers of an environment are those that name it, and those its catalog entries place there", () => {
  const servers = [
    { target: "grain", environment: PRODUCTION, catalogId: "catalog-a" },
    { target: "grain", environment: STAGING, catalogId: "catalog-b" },
    { target: "notes", environment: null, catalogId: "catalog-production" },
    { target: "docs", environment: null, catalogId: "catalog-grain" },
    { target: "shared", environment: null, catalogId: null },
  ];
  expect(
    batteryServersIn({
      battery: battery({ servers }),
      environment: PRODUCTION,
      environmentOf,
    }).map(({ target }) => target),
  ).toEqual(["grain", "notes"]);
});

test("an environment's status is said with the built-in environment's name, and a missing credential says what to do", () => {
  const label = (
    status: Parameters<typeof batteryEnvironmentStatusLabel>[0]["status"],
  ) => batteryEnvironmentStatusLabel({ status, builtInName: "Default" });
  expect(label("own")).toBe("Own connection");
  expect(label("credential")).toBe("Needs a credential");
  expect(label("follows")).toBe("Follows Default");
  expect(label("not_connected")).toBe("Not connected");
  expect(
    batteryEnvironmentStatusHint({
      status: "credential",
      battery: "github",
      environment: "Production",
    }),
  ).toBe(
    "Choose a credential for Production. Until then, GitHub in Production works as it did before.",
  );
  expect(
    batteryEnvironmentStatusHint({
      status: "own",
      battery: "github",
      environment: "Production",
    }),
  ).toBeNull();
});
