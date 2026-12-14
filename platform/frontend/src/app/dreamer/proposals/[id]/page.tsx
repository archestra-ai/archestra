import { readDocumentBoot } from "@/lib/document-boot";
import { notFound, useParams } from "@/lib/navigation";
import { ProposalPage } from "./page.client";

export default function ProposalPageServer() {
  const { id } = useParams<{ id: string }>();
  if (readDocumentBoot().env.dreamerEnabled !== true) notFound();
  return <ProposalPage id={id} />;
}
