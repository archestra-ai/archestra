import type { UseFormReturn } from "react-hook-form";
import {
  CATALOG_NAME_CONFLICT_CODE,
  getCatalogMutationErrorCode,
  REMOTE_SERVER_URL_NOT_ALLOWED_CODE,
} from "@/lib/mcp/internal-mcp-catalog.query";
import type { McpCatalogFormValues } from "./mcp-catalog-form.types";
import { transformFormToApiData } from "./mcp-catalog-form.utils";
import type { CatalogItem } from "./mcp-server-card";

/** The request that saves the form's values to an existing server. */
export function catalogUpdateBody({
  values,
  item,
  detailsOnly,
}: {
  values: McpCatalogFormValues;
  item: CatalogItem;
  detailsOnly: boolean;
}) {
  const { multitenant: _multitenant, ...body } = transformFormToApiData(
    values,
    item.authFields,
  );
  // Someone who may not change what the server runs sends its details alone,
  // so nothing the form fills in reads as a change to the rest.
  return detailsOnly
    ? {
        name: body.name,
        description: body.description,
        icon: body.icon,
        labels: body.labels,
      }
    : body;
}

/** Puts a refusal that is about one field on that field. */
export function showCatalogSaveError(
  error: unknown,
  form: UseFormReturn<McpCatalogFormValues>,
) {
  const code = getCatalogMutationErrorCode(error);
  // Network-policy rejections point at the Server URL.
  if (code === REMOTE_SERVER_URL_NOT_ALLOWED_CODE) {
    form.setError("serverUrl", {
      type: "server",
      message:
        error instanceof Error
          ? error.message
          : "Server URL is not allowed by the environment's network policy.",
    });
  }
  // A name another server in the environment already has.
  if (code === CATALOG_NAME_CONFLICT_CODE) {
    form.setError("name", {
      type: "server",
      message:
        error instanceof Error
          ? error.message
          : "An MCP server with this name already exists in this environment. Rename it first.",
    });
  }
}
