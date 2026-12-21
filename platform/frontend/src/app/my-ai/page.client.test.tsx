import { archestraApiSdk } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAppName } from "@/lib/hooks/use-app-name";
import type { MyAi } from "./_parts/my-ai.query";
import MyAiPage from "./page.client";

vi.mock("sonner");
vi.mock("@/lib/navigation");
vi.mock("@/lib/hooks/use-app-name");

let myAi: MyAi;

describe("My AI", () => {
  beforeEach(() => {
    vi.mocked(useAppName).mockReturnValue("Archestra");
    vi.spyOn(archestraApiSdk, "getMyAi").mockImplementation((async () => ({
      data: myAi,
      error: undefined,
    })) as never);
  });

  it("asks for the app before any computer has reported", async () => {
    myAi = {
      device: null,
      harnesses: [],
      reportedAt: null,
      servers: [],
      skills: [],
    };
    renderPage();

    expect(
      await screen.findByText("No computer has reported yet"),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Get the app" })).toHaveAttribute(
      "href",
      "/connection",
    );
  });

  it("lists each server once with where it was found, and opens what happens to it", async () => {
    myAi = report();
    renderPage();

    expect(
      await screen.findByText(
        /^work-laptop · Claude Code 2\.1\.353, Codex 0\.80\.0 · updated /,
      ),
    ).toBeInTheDocument();
    const servers = screen.getByRole("region", { name: "MCP servers (2)" });
    const github = within(servers).getByRole("row", { name: /github/ });
    expect(github).toHaveTextContent("Claude Code, Codex");
    expect(github).toHaveTextContent("inline secrets (1)");
    expect(
      within(servers).getByRole("row", { name: /archestra/ }),
    ).toHaveTextContent("already Archestra");

    fireEvent.click(within(github).getByRole("button", { name: "github" }));

    const sheet = await screen.findByRole("dialog");
    expect(sheet).toHaveTextContent(/can move to Archestra/);
    expect(sheet).toHaveTextContent('"secret": "github-token"');
  });

  it("shows the first skills, all of them on request, and links an uploaded one", async () => {
    myAi = report({
      skills: Array.from({ length: 10 }, (_, index) => ({
        id: `digest-${index}`,
        name: `skill-${index}`,
        description: "",
        sources: [{ harness: "claude_code", source: "user", sourceRef: null }],
        marketplace:
          index === 0
            ? { status: "uploaded", skillId: "skill-id-0" }
            : { status: "not_uploaded", reason: "Comes with a plugin." },
      })),
    });
    renderPage();

    const skills = await screen.findByRole("region", { name: "Skills (10)" });
    expect(
      within(skills).getByRole("link", { name: "Uploaded" }),
    ).toHaveAttribute("href", "/skills/skill-id-0");
    expect(within(skills).queryByText("skill-9")).toBeNull();

    fireEvent.click(
      within(skills).getByRole("button", { name: "Show all 10" }),
    );

    expect(within(skills).getByText("skill-9")).toBeInTheDocument();
  });
});

function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MyAiPage />
    </QueryClientProvider>,
  );
}

function report(overrides: Partial<MyAi> = {}): MyAi {
  return {
    device: { hostname: "work-laptop", platform: "macos" },
    harnesses: [
      { id: "claude_code", version: "2.1.353" },
      { id: "codex", version: "0.80.0" },
    ],
    reportedAt: new Date().toISOString(),
    servers: [
      {
        id: "url:archestra",
        name: "archestra",
        transport: "http",
        sources: [
          {
            harness: "codex",
            scope: "user",
            scopeRef: null,
            name: "archestra",
            enabled: true,
          },
        ],
        notes: [{ kind: "already_archestra", count: null }],
        outcome: "already_archestra",
        config: { type: "http", url: "https://example.com/v1/mcp/1" },
      },
      {
        id: "stdio:github",
        name: "github",
        transport: "stdio",
        sources: [
          {
            harness: "claude_code",
            scope: "user",
            scopeRef: null,
            name: "github",
            enabled: true,
          },
          {
            harness: "codex",
            scope: "user",
            scopeRef: null,
            name: "GitHub",
            enabled: true,
          },
        ],
        notes: [{ kind: "inline_secrets", count: 1 }],
        outcome: "moves",
        config: {
          type: "stdio",
          command: "npx",
          args: ["@modelcontextprotocol/server-github"],
          env: { TOKEN: { secret: "github-token" } },
        },
      },
    ],
    skills: [],
    ...overrides,
  } as MyAi;
}
