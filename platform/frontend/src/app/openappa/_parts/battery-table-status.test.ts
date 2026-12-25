import { expect, test } from "vitest";
import type { PolicyBattery } from "@/lib/openappa-batteries.query";
import { batteryStatusHint, batteryTableStatus } from "./battery-table-status";

const battery = (fields: Partial<PolicyBattery> = {}): PolicyBattery => ({
  entry: "grain",
  name: "grain",
  source: "bundled",
  packageHash: null,
  status: "active",
  scope: "catalogs",
  composed: true,
  line: 1,
  servers: [{ target: "grain", catalogId: "catalog-grain" }],
  credentials: [],
  helpers: [],
  principalCredentials: [],
  principalFallbacks: {},
  missingSharedKey: null,
  credentialNotes: [],
  served: null,
  ...fields,
});
const credential = (key: string | null) => ({
  variable: "GRAIN_API_KEY",
  key,
  optional: false,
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

test("a battery that uses personal connections works with several servers", () => {
  const servers = ["one", "two"].map((name) => ({
    target: name,
    catalogId: `catalog-${name}`,
  }));
  expect(
    batteryTableStatus(
      battery({ servers, principalCredentials: ["GRAIN_API_KEY"] }),
    ),
  ).toBe("configured");
});

test("a battery on several servers waits for the shared key it lacks", () => {
  const shared = "APPA_PROVIDER_GRAIN_DIRECTORY";
  const unbound = { missingSharedKey: { variable: shared, key: null } };
  // Its own status stays: checks that name a tool still work.
  expect(batteryTableStatus(battery({ status: "active", ...unbound }))).toBe(
    "credential",
  );
  expect(hint(unbound)).toBe(
    `With more than one MCP server attached, this battery needs the shared key ${shared}. Until it is set, changes to data that other people can see are stopped. Open the battery and choose a credential for it under Credentials.`,
  );
  // The dialog shows the key under the name the battery gives it.
  expect(
    hint({
      ...unbound,
      credentialNotes: [
        { variable: shared, label: "Directory key", description: null },
      ],
    }),
  ).toContain(`needs the shared key Directory key (${shared}).`);
  expect(
    hint({ missingSharedKey: { variable: shared, key: "grain-directory" } }),
  ).toBe(
    `With more than one MCP server attached, this battery needs the shared key ${shared}. The credential grain-directory has no value for the organization, so changes to data that other people can see are stopped. Add the value in Settings › Credentials.`,
  );
});

test("a battery that names no shared key says that no credential helps", () => {
  const none = { missingSharedKey: { variable: null, key: null } };
  // Nothing can be chosen for it, so the table does not ask for a credential.
  expect(batteryTableStatus(battery(none))).toBe("configured");
  expect(hint(none)).toMatch(
    /has no shared key\. With more than one MCP server attached, .+ No credential fixes this\. Keep the battery on one server, or add a shared key to its package\.$/,
  );
});

test("a credential of its own that is missing comes before the shared key", () => {
  expect(
    hint({
      status: "missing_credentials",
      credentials: [credential(null)],
      missingSharedKey: {
        variable: "APPA_PROVIDER_GRAIN_DIRECTORY",
        key: null,
      },
    }),
  ).toMatch(/^Choose a credential for this battery\./);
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
  // An unset optional credential is not what makes the battery wait.
  expect(
    hint({
      status: "missing_credentials",
      credentials: [
        { ...credential(null), optional: true },
        credential("grain-key"),
      ],
    }),
  ).toBe(
    "A credential of this battery has no value for the organization. Add the value in Settings › Credentials.",
  );
});

test("a missing server says whether none is attached or it was uninstalled", () => {
  expect(hint({ status: "server_missing", servers: [] })).toMatch(
    /^This battery is not attached to an MCP server\./,
  );
  expect(
    hint({
      status: "server_missing",
      servers: [{ target: "grain", catalogId: null }],
    }),
  ).toMatch(/^The MCP server attached to this battery was uninstalled\./);
});

test("a server conflict names the shared prefix or the server with a bad prefix", () => {
  expect(
    hint({
      status: "naming_conflict",
      servers: [{ target: "jira", catalogId: null }],
    }),
  ).toBe(
    "More than one MCP server has the tool prefix jira. The battery cannot tell which server to check.",
  );
  expect(hint({ status: "naming_conflict" })).toBe(
    'The tools of name of catalog-grain have "__" in their prefix. Batteries cannot check these tools.',
  );
});
