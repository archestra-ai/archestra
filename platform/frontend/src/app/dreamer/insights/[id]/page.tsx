import { readDocumentBoot } from "@/lib/document-boot";
import { notFound, useParams } from "@/lib/navigation";
import { InsightPage } from "./page.client";

export default function InsightPageServer() {
  const { id } = useParams<{ id: string }>();
  if (readDocumentBoot().env.dreamerEnabled !== true) notFound();
  return <InsightPage id={id} />;
}
