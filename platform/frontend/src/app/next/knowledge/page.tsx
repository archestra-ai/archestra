import { ClientRedirect } from "@/components/client-redirect";
import { KNOWLEDGE_BASES_HREF } from "./_parts/knowledge-links";

/** As the old /knowledge does: forward to a tab, here Overview. */
export default function NextKnowledgeIndexPage() {
  return <ClientRedirect to={KNOWLEDGE_BASES_HREF} />;
}
