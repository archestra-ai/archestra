import { useParams } from "@/lib/navigation";
import { BrowserPreviewClient } from "./page.client";

export default function BrowserPreviewPage() {
  const { conversationId } = useParams<{ conversationId: string }>();
  // The popup then follows the active conversation via localStorage.
  return <BrowserPreviewClient initialConversationId={conversationId} />;
}
