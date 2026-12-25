import { useParams } from "@/lib/navigation";
import { YellDetailPage } from "./page.client";

export default function YellDetailPageServer() {
  const { id } = useParams<{ id: string }>();
  return <YellDetailPage id={id} />;
}
