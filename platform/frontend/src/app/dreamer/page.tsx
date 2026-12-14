import { readDocumentBoot } from "@/lib/document-boot";
import { notFound } from "@/lib/navigation";
import DreamerPage from "./page.client";

export default function DreamerPageServer() {
  // Off unless the deployment turns dreamer on: the page then does not exist.
  if (readDocumentBoot().env.dreamerEnabled !== true) notFound();
  return <DreamerPage />;
}
