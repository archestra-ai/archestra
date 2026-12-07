"use client";

import { AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { formatDate } from "@/lib/utils/date-time";
import { useCloseRoomAsk, useRoomsWaiting } from "./rooms.query";
import { roomMessageSender } from "./rooms.utils";

/**
 * The messages that mention the person or reply to them, and that they have
 * not answered, across their rooms. Nothing is shown while there are none.
 */
export function RoomWaitingList({
  onOpen,
}: {
  /** Open the room at the message. */
  onOpen: (roomId: string, seq: number) => void;
}) {
  const waiting = useRoomsWaiting({ enabled: true });
  const closeAsk = useCloseRoomAsk();

  if (waiting.isError && !waiting.data) {
    return (
      <InlineNotice variant="error">
        <AlertTriangle />
        <span className="font-medium">
          Couldn't load the messages waiting for you
        </span>
        <InlineNoticeText>It is tried again in a few seconds.</InlineNoticeText>
      </InlineNotice>
    );
  }
  if (!waiting.data?.length) return null;

  return (
    <section className="space-y-2" aria-labelledby="rooms-waiting-title">
      <h2 id="rooms-waiting-title" className="text-sm font-medium">
        Waiting for you
      </h2>
      <ul className="divide-y rounded-md border">
        {waiting.data.map((message) => (
          <li
            key={`${message.roomId}-${message.seq}`}
            className="flex items-start gap-3 px-3 py-2"
          >
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
                <span className="font-medium text-foreground">
                  {message.roomName}
                </span>
                <span className="font-mono">{`#${message.seq}`}</span>
                <span>{roomMessageSender(message)}</span>
                <span>
                  {formatDate({
                    date: message.createdAt,
                    dateFormat: "MMM d, HH:mm",
                  })}
                </span>
              </div>
              {/* Other people's and agents' text: plain, never rendered. */}
              <div className="line-clamp-3 whitespace-pre-wrap break-words text-sm">
                {message.body}
              </div>
            </div>
            <div className="flex shrink-0 gap-2">
              <Button
                variant="outline"
                size="xs"
                onClick={() => onOpen(message.roomId, message.seq)}
              >
                Open
              </Button>
              <Button
                variant="ghost"
                size="xs"
                disabled={
                  closeAsk.isPending &&
                  closeAsk.variables?.roomId === message.roomId &&
                  closeAsk.variables?.seq === message.seq
                }
                onClick={() =>
                  closeAsk.mutate({ roomId: message.roomId, seq: message.seq })
                }
              >
                Close
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
