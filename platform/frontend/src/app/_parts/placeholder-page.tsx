import type { NavItem } from "@/app/_parts/studio-nav";
import { EmptyCard } from "@/components/kit/empty-card";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";

/** A page that has a sidebar row but is not built yet. */
export function PlaceholderPage({
  title,
  icon,
}: {
  title: string;
  icon: NavItem["icon"];
}) {
  return (
    <>
      <PageBar title={title} />
      <div className={PAGE_COLUMN_CLASS}>
        <EmptyCard
          icon={icon}
          title="Coming soon"
          description="This page isn't ready yet."
        />
      </div>
    </>
  );
}
