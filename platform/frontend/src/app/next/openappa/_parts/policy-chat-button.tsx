"use client";

import { MessageCircle } from "lucide-react";
import { Button, type ButtonProps } from "@/components/kit/button";
import Link from "@/components/link";
import { chatHrefFrom } from "@/lib/chat/chat-launch";
import { useConversation } from "@/lib/chat/chat.query";
import { launchedChatId } from "@/lib/chat/launched-chat";
import { useCurrentHref } from "@/lib/chat/use-current-href";
import { ChatButton } from "./chat-button";

/**
 * Makes the policy in chat. It sends its own message, so until the policy is
 * saved it leads back to the chat it started, unless that chat is gone.
 */
export function PolicyChatButton({
  variant,
}: {
  variant: ButtonProps["variant"];
}) {
  const from = useCurrentHref();
  const startedId = launchedChatId(LAUNCH);
  const { data: started } = useConversation(startedId);
  // Null once the server says there is no such chat.
  if (startedId && started !== null) {
    return (
      <Button variant={variant} asChild>
        <Link href={chatHrefFrom(`/chat/${startedId}`, from)}>
          <MessageCircle aria-hidden />
          <span>Continue in chat</span>
        </Link>
      </Button>
    );
  }
  return (
    <ChatButton
      variant={variant}
      subject={{ kind: "prompt", promptKey: LAUNCH }}
      launch={LAUNCH}
    >
      <MessageCircle aria-hidden />
      <span>Create my policy</span>
    </ChatButton>
  );
}

const LAUNCH = "setUpPolicy";
