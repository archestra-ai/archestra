import { useParams } from "@/lib/navigation";
import { ChatPageContent } from "../page.client";
import { ConversationParts } from "./conversation-parts";

export default function ConversationPage() {
  const { conversationId } = useParams<{ conversationId: string }>();

  return (
    <>
      <ConversationParts />
      <ChatPageContent
        key={conversationId}
        routeConversationId={conversationId}
      />
    </>
  );
}
