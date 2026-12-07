"use client";

import { Paperclip, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { LoadingState } from "@/components/loading";
import { QueryLoadError } from "@/components/query-load-error";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { formatDate } from "@/lib/utils/date-time";
import { formatBytes } from "@/lib/utils/format-bytes";
import { cn } from "@/lib/utils/tailwind";
import {
  type RoomMessage,
  roomFileUrl,
  useEarlierRoomMessages,
  usePostRoomMessage,
  useRoomMessages,
} from "./rooms.query";
import { askedRoomMember, roomMessageSender, roomThreads } from "./rooms.utils";

/** The room whose messages are read and written, and where to start. */
type OpenRoom = {
  id: string;
  name: string;
  topic: string;
  /** The names of the room's members. */
  members: string[];
  /** The person's own name. */
  me: string;
  /** A message to show first, instead of the last one. */
  seq: number | null;
};

export function RoomMessagesDialog({
  room,
  onClose,
}: {
  room: OpenRoom | null;
  onClose: () => void;
}) {
  return (
    <Dialog open={room !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="h-[90dvh] sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{room?.name}</DialogTitle>
          <DialogDescription className={room?.topic ? undefined : "sr-only"}>
            {room?.topic || "The room's messages"}
          </DialogDescription>
        </DialogHeader>
        {room ? (
          <RoomFeed key={`${room.id}-${room.seq ?? ""}`} room={room} />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function RoomFeed({ room }: { room: OpenRoom }) {
  const feed = useRoomMessages({ roomId: room.id, from: room.seq });
  const earlier = useEarlierRoomMessages(room.id);
  const postMessage = usePostRoomMessage(room.id);
  const [text, setText] = useState("");
  const [replyTo, setReplyTo] = useState<RoomMessage | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // Follow new messages only while the reader is at the end of the feed.
  const atEndRef = useRef(room.seq === null);
  const shownRef = useRef(false);

  const messages = feed.data?.messages ?? [];
  const firstSeq = messages[0]?.seq;
  const lastSeq = messages.at(-1)?.seq;
  const hasEarlier = firstSeq !== undefined && firstSeq > 1;
  const wanted =
    room.seq !== null && firstSeq !== undefined && room.seq < firstSeq
      ? room.seq
      : null;

  // A feed read before may not reach back to the message asked for.
  const loadEarlier = earlier.mutate;
  useEffect(() => {
    if (wanted !== null && firstSeq !== undefined) {
      loadEarlier({ before: firstSeq, from: wanted });
    }
  }, [wanted, firstSeq, loadEarlier]);

  // Runs when the feed grows at either end.
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || lastSeq === undefined) return;
    if (room.seq !== null && !shownRef.current) {
      const target = scroller.querySelector(`[data-seq="${room.seq}"]`);
      if (!target) return;
      shownRef.current = true;
      target.scrollIntoView({ block: "center" });
      return;
    }
    if (atEndRef.current) scroller.scrollTop = scroller.scrollHeight;
  }, [lastSeq, firstSeq, room.seq]);

  const send = () => {
    if (!text.trim() || postMessage.isPending) return;
    const askEmail = askedRoomMember({
      body: text,
      members: room.members,
      me: room.me,
      replyTo,
    });
    postMessage.mutate(
      {
        body: text,
        ...(replyTo ? { replyToSeq: replyTo.seq } : {}),
        ...(askEmail ? { askEmail } : {}),
      },
      {
        onSuccess: () => {
          setText("");
          setReplyTo(null);
          atEndRef.current = true;
        },
      },
    );
  };

  return (
    <>
      <DialogBody
        ref={scrollRef}
        className="space-y-1"
        onScroll={(event) => {
          const el = event.currentTarget;
          atEndRef.current =
            el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        {feed.isPending ? (
          <LoadingState label="Loading messages" />
        ) : feed.isLoadingError ? (
          <QueryLoadError
            title="Couldn't load the messages"
            error={feed.error}
            onRetry={() => feed.refetch()}
          />
        ) : messages.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">
            No messages yet.
          </p>
        ) : (
          <>
            {hasEarlier ? (
              <div className="flex justify-center pb-2">
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={earlier.isPending}
                  onClick={() => {
                    atEndRef.current = false;
                    earlier.mutate({ before: firstSeq });
                  }}
                >
                  Show earlier messages
                </Button>
              </div>
            ) : null}
            {roomThreads(messages).map((thread) => {
              const item = (message: RoomMessage) => (
                <RoomMessageItem
                  key={message.seq}
                  roomId={room.id}
                  message={message}
                  highlighted={message.seq === room.seq}
                  onReply={() => {
                    setReplyTo(message);
                    inputRef.current?.focus();
                  }}
                />
              );
              return (
                <div key={thread.start}>
                  {thread.first ? (
                    item(thread.first)
                  ) : (
                    <p className="px-2 py-1.5 text-xs text-muted-foreground">
                      {`Replies to #${thread.start}`}
                    </p>
                  )}
                  {thread.replies.length > 0 ? (
                    <div className="ml-4 border-l pl-2">
                      {thread.replies.map(item)}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </>
        )}
      </DialogBody>
      <form
        className="space-y-2 border-t px-4 py-3"
        onSubmit={(event) => {
          event.preventDefault();
          send();
        }}
      >
        {replyTo ? (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span className="min-w-0 truncate">
              {`Reply in the thread of #${replyTo.replyToSeq ?? replyTo.seq}, to ${roomMessageSender(replyTo)}`}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="Cancel reply"
              onClick={() => setReplyTo(null)}
            >
              <X />
            </Button>
          </div>
        ) : null}
        <div className="flex items-end gap-2">
          <Textarea
            ref={inputRef}
            aria-label="Message"
            placeholder="Write a message. Mention a member as @Name to ask them."
            className="max-h-40 min-h-9"
            maxLength={MESSAGE_MAX_LENGTH}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                send();
              }
            }}
          />
          <Button
            type="submit"
            disabled={!text.trim() || postMessage.isPending}
          >
            {postMessage.isPending ? "Sending…" : "Send"}
          </Button>
        </div>
      </form>
    </>
  );
}

function RoomMessageItem({
  roomId,
  message,
  highlighted,
  onReply,
}: {
  roomId: string;
  message: RoomMessage;
  highlighted: boolean;
  onReply: () => void;
}) {
  return (
    <div
      data-seq={message.seq}
      className={cn("rounded-md px-2 py-1.5", highlighted && "bg-muted")}
    >
      <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
        <span className="font-mono">{`#${message.seq}`}</span>
        <span className="font-medium text-foreground">
          {roomMessageSender(message)}
        </span>
        <span>
          {formatDate({ date: message.createdAt, dateFormat: "MMM d, HH:mm" })}
        </span>
        <Button variant="ghost" size="xs" className="ml-auto" onClick={onReply}>
          Reply
        </Button>
      </div>
      {/* Other people's and agents' text: plain, never HTML or markdown. */}
      <div className="whitespace-pre-wrap break-words text-sm">
        {message.body}
      </div>
      {message.files.length > 0 ? (
        <ul className="mt-1 space-y-0.5 text-xs">
          {message.files.map((file) => (
            <li key={file.id} className="flex items-center gap-1.5">
              <Paperclip className="size-3 shrink-0 text-muted-foreground" />
              <a
                href={roomFileUrl(roomId, file.id)}
                download={file.name}
                className="min-w-0 break-all underline underline-offset-2"
              >
                {file.name}
              </a>
              <span className="shrink-0 text-muted-foreground">
                {formatBytes(file.size)}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** The longest message the server takes. */
const MESSAGE_MAX_LENGTH = 100_000;
