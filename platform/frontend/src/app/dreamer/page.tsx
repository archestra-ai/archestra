import { notFound } from "@/lib/navigation";
import { useDreamerEnabled } from "./_parts/use-dreamer-enabled";
import DreamerPage from "./page.client";

export default function DreamerPageServer() {
  // Off unless the deployment turns dreamer on: the page then does not exist.
  if (!useDreamerEnabled()) notFound();
  return <DreamerPage />;
}
