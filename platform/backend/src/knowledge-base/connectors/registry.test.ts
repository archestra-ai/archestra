import { describe, expect, test } from "vitest";
import { UserSelectableConnectorTypeSchema } from "@/types";
import {
  connectorSupportsPermissionSync,
  getConnector,
  getPermissionSyncConnectorTypes,
} from "./registry";

describe("getConnector", () => {
  test("loads the implementation of a connector type", async () => {
    const connector = await getConnector("web_crawler");

    expect(connector.type).toBe("web_crawler");
  });

  test("refuses a type that has no implementation", async () => {
    await expect(getConnector("file_upload")).rejects.toThrow(
      "Unknown connector type: file_upload",
    );
  });
});

describe("connectorSupportsPermissionSync", () => {
  /**
   * The registry answers this without loading a connector, so the answer is
   * written down twice: here it is held to what each implementation says.
   */
  test("agrees with every connector's own flag", async () => {
    for (const { value: type } of UserSelectableConnectorTypeSchema.options) {
      const connector = await getConnector(type);
      expect([type, connectorSupportsPermissionSync(type)]).toEqual([
        type,
        connector.supportsPermissionSync,
      ]);
    }
  });
});

describe("getPermissionSyncConnectorTypes", () => {
  /**
   * Five call sites gate permission sync on a connector's
   * `supportsPermissionSync` flag — the due-loop trigger, the sync run itself,
   * the source-access-control check, the knowledge-base route, and this
   * function, which the scheduler uses to ask the database for exactly the
   * connectors it could schedule. Flipping one connector's flag to `false`
   * compiles cleanly and silently stops permission syncing for that source,
   * so the capability matrix is pinned here rather than as fifteen separate
   * assertions that each restate one connector's own literal.
   *
   * `perforce` is excluded on purpose: it derives the flag from
   * `isK8sConfigured()`, so its membership follows the environment rather than
   * the source.
   */
  test("pins the connector types that implement permission sync", () => {
    const types = getPermissionSyncConnectorTypes()
      .filter((type) => type !== "perforce")
      .sort();

    expect(types).toEqual([
      "asana",
      "confluence",
      "dropbox",
      "gdrive",
      "github",
      "gitlab",
      "jira",
      "linear",
      "mfiles",
      "notion",
      "onedrive",
      "outline",
      "salesforce",
      "servicenow",
      "sharepoint",
    ]);
  });

  test("excludes a connector that does not implement permission sync", () => {
    expect(getPermissionSyncConnectorTypes()).not.toContain("web_crawler");
  });
});
