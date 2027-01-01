import { PLACEHOLDER_PAGES } from "@/app/_parts/main-nav";
import { PlaceholderPage } from "@/app/_parts/placeholder-page";

export default function TokenSavingPage() {
  const { title, icon } = PLACEHOLDER_PAGES.tokenSaving;
  return <PlaceholderPage title={title} icon={icon} />;
}
