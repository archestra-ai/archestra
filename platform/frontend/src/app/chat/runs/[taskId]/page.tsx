import { useParams } from "@/lib/navigation";
import { AgentRunChatSession } from "../page.client";

export default function AgentRunChatPage() {
  const { taskId } = useParams<{ taskId: string }>();
  return <AgentRunChatSession taskId={taskId} />;
}
