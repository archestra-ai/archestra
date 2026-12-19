import { notFound, useParams } from "@/lib/navigation";
import { useDreamerEnabled } from "../../../_parts/use-dreamer-enabled";
import { TrajectoriesPage } from "./page.client";

export default function TrajectoriesPageServer() {
  const { id } = useParams<{ id: string }>();
  if (!useDreamerEnabled()) notFound();
  return <TrajectoriesPage runId={id} />;
}
