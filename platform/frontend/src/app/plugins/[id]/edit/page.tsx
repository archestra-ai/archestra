import { useParams } from "@/lib/navigation";
import { PluginEditPage } from "./page.client";

export default function PluginEditPageServer() {
  const { id } = useParams<{ id: string }>();
  return <PluginEditPage id={id} />;
}
