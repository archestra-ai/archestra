import { useParams } from "@/lib/navigation";
import ConnectorDetailPage from "./page.client";

export default function Page() {
  const { id } = useParams<{ id: string }>();
  return <ConnectorDetailPage connectorId={id} />;
}
