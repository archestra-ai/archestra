import { useParams } from "@/lib/navigation";
import { InsightPage } from "./page.client";

export default function InsightPageServer() {
  const { id } = useParams<{ id: string }>();
  return <InsightPage id={id} />;
}
