import { notFound, useParams } from "@/lib/navigation";
import { useDreamerEnabled } from "../../_parts/use-dreamer-enabled";
import { InsightPage } from "./page.client";

export default function InsightPageServer() {
  const { id } = useParams<{ id: string }>();
  if (!useDreamerEnabled()) notFound();
  return <InsightPage id={id} />;
}
