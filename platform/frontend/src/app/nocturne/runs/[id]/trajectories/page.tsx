import { useParams } from "@/lib/navigation";
import { TrajectoriesPage } from "./page.client";

export default function TrajectoriesPageServer() {
  const { id } = useParams<{ id: string }>();
  return <TrajectoriesPage runId={id} />;
}
