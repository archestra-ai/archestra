import { AgentEditPage } from "@/components/agent-pages/agent-edit-page";
import { useParams } from "@/lib/navigation";

export default function AgentEditPageServer() {
  const { id } = useParams<{ id: string }>();
  return <AgentEditPage id={id} />;
}
