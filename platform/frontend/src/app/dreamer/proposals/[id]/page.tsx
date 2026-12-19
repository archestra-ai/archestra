import { notFound, useParams } from "@/lib/navigation";
import { useDreamerEnabled } from "../../_parts/use-dreamer-enabled";
import { ProposalPage } from "./page.client";

export default function ProposalPageServer() {
  const { id } = useParams<{ id: string }>();
  if (!useDreamerEnabled()) notFound();
  return <ProposalPage id={id} />;
}
