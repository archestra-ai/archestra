import { AgentDetailPage } from "@/components/agent-pages/agent-detail-page";
import { useParams } from "@/lib/navigation";

export default function McpGatewayDetailPageServer() {
  const { id } = useParams<{ id: string }>();
  return <AgentDetailPage kind="mcp_gateway" id={id} />;
}
