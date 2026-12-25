import { ClientRedirect } from "@/components/client-redirect";
import { a2aRemoteAgentNewHref } from "@/lib/a2a-remote-agent-route";

export default function NewA2aRemoteAgentPage() {
  return <ClientRedirect to={a2aRemoteAgentNewHref()} />;
}
