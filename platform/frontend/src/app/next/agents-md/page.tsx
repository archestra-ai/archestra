import { PLACEHOLDER_PAGES } from "@/app/_parts/main-nav";
import { PlaceholderPage } from "@/app/_parts/placeholder-page";

export default function AgentsMdPage() {
  const { title, icon } = PLACEHOLDER_PAGES.agentsMd;
  return <PlaceholderPage title={title} icon={icon} />;
}
