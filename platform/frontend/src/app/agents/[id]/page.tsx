import { AgentDetailPage } from "@/components/agent-pages/agent-detail-page";
import { useParams } from "@/lib/navigation";

export default function AgentDetailPageServer() {
  const { id } = useParams<{ id: string }>();
  return <AgentDetailPage kind="agent" id={id} />;
}
