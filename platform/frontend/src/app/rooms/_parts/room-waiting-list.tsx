"use client";

import { AlertTriangle } from "lucide-react";
import { LoadingState } from "@/components/loading";
import { Button } from "@/components/ui/button";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { formatDate } from "@/lib/utils/date-time";
import { useCloseRoomAsk, useRoomsWaiting } from "./rooms.query";
import { roomMessageSender } from "./rooms.utils";

/**
 * The messages that mention the person or reply to them, and that they have
 * not answered, across their rooms.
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
      <div className="min-w-0 flex-1 p-4">
        <InlineNotice variant="error">
          <AlertTriangle />
          <span className="font-medium">
            Couldn't load the messages waiting for you
          </span>
          <InlineNoticeText>
            It is tried again in a few seconds.
          </InlineNoticeText>
        </InlineNotice>
      </div>
    );
  }

  return (
    <section
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      aria-labelledby="rooms-waiting-title"
    >
      <h2
        id="rooms-waiting-title"
        className="border-b px-4 py-3 text-sm font-semibold"
      >
        Waiting for you
      </h2>
      {waiting.isPending ? (
        <LoadingState label="Loading messages" />
      ) : waiting.data.length === 0 ? (
        <p className="m-auto px-4 text-center text-sm text-muted-foreground">
          Nothing is waiting for you. A message that mentions you or replies to
          you is listed here until you answer it.
        </p>
      ) : null}
      <ul className="min-h-0 divide-y overflow-y-auto empty:hidden">
        {(waiting.data ?? []).map((message) => (
          <li
            key={`${message.roomId}-${message.seq}`}
            className="flex items-start gap-3 px-4 py-2"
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
