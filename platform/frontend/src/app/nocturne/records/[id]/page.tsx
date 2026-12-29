import { useParams } from "@/lib/navigation";
import { RecordPage } from "./page.client";

export default function RecordPageServer() {
  const { id } = useParams<{ id: string }>();
  return <RecordPage id={id} />;
}
