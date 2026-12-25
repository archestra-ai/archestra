import { useParams } from "@/lib/navigation";
import { AuditEventDetailPage } from "./page.client";

export default function AuditEventDetailPageServer() {
  const { id } = useParams<{ id: string }>();
  return <AuditEventDetailPage id={id} />;
}
