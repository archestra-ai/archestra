import { ClientRedirect } from "@/components/client-redirect";
import { useSearchParams } from "@/lib/navigation";
import { getLegacyA2aAgentsRedirect } from "./redirect";

export default function OutboundA2aAgentsPage() {
  const searchParams = useSearchParams();
  const params: Record<string, string[]> = {};
  for (const key of new Set(searchParams.keys())) {
    params[key] = searchParams.getAll(key);
  }
  return <ClientRedirect to={getLegacyA2aAgentsRedirect(params)} />;
}
