import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";

/** Continues a finished run that has no terminal to type into. */
export function AgentRunFollowUp({
  isPending,
  onSend,
}: {
  isPending: boolean;
  /** Sends the message and calls `onSent` once a new turn has started. */
  onSend: (message: string, onSent: () => void) => void;
}) {
  const [text, setText] = useState("");
  const message = text.trim();
  const send = () => {
    if (message && !isPending) onSend(message, () => setText(""));
  };
  return (
    <form
      className="flex shrink-0 items-end gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
    >
      <Textarea
        aria-label="Follow-up message"
        placeholder="Write a follow-up…"
        rows={2}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey))
            return;
          event.preventDefault();
          send();
        }}
      />
      <Button type="submit" disabled={!message || isPending}>
        <span>{isPending ? "Sending…" : "Send"}</span>
      </Button>
    </form>
  );
}
