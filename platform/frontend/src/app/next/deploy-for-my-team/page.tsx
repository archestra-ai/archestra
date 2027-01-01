import { DEPLOY_FOR_TEAM_ITEM } from "@/app/_parts/main-nav";
import { PlaceholderPage } from "@/app/_parts/placeholder-page";

/** The local app's own page, for this app's view of it. */
export default function DeployForMyTeamPage() {
  const { title, icon } = DEPLOY_FOR_TEAM_ITEM;
  return <PlaceholderPage title={title} icon={icon} />;
}
