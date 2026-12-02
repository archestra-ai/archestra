import { notFound, useParams } from "@/lib/navigation";
import { APPEARANCE_PAGES } from "../_parts/appearance-pages";

export default function AppearanceSectionPage() {
  const { section } = useParams<{ section: string }>();
  if (!APPEARANCE_PAGES.some((page) => page.id === section)) notFound();
  return null;
}
