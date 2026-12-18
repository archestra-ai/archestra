import { readDocumentBoot } from "@/lib/document-boot";
import { notFound, useParams } from "@/lib/navigation";
import { TrajectoriesPage } from "./page.client";

export default function TrajectoriesPageServer() {
  const { id } = useParams<{ id: string }>();
  if (readDocumentBoot().env.dreamerEnabled !== true) notFound();
  return <TrajectoriesPage runId={id} />;
}
