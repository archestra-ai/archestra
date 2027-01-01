import type { McpCatalogFormValues } from "@/app/mcp/registry/_parts/mcp-catalog-form.types";
import { transformCatalogItemToFormValues } from "@/app/mcp/registry/_parts/mcp-catalog-form.utils";
import type { MyAiServer } from "@/app/my-ai/_parts/my-ai.query";

/**
 * A server found on the reader's computer as the New MCP server form takes
 * it: what it connects to, and the names of the values it needs. The values
 * never left the computer, so each is asked for when the server is installed.
 */
export function deviceServerToFormValues(
  server: MyAiServer,
): McpCatalogFormValues {
  const { url, command, args, headers, env } = server.config;
  const secretHeaders = keysOf(headers);
  const common = {
    name: server.name,
    description: "",
    icon: null,
    scope: "personal",
    teams: [],
    labels: [],
  };
  const item =
    typeof url === "string"
      ? {
          ...common,
          serverType: "remote",
          serverUrl: url,
          requiresAuth: secretHeaders.length > 0,
          userConfig: Object.fromEntries(
            secretHeaders.map((name) => [
              isAuthorization(name) ? "access_token" : headerField(name),
              {
                type: "string",
                title: name,
                description: "",
                headerName: name,
                promptOnInstallation: true,
                required: true,
                sensitive: true,
              },
            ]),
          ),
        }
      : {
          ...common,
          serverType: "local",
          requiresAuth: false,
          localConfig: {
            command: String(command ?? ""),
            arguments: Array.isArray(args) ? args.map(String) : [],
            environment: keysOf(env).map((key) => ({
              key,
              type: "secret",
              promptOnInstallation: true,
              required: false,
              description: "",
            })),
          },
        };
  return transformCatalogItemToFormValues(
    item as unknown as Parameters<typeof transformCatalogItemToFormValues>[0],
  );
}

function keysOf(value: unknown): string[] {
  return value && typeof value === "object" ? Object.keys(value) : [];
}

function isAuthorization(header: string): boolean {
  return header.toLowerCase() === "authorization";
}

function headerField(header: string): string {
  return header.toLowerCase().replace(/[^a-z0-9]+/g, "_");
}
