"use client";

import { Lock, MoreHorizontal } from "lucide-react";
import { useState } from "react";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { RoomEditDialog } from "./room-edit-dialog";
import { RoomSeatDialog } from "./room-seat-dialog";
import { type Room, useDeleteRoom } from "./rooms.query";

/**
 * A room on the Rooms page: its name, how many of its messages wait for the
 * person, and what it is for. A click anywhere on it opens the room.
 */
export function RoomCard({
  room,
  waiting,
  onOpen,
}: {
  room: Room;
  /** How many messages of this room wait for the person. */
  waiting: number;
  onOpen: () => void;
}) {
  const [dialog, setDialog] = useState<"edit" | "seat" | "delete" | null>(null);
  const deleteRoom = useDeleteRoom();
  const close = (open: boolean) => {
    if (!open) setDialog(null);
  };

  return (
    <>
      <Card className="relative h-full gap-2 p-5 transition-colors hover:bg-accent/40">
        <div className="flex min-h-7 items-center gap-2">
          {/* The button covers the card, so the whole card opens the room. */}
          <UnstyledButton
            className="min-w-0 break-words text-left font-semibold after:absolute after:inset-0 after:rounded-xl focus-visible:outline-none focus-visible:after:ring-[3px] focus-visible:after:ring-ring/50"
            onClick={onOpen}
          >
            {room.name}
          </UnstyledButton>
          {room.private ? (
            <Badge variant="secondary">
              <Lock />
              <span>Only me</span>
            </Badge>
          ) : null}
          {waiting > 0 ? (
            <Badge aria-label={`${waiting} waiting for you`}>{waiting}</Badge>
          ) : null}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                className="relative z-10 ml-auto shrink-0"
                aria-label={`Actions for ${room.name}`}
              >
                <MoreHorizontal />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => setDialog("edit")}>
                Edit
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setDialog("seat")}>
                Seat a session
              </DropdownMenuItem>
              {room.mine ? (
                <DropdownMenuItem
                  variant="destructive"
                  onSelect={() => setDialog("delete")}
                >
                  Delete
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        {room.topic ? (
          <p className="break-words text-foreground/80">{room.topic}</p>
        ) : null}
      </Card>
      <RoomEditDialog
        room={room}
        open={dialog === "edit"}
        onOpenChange={close}
      />
      <RoomSeatDialog
        room={room}
        open={dialog === "seat"}
        onOpenChange={close}
      />
      <DeleteConfirmDialog
        open={dialog === "delete"}
        onOpenChange={close}
        title={`Delete room "${room.name}"?`}
        description="The room, its messages and its files are deleted for everyone. Sessions that joined it get nothing more from it. This cannot be undone."
        confirmLabel="Delete room"
        isPending={deleteRoom.isPending}
        onConfirm={async () => {
          await deleteRoom.mutateAsync(room.id);
          setDialog(null);
        }}
      />
    </>
  );
}
