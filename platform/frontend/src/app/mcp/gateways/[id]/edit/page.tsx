import { AgentConfigurationRedirect } from "@/components/agent-pages/agent-configuration-redirect";
import { useParams } from "@/lib/navigation";

export default function McpGatewayEditPageServer() {
  const { id } = useParams<{ id: string }>();
  return <AgentConfigurationRedirect kind="mcp_gateway" id={id} />;
}
