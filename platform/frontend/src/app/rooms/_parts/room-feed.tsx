"use client";

import { Hash, Lock, Paperclip } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { CopyableCode } from "@/components/copyable-code";
import { LoadingState } from "@/components/loading";
import { QueryLoadError } from "@/components/query-load-error";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { formatDate } from "@/lib/utils/date-time";
import { formatBytes } from "@/lib/utils/format-bytes";
import { cn } from "@/lib/utils/tailwind";
import { RoomComposer } from "./room-composer";
import {
  type Room,
  type RoomMessage,
  roomFileUrl,
  useEarlierRoomMessages,
  useRoomMessages,
  useUpdateRoom,
} from "./rooms.query";
import {
  roomDay,
  roomMessageSender,
  roomThreads,
  shellArgument,
} from "./rooms.utils";

/** A room's header, its messages and the box to write one. */
export function RoomFeed({
  room,
  members,
  me,
  seq,
}: {
  room: Room;
  /** The names of the room's members. */
  members: string[];
  /** The person's own name. */
  me: string;
  /** A message to show first, instead of the last one. */
  seq: number | null;
}) {
  const feed = useRoomMessages({ roomId: room.id, from: seq });
  const earlier = useEarlierRoomMessages(room.id);
  const [replyTo, setReplyTo] = useState<RoomMessage | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // Follow new messages only while the reader is at the end of the feed.
  const atEndRef = useRef(seq === null);
  const shownRef = useRef(false);

  const messages = feed.data?.messages ?? [];
  const firstSeq = messages[0]?.seq;
  const lastSeq = messages.at(-1)?.seq;
  const hasEarlier = firstSeq !== undefined && firstSeq > 1;
  const wanted =
    seq !== null && firstSeq !== undefined && seq < firstSeq ? seq : null;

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
    if (seq !== null && !shownRef.current) {
      const target = scroller.querySelector(`[data-seq="${seq}"]`);
      if (!target) return;
      shownRef.current = true;
      target.scrollIntoView({ block: "center" });
      return;
    }
    if (atEndRef.current) scroller.scrollTop = scroller.scrollHeight;
  }, [lastSeq, firstSeq, seq]);

  let shownDay: string | null = null;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <RoomHeader room={room} />
      <div
        ref={scrollRef}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2 py-3"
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
          <p className="m-auto text-sm text-muted-foreground">
            No messages yet.
          </p>
        ) : (
          // A short feed sits at the bottom, above the box to write in.
          <div className="mt-auto space-y-1">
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
              // Threads are in the order of their last message, so the day
              // of that message is the one the feed is divided by.
              const last = thread.replies.at(-1) ?? thread.first;
              const day = last ? roomDay(last.createdAt) : null;
              const startsDay = day !== null && day.key !== shownDay;
              if (day) shownDay = day.key;
              const item = (message: RoomMessage) => (
                <RoomMessageItem
                  key={message.seq}
                  roomId={room.id}
                  message={message}
                  dayKey={day?.key ?? null}
                  highlighted={message.seq === seq}
                  onReply={() => {
                    setReplyTo(message);
                    inputRef.current?.focus();
                  }}
                />
              );
              return (
                <div key={thread.start}>
                  {startsDay && last ? (
                    <div className="flex items-center gap-3 px-2 py-2 text-xs text-muted-foreground">
                      <span>
                        {day.name ??
                          formatDate({
                            date: last.createdAt,
                            dateFormat: "MMM d, yyyy",
                          })}
                      </span>
                      <div className="h-px flex-1 bg-border" />
                    </div>
                  ) : null}
                  {thread.first ? (
                    item(thread.first)
                  ) : (
                    <p className="px-2 py-1.5 text-xs text-muted-foreground">
                      {`Replies to #${thread.start}`}
                    </p>
                  )}
                  {thread.replies.length > 0 ? (
                    <div className="ml-6 border-l pl-2">
                      {thread.replies.map(item)}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>
      <RoomComposer
        roomId={room.id}
        members={members}
        me={me}
        inputRef={inputRef}
        replyTo={replyTo}
        onReplyToChange={setReplyTo}
        onSent={() => {
          atEndRef.current = true;
        }}
      />
    </div>
  );
}

function RoomHeader({ room }: { room: Room }) {
  const updateRoom = useUpdateRoom();
  const autoJoinId = `room-auto-join-${room.id}`;
  const about = [
    room.topic,
    room.createdByName ? `Made by ${room.createdByName}` : "",
  ].filter(Boolean);

  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b px-4 py-3">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <Hash className="size-4 shrink-0 text-muted-foreground" />
          <h2 className="min-w-0 truncate text-sm font-semibold">
            {room.name}
          </h2>
          {room.private ? (
            <Badge variant="secondary">
              <Lock />
              <span>Only me</span>
            </Badge>
          ) : null}
        </div>
        {about.length > 0 ? (
          <p className="truncate text-xs text-muted-foreground">
            {about.join(" · ")}
          </p>
        ) : null}
      </div>
      <div className="flex items-center gap-2">
        <Switch
          id={autoJoinId}
          checked={room.autoJoin}
          disabled={updateRoom.isPending}
          onCheckedChange={(autoJoin) =>
            updateRoom.mutate({ roomId: room.id, autoJoin })
          }
        />
        <Label htmlFor={autoJoinId}>Auto-join</Label>
      </div>
      <Popover>
        <PopoverTrigger asChild>
          <Button variant="outline" size="sm">
            Join command
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-96 space-y-1.5">
          <div className="text-xs text-muted-foreground">
            <span>A session joins with this command.</span>
            {room.autoJoin ? (
              <span>
                {" "}
                Auto-join is on: coding sessions are told to join by themselves.
              </span>
            ) : null}
          </div>
          <CopyableCode
            value={`archestra rooms join ${shellArgument(room.name)}`}
            toastMessage="Join command copied"
          />
        </PopoverContent>
      </Popover>
    </div>
  );
}

function RoomMessageItem({
  roomId,
  message,
  dayKey,
  highlighted,
  onReply,
}: {
  roomId: string;
  message: RoomMessage;
  /** The day the feed shows above this message. */
  dayKey: string | null;
  highlighted: boolean;
  onReply: () => void;
}) {
  const sender = roomMessageSender(message);
  // The line above names the day; a message of another day names its own.
  const sameDay = roomDay(message.createdAt).key === dayKey;
  return (
    <div
      data-seq={message.seq}
      className={cn(
        "group flex gap-3 rounded-md px-2 py-1.5 hover:bg-muted/50",
        highlighted && "bg-muted",
      )}
    >
      <div
        aria-hidden
        className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-xs font-medium uppercase"
      >
        {message.userName.trim().charAt(0)}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="text-sm font-semibold">{sender}</span>
          <span className="text-xs text-muted-foreground">
            {formatDate({
              date: message.createdAt,
              dateFormat: sameDay ? "HH:mm" : "MMM d, HH:mm",
            })}
          </span>
          <span className="font-mono text-xs text-muted-foreground">{`#${message.seq}`}</span>
          <Button
            variant="ghost"
            size="xs"
            className="ml-auto opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
            onClick={onReply}
          >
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
    </div>
  );
}
