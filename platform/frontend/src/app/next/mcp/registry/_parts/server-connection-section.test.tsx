import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { McpServerSpec } from "@/app/mcp/registry/_parts/mcp-server-connection-panel";
import type { McpCatalogFormState } from "@/app/mcp/registry/_parts/use-mcp-catalog-form";
import { ServerConnectionSection } from "./server-connection-section";

const local: McpServerSpec = {
  serverType: "local",
  hosting: "Managed deployment",
  environment: null,
  sharedEnvironments: [],
  command: ["node", "server.js"],
  transport: "stdio",
  deployment: {
    label: "Single-tenant",
    detail: "A dedicated deployment per installation",
  },
  auth: "None",
  signIn: null,
  createdBy: null,
  toolCount: 0,
  interactiveTools: false,
};

const renderSection = (spec: McpServerSpec) =>
  render(
    <ServerConnectionSection
      spec={spec}
      state={{} as McpCatalogFormState}
      editable={false}
      open={false}
      onOpenChange={vi.fn()}
    />,
  );

describe("ServerConnectionSection", () => {
  it("says the defaults in words that need no label", () => {
    renderSection(local);
    for (const fact of ["node server.js", "stdio", "Single-tenant"]) {
      expect(screen.getByText(fact)).toBeInTheDocument();
    }
    expect(screen.queryByText("Authentication")).not.toBeInTheDocument();
  });

  it("says what was chosen instead", () => {
    renderSection({
      ...local,
      transport: "Streamable HTTP",
      transportDetail: "8080/mcp",
      deployment: { label: "Multi-tenant", detail: "One shared deployment" },
      auth: "OAuth 2.1",
      signIn: "OAuth 2.1",
    });
    for (const setting of [
      "Streamable HTTP on 8080/mcp",
      "Multi-tenant",
      "OAuth 2.1",
    ]) {
      expect(screen.getByText(setting)).toBeInTheDocument();
    }
  });

  it("explains the tenancy on focus", async () => {
    renderSection(local);
    await userEvent.tab();
    await userEvent.tab();
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      "A dedicated deployment per installation",
    );
  });
});
