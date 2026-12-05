import { useParams } from "@/lib/navigation";
import { McpCatalogItemPage } from "./page.client";

export default function McpCatalogItemPageServer() {
  const { id } = useParams<{ id: string }>();
  return <McpCatalogItemPage id={id} />;
}
