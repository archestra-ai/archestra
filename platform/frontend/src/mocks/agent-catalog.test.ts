import { describe, expect, it } from "vitest";
import { resolveMockResponse } from "./resolve";

async function catalog(query: string) {
  const response = await resolveMockResponse(
    new Request(`http://localhost:9000/api/agent-catalog?${query}`),
  );
  expect(response?.status).toBe(200);
  return response?.json();
}

describe("preview agent catalog", () => {
  it("shows built-ins when requested, including the mine access filter", async () => {
    const result = await catalog(
      "includeBuiltIn=true&access=mine&pinned=false",
    );
    expect(
      result.data.map((row: { value: { name: string } }) => row.value.name),
    ).toContain("APPA Keeper");
    expect(
      result.data.map((row: { value: { name: string } }) => row.value.name),
    ).toContain("SRE");
    expect(result.data).toHaveLength(5);
  });
});
