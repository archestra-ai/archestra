import { useParams } from "@/lib/navigation";
import { McpToolCallDetailPage } from "./page.client";

export default function McpToolCallDetailPageServer() {
  const { id } = useParams<{ id: string }>();
  return <McpToolCallDetailPage id={id} />;
}
