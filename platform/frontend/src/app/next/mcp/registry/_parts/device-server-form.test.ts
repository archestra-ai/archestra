import { describe, expect, it } from "vitest";
import type { MyAiServer } from "@/app/my-ai/_parts/my-ai.query";
import { deviceServerToFormValues } from "./device-server-form";

const server = (config: Record<string, unknown>) =>
  ({ id: "1", name: "notes", config }) as unknown as MyAiServer;

describe("a server from the reader's computer in the New form", () => {
  it("asks for each header's value and carries none over", () => {
    const values = deviceServerToFormValues(
      server({
        url: "https://notes.example/mcp",
        headers: { Authorization: "", "X-Team": "" },
      }),
    );
    expect(values).toMatchObject({
      name: "notes",
      serverType: "remote",
      serverUrl: "https://notes.example/mcp",
      authMethod: "bearer",
      additionalHeaders: [{ headerName: "X-Team", promptOnInstallation: true }],
    });
  });

  it("takes the command, its arguments and the names of its variables", () => {
    const values = deviceServerToFormValues(
      server({
        command: "npx",
        args: ["-y", "notes-mcp"],
        env: { NOTES_TOKEN: "" },
      }),
    );
    expect(values).toMatchObject({
      serverType: "local",
      localConfig: {
        command: "npx",
        arguments: "-y\nnotes-mcp",
        environment: [
          { key: "NOTES_TOKEN", type: "secret", promptOnInstallation: true },
        ],
      },
    });
  });
});
