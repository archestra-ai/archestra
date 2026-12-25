import { useParams } from "@/lib/navigation";
import { SkillEditPage } from "./page.client";

export default function SkillEditPageServer() {
  const { id } = useParams<{ id: string }>();
  return <SkillEditPage id={id} />;
}
