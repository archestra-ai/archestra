import { describe, expect, it } from "vitest";
import type { McpCatalogFormValues } from "@/app/mcp/registry/_parts/mcp-catalog-form.types";
import { changedParts } from "./changed-parts";

const saved = {
  name: "Docs",
  description: "",
  icon: null,
  serverType: "remote",
  serverUrl: "https://example.com/mcp",
  authMethod: "none",
  includeBearerPrefix: true,
  additionalHeaders: [
    { headerName: "X-Team", promptOnInstallation: false, required: false },
  ],
} satisfies McpCatalogFormValues;

const changes = (edit: Partial<McpCatalogFormValues>, labelsChanged = false) =>
  changedParts({ saved, values: { ...saved, ...edit }, labelsChanged });

describe("changedParts", () => {
  it("names nothing for another way to say not set", () => {
    expect(
      changes({
        localConfig: {} as McpCatalogFormValues["localConfig"],
        icon: "",
        description: undefined,
        sharedEnvironmentIds: [],
      }),
    ).toEqual([]);
  });

  it("names a removed row", () => {
    expect(changes({ additionalHeaders: [] })).toEqual(["Headers"]);
  });

  it("names each changed part once, in page order", () => {
    expect(
      changes(
        {
          authMethod: "oauth",
          serverUrl: "https://example.com/v2",
          name: "Docs 2",
        },
        true,
      ),
    ).toEqual(["Name", "Connection", "Labels"]);
  });
});
