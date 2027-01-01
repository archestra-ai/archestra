import { PLACEHOLDER_PAGES } from "@/app/_parts/main-nav";
import { PlaceholderPage } from "@/app/_parts/placeholder-page";

export default function RecurrentTasksPage() {
  const { title, icon } = PLACEHOLDER_PAGES.recurrentTasks;
  return <PlaceholderPage title={title} icon={icon} />;
}
