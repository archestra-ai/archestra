import { useParams } from "@/lib/navigation";
import { ConsultDetailPage } from "./page.client";

export default function ConsultDetailPageServer() {
  const { id } = useParams<{ id: string }>();
  return <ConsultDetailPage id={id} />;
}
