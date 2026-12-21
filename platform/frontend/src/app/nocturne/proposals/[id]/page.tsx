import { useParams } from "@/lib/navigation";
import { ProposalPage } from "./page.client";

export default function ProposalPageServer() {
  const { id } = useParams<{ id: string }>();
  return <ProposalPage id={id} />;
}
