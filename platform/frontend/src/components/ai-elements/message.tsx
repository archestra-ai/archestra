import type { UIMessage } from "ai";
import { cva, type VariantProps } from "class-variance-authority";
import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils/tailwind";

export type MessageProps = HTMLAttributes<HTMLDivElement> & {
  from: UIMessage["role"];
};

export const Message = ({ className, from, ...props }: MessageProps) => (
  <div
    className={cn(
      "group flex w-full items-end justify-end gap-2 mb-4",
      from === "user" ? "is-user" : "is-assistant flex-row-reverse justify-end",
      className,
    )}
    {...props}
  />
);

const messageContentVariants = cva(
  "is-user:dark flex flex-col gap-2 overflow-x-auto rounded-lg text-sm",
  {
    variants: {
      variant: {
        // User turns keep a filled bubble; assistant turns render flat on the
        // page background. Padding is user-only so the assistant text edge is
        // the visible edge — the wrapper's mb-4 alone must produce the 16px
        // rhythm (see components/chat/CLAUDE.md). pl-2 aligns assistant prose
        // with the Reasoning block's expanded text column; the new design's
        // chat has no inset and sets the prose type itself, through the
        // `--chat-*` variables on its column.
        contained: [
          "max-w-[80%]",
          "group-[.is-user]:px-4 group-[.is-user]:py-3",
          "group-[.is-user]:bg-primary group-[.is-user]:text-primary-foreground",
          "group-[.is-user]:[&_a]:text-primary-foreground group-[.is-user]:[&_a]:underline group-[.is-user]:[&_a]:underline-offset-2 group-[.is-user]:[&_a]:decoration-primary-foreground/50 group-[.is-user]:[&_a]:hover:decoration-primary-foreground",
          "group-[.is-assistant]:pl-[var(--chat-inset,0.5rem)] group-[.is-assistant]:text-foreground",
          // Reading typography for flat assistant prose: a notch larger than
          // the UI's text-sm, relaxed leading, and airier paragraph/list
          // rhythm. Without the bubble the text is the whole visual, and at
          // 14px/20px it reads cramped. Thinking blocks stay text-sm muted so
          // the hierarchy (thinking subordinate to answer) survives.
          "group-[.is-assistant]:text-[length:var(--chat-prose,0.9375rem)] group-[.is-assistant]:leading-[var(--chat-prose-leading,1.625)]",
          "group-[.is-assistant]:[&_p]:my-3 group-[.is-assistant]:[&_ul]:my-3 group-[.is-assistant]:[&_ol]:my-3",
        ],
      },
    },
    defaultVariants: {
      variant: "contained",
    },
  },
);

export type MessageContentProps = HTMLAttributes<HTMLDivElement> &
  VariantProps<typeof messageContentVariants>;

export const MessageContent = ({
  children,
  className,
  variant,
  ...props
}: MessageContentProps) => (
  <div
    className={cn(messageContentVariants({ variant, className }))}
    {...props}
  >
    {children}
  </div>
);
