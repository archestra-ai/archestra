import { useParams } from "@/lib/navigation";
import { ExternalMcpSkillPage } from "./page.client";

export default function ExternalMcpSkillPageServer() {
  const { id } = useParams<{ id: string }>();
  return <ExternalMcpSkillPage id={id} />;
}
