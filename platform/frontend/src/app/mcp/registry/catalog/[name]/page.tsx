import { useParams } from "@/lib/navigation";
import { McpRegistryServerDetailPage } from "./page.client";

export default function McpRegistryServerDetailPageServer() {
  const { name } = useParams<{ name: string }>();
  return <McpRegistryServerDetailPage name={name} />;
}
