import { useParams } from "@/lib/navigation";
import { PluginSkillPage } from "./page.client";

export default function PluginSkillPageServer() {
  const { pluginId } = useParams<{ pluginId: string }>();
  return <PluginSkillPage pluginId={pluginId} />;
}
