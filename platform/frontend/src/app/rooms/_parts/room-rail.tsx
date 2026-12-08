"use client";

import { Hash, Lock, Plus } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { RoomConnectPopover } from "./room-connect-popover";
import { type Room, useRoomsWaiting } from "./rooms.query";

/**
 * The rooms the person picks from, each with how many of its messages wait
 * for them.
 */
export function RoomRail({
  rooms,
  view,
  onSelect,
  onCreate,
}: {
  rooms: Room[];
  /** The id of the open room. */
  view: string;
  onSelect: (roomId: string) => void;
  onCreate: () => void;
}) {
  const waiting = useRoomsWaiting({ enabled: true });

  return (
    <nav
      aria-label="Rooms"
      className="flex shrink-0 flex-col border-b max-md:max-h-56 md:w-60 md:border-r md:border-b-0"
    >
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-2">
        <div className="space-y-1">
          <div className="flex items-center justify-between pl-2.5 text-sm text-muted-foreground">
            <span>Rooms</span>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="New room"
              onClick={onCreate}
            >
              <Plus />
            </Button>
          </div>
          {rooms.map((room) => {
            const selected = view === room.id;
            const count = (waiting.data ?? []).filter(
              (message) => message.roomId === room.id,
            ).length;
            return (
              <Button
                key={room.id}
                variant={selected ? "secondary" : "ghost"}
                size="sm"
                className="w-full justify-start"
                aria-current={selected ? "page" : undefined}
                onClick={() => onSelect(room.id)}
              >
                <Hash className="text-muted-foreground" />
                <span className="min-w-0 truncate">{room.name}</span>
                <span className="ml-auto flex items-center gap-1.5">
                  {count > 0 ? (
                    <Badge aria-label={`${count} waiting for you`}>
                      {count}
                    </Badge>
                  ) : null}
                  {room.private ? (
                    <Lock className="text-muted-foreground" />
                  ) : null}
                </span>
              </Button>
            );
          })}
        </div>
      </div>
      <div className="border-t p-2">
        <RoomConnectPopover variant="ghost" className="w-full justify-start" />
      </div>
    </nav>
  );
}
