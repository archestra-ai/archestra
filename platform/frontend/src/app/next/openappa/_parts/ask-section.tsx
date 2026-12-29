"use client";

import { BUILT_IN_AGENT_NAMES } from "@archestra/shared";
import {
  BookOpen,
  CircleCheck,
  FileText,
  type LucideIcon,
  PencilLine,
  ShieldAlert,
} from "lucide-react";
import type { OpenAppaChatSubject } from "@/app/openappa/_parts/openappa-chat-button";
import { AppaKeeperIcon } from "@/components/appa-keeper-icon";
import { Button } from "@/components/kit/button";
import { RowList, RowListItem } from "@/components/kit/row-list";
import { Section } from "@/components/kit/section";
import { Tooltip } from "@/components/kit/tooltip";
import { OPENAPPA_SUGGESTED_LAUNCH_PROMPTS } from "@/lib/openappa-chat-prompts";
import { useChatLaunch } from "./chat-button";

type PromptKey = keyof typeof OPENAPPA_SUGGESTED_LAUNCH_PROMPTS;

const AGENT_NAME = BUILT_IN_AGENT_NAMES.OPENAPPA_CONFIG;

const PROMPT_ICONS: Record<PromptKey, LucideIcon> = {
  explainGuardrails: BookOpen,
  explainPolicy: FileText,
  reviewRisks: ShieldAlert,
  changePolicy: PencilLine,
  validatePolicy: CircleCheck,
};

/**
 * Ways into the configuration agent: a plain chat that opens on its
 * suggested prompts, then each of those prompts, which sends itself.
 */
export function AskSection() {
  return (
    <Section title={`Ask ${AGENT_NAME}`}>
      <RowList>
        <ChatRow
          subject={{ kind: "suggestedPrompts" }}
          icon={<AppaKeeperIcon className="size-4" />}
          title="Open chat"
        />
        {(Object.keys(OPENAPPA_SUGGESTED_LAUNCH_PROMPTS) as PromptKey[]).map(
          (promptKey) => {
            const Icon = PROMPT_ICONS[promptKey];
            return (
              <ChatRow
                key={promptKey}
                subject={{ kind: "prompt", promptKey }}
                icon={<Icon aria-hidden />}
                title={
                  OPENAPPA_SUGGESTED_LAUNCH_PROMPTS[promptKey].summaryTitle
                }
              />
            );
          },
        )}
      </RowList>
    </Section>
  );
}

/** A row that opens the chat on `subject`, or says why it can't. */
function ChatRow({
  subject,
  icon,
  title,
}: {
  subject: OpenAppaChatSubject;
  icon: React.ReactNode;
  title: string;
}) {
  const launch = useChatLaunch(subject);
  if (launch.href)
    return <RowListItem icon={icon} title={title} href={launch.href} />;
  return (
    <RowListItem
      icon={icon}
      title={
        <Tooltip content={launch.reason}>
          <span className="text-muted-foreground">{title}</span>
        </Tooltip>
      }
      trailing={
        launch.retry && (
          <Button type="button" size="sm" onClick={launch.retry}>
            Retry
          </Button>
        )
      }
    />
  );
}
