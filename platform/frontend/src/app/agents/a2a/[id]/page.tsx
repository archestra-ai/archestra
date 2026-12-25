import { A2aRemoteAgentDetailPage } from "@/components/a2a-remote-agent-page";
import { useParams } from "@/lib/navigation";

export default function A2aRemoteAgentDetailPageServer() {
  const { id } = useParams<{ id: string }>();
  return <A2aRemoteAgentDetailPage id={id} />;
}
