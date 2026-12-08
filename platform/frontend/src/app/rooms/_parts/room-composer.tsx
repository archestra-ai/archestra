"use client";

import { Paperclip, X } from "lucide-react";
import { type RefObject, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { formatBytes } from "@/lib/utils/format-bytes";
import {
  type RoomMessage,
  usePostRoomMessage,
  useUploadRoomFile,
} from "./rooms.query";
import { askedRoomMember, roomMessageSender } from "./rooms.utils";

/** The box a message to the room is written in, with its files. */
export function RoomComposer({
  roomId,
  members,
  me,
  inputRef,
  replyTo,
  onReplyToChange,
  onSent,
}: {
  roomId: string;
  /** The names of the room's members. */
  members: string[];
  /** The person's own name. */
  me: string;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  /** The message the next one replies to. */
  replyTo: RoomMessage | null;
  onReplyToChange: (message: RoomMessage | null) => void;
  onSent: () => void;
}) {
  const postMessage = usePostRoomMessage(roomId);
  const uploadFile = useUploadRoomFile(roomId);
  const [text, setText] = useState("");
  const [files, setFiles] = useState<RoomMessage["files"]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const canSend =
    text.trim().length > 0 && !postMessage.isPending && !uploadFile.isPending;

  const send = () => {
    if (!canSend) return;
    const askEmail = askedRoomMember({ body: text, members, me, replyTo });
    postMessage.mutate(
      {
        body: text,
        ...(replyTo ? { replyToSeq: replyTo.seq } : {}),
        ...(files.length > 0 ? { fileIds: files.map((file) => file.id) } : {}),
        ...(askEmail ? { askEmail } : {}),
      },
      {
        onSuccess: () => {
          setText("");
          setFiles([]);
          onReplyToChange(null);
          onSent();
        },
      },
    );
  };

  const attach = async (chosen: File[]) => {
    for (const file of chosen.slice(0, MESSAGE_MAX_FILES - files.length)) {
      // A file that fails is reported by the upload and left out.
      const uploaded = await uploadFile.mutateAsync(file).catch(() => null);
      if (uploaded) setFiles((current) => [...current, uploaded]);
    }
  };

  return (
    <form
      className="mx-4 mb-4 rounded-lg border focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50"
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
    >
      {replyTo ? (
        <div className="flex items-center gap-2 px-3 pt-2 text-xs text-muted-foreground">
          <span className="min-w-0 truncate">
            {`Reply in the thread of #${replyTo.replyToSeq ?? replyTo.seq}, to ${roomMessageSender(replyTo)}`}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Cancel reply"
            onClick={() => onReplyToChange(null)}
          >
            <X />
          </Button>
        </div>
      ) : null}
      <Textarea
        ref={inputRef}
        aria-label="Message"
        placeholder="Write a message. Mention a member as @Name to ask them."
        className="max-h-40 min-h-16 resize-none border-0 shadow-none focus-visible:ring-0 dark:bg-transparent"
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
      {files.length > 0 ? (
        <ul className="flex flex-wrap gap-1.5 px-3 pb-2 text-xs">
          {files.map((file) => (
            <li
              key={file.id}
              className="flex items-center gap-1.5 rounded-md bg-muted py-0.5 pr-0.5 pl-2"
            >
              <span className="max-w-48 truncate">{file.name}</span>
              <span className="text-muted-foreground">
                {formatBytes(file.size)}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={`Remove ${file.name}`}
                onClick={() =>
                  setFiles((current) =>
                    current.filter((kept) => kept.id !== file.id),
                  )
                }
              >
                <X />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex items-center gap-3 px-2 pb-2">
        <Input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          aria-label="Files to attach"
          onChange={(event) => {
            const chosen = [...(event.target.files ?? [])];
            // Emptied, so the same file can be chosen again.
            event.target.value = "";
            void attach(chosen);
          }}
        />
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Attach files"
              disabled={
                uploadFile.isPending || files.length >= MESSAGE_MAX_FILES
              }
              onClick={() => fileInputRef.current?.click()}
            >
              <Paperclip />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Attach files</TooltipContent>
        </Tooltip>
        {uploadFile.isPending ? (
          <span className="text-xs text-muted-foreground">Uploading…</span>
        ) : null}
        <span className="ml-auto text-xs text-muted-foreground max-sm:hidden">
          Enter to send · Shift+Enter for a new line
        </span>
        <Button
          type="submit"
          size="sm"
          className="max-sm:ml-auto"
          disabled={!canSend}
        >
          {postMessage.isPending ? "Sending…" : "Send"}
        </Button>
      </div>
    </form>
  );
}

/** The longest message the server takes. */
const MESSAGE_MAX_LENGTH = 100_000;

/** The most files the server takes on one message. */
const MESSAGE_MAX_FILES = 20;
