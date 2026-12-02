import { useParams } from "@/lib/navigation";
import { ConnectionEventDetailPage } from "./page.client";

export default function ConnectionEventDetailPageServer() {
  const { id } = useParams<{ id: string }>();
  return <ConnectionEventDetailPage id={id} />;
}
