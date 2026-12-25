import { useParams } from "@/lib/navigation";
import { SkillDetailPage } from "./page.client";

export default function SkillDetailPageServer() {
  const { id } = useParams<{ id: string }>();
  return <SkillDetailPage id={id} />;
}
