import { useParams } from "@/lib/navigation";
import PluginDetailPage from "./page.client";

export default function PluginDetailPageServer() {
  const { id } = useParams<{ id: string }>();
  return <PluginDetailPage id={id} />;
}
