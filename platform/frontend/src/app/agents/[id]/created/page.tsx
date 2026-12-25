import { ClientRedirect } from "@/components/client-redirect";
import { useParams } from "@/lib/navigation";

/** Preserve old creation links while sending agents directly to chat. */
export default function AgentCreatedPage() {
  const { id } = useParams<{ id: string }>();
  return <ClientRedirect to={`/chat?agentId=${encodeURIComponent(id)}`} />;
}
