import { readDocumentBoot } from "@/lib/document-boot";
import { notFound, useParams } from "@/lib/navigation";
import { RecordPage } from "./page.client";

export default function RecordPageServer() {
  const { id } = useParams<{ id: string }>();
  if (readDocumentBoot().env.dreamerEnabled !== true) notFound();
  return <RecordPage id={id} />;
}
