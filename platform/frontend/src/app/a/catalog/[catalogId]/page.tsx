import { useParams } from "@/lib/navigation";
import CatalogAppRunPage from "./page.client";

export default function CatalogAppRunPageServer() {
  const { catalogId } = useParams<{ catalogId: string }>();
  return <CatalogAppRunPage catalogId={catalogId} />;
}
