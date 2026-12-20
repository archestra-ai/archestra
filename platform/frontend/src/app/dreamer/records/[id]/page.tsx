import { notFound, useParams } from "@/lib/navigation";
import { useDreamerEnabled } from "../../_parts/use-dreamer-enabled";
import { RecordPage } from "./page.client";

export default function RecordPageServer() {
  const { id } = useParams<{ id: string }>();
  if (!useDreamerEnabled()) notFound();
  return <RecordPage id={id} />;
}
