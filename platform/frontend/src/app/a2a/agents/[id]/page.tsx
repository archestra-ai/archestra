import { ClientRedirect } from "@/components/client-redirect";
import { a2aRemoteAgentDetailHref } from "@/lib/a2a-remote-agent-route";
import { useParams } from "@/lib/navigation";

export default function A2aRemoteAgentDetailPage() {
  const { id } = useParams<{ id: string }>();
  return <ClientRedirect to={a2aRemoteAgentDetailHref(id)} />;
}
