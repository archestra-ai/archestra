import { archestraApiSdk } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAppName } from "@/lib/hooks/use-app-name";
import { usePathname, useSearchParams } from "@/lib/navigation";
import type { MyAi, MyAiSkill } from "./_parts/my-ai.query";
import MyAiPage from "./page.client";

vi.mock("sonner");
vi.mock("@/lib/navigation");
vi.mock("@/lib/hooks/use-app-name");

let myAi: MyAi;

describe("My AI", () => {
  beforeEach(() => {
    vi.mocked(useAppName).mockReturnValue("Archestra");
    vi.mocked(usePathname).mockReturnValue("/my-ai");
    vi.mocked(useSearchParams).mockReturnValue(new URLSearchParams() as never);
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

  it("opens on the skills, the person's own apart from those a plugin or a project brought", async () => {
    myAi = report({
      skills: [
        skill("investigate", [{ harness: "claude_code", source: "user" }], {
          status: "uploaded",
          skillId: "skill-id-0",
        }),
        skill("broken", [{ harness: "codex", source: "user" }], {
          status: "failed",
          reason: "A skill of the same name already exists.",
        }),
        skill("brainstorm", [
          {
            harness: "codex",
            source: "plugin",
            sourceRef: "superpowers@openai-curated",
          },
        ]),
        skill("deploy", [
          { harness: "claude_code", source: "project", sourceRef: "/code/app" },
          { harness: "codex", source: "project", sourceRef: "/code/app" },
        ]),
        // Also in a project, but the person has it themselves.
        skill("release", [
          { harness: "claude_code", source: "user" },
          { harness: "claude_code", source: "project", sourceRef: "/code/app" },
        ]),
      ],
    });
    renderPage();

    expect(
      await screen.findByText(
        /^work-laptop · Claude Code 2\.1\.353, Codex 0\.80\.0 · updated /,
      ),
    ).toBeInTheDocument();
    const own = screen.getByRole("region", { name: "Your skills" });
    expect(names(own)).toEqual(["investigate", "broken", "release"]);
    expect(within(own).getByRole("link", { name: "Added" })).toHaveAttribute(
      "href",
      "/skills/skill-id-0",
    );
    expect(within(own).getByRole("row", { name: /broken/ })).toHaveTextContent(
      "A skill of the same name already exists.",
    );

    const plugins = screen.getByRole("region", { name: "From plugins" });
    expect(
      within(plugins).getByRole("row", { name: /superpowers/ }),
    ).toHaveTextContent("openai-curated");

    const projects = screen.getByRole("region", { name: "From projects" });
    expect(within(projects).queryByText("deploy")).toBeNull();
    fireEvent.click(within(projects).getByRole("button", { name: "app" }));
    expect(within(projects).getByText("deploy")).toBeInTheDocument();
    expect(within(projects).queryByText("release")).toBeNull();
  });

  it("lists the servers on their own tab, those that can move first, and opens one", async () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("tab=servers") as never,
    );
    myAi = report();
    renderPage();

    const rows = await screen.findAllByRole("row");
    expect(rows).toHaveLength(3);
    expect(rows[1]).toHaveTextContent(/github.*Can move to Archestra/);
    expect(rows[2]).toHaveTextContent(/archestra.*Already in Archestra/);

    fireEvent.click(within(rows[1]).getByRole("button", { name: "github" }));

    const sheet = await screen.findByRole("dialog");
    expect(sheet).toHaveTextContent(/can move to Archestra/);
    expect(sheet).toHaveTextContent("/code/app");
    expect(sheet).toHaveTextContent('"secret": "github-token"');
  });
});

/** The first cell's name of each row under the header. */
function names(section: HTMLElement): (string | null | undefined)[] {
  return within(section)
    .getAllByRole("row")
    .slice(1)
    .map((row) => row.querySelector("td p")?.textContent);
}

function skill(
  name: string,
  sources: {
    harness: "claude_code" | "codex";
    source: "user" | "project" | "plugin";
    sourceRef?: string;
  }[],
  marketplace: MyAiSkill["marketplace"] = {
    status: "not_uploaded",
    reason: "Comes with a plugin.",
  },
): MyAiSkill {
  return {
    id: name,
    name,
    description: "",
    sources: sources.map((source) => ({ sourceRef: null, ...source })),
    marketplace,
  };
}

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
            scope: "project",
            scopeRef: "/code/app",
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
