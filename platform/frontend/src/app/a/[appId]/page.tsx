import { useParams } from "@/lib/navigation";
import AppRunPage from "./page.client";

export default function AppRunPageServer() {
  const { appId } = useParams<{ appId: string }>();
  return <AppRunPage idOrSlug={appId} />;
}
