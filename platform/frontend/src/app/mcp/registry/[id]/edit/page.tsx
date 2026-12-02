import { isPlaywrightCatalogItem } from "@archestra/shared";
import { ClientRedirect } from "@/components/client-redirect";
import { useParams } from "@/lib/navigation";
import { McpCatalogItemEditPage } from "./page.client";

export default function McpCatalogItemEditRoute() {
  const { id } = useParams<{ id: string }>();
  if (isPlaywrightCatalogItem(id)) {
    return <ClientRedirect to={`/mcp/registry/${id}`} />;
  }
  return <McpCatalogItemEditPage id={id} />;
}
