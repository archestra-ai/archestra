"use client";

import { Hash, Inbox, Lock, Plus, Terminal } from "lucide-react";
import { CopyableCode } from "@/components/copyable-code";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { type Room, useRoomsWaiting } from "./rooms.query";

/** What the page shows beside the rail: a room, or the waiting messages. */
export type RoomsView = { roomId: string } | "waiting";

/**
 * The list the person picks from: the messages waiting for them, then their
 * rooms.
 */
export function RoomRail({
  rooms,
  view,
  onSelect,
  onCreate,
}: {
  rooms: Room[];
  view: RoomsView | null;
  onSelect: (view: RoomsView) => void;
  onCreate: () => void;
}) {
  const waiting = useRoomsWaiting({ enabled: true });
  const waitingCount = waiting.data?.length ?? 0;

  return (
    <nav
      aria-label="Rooms"
      className="flex shrink-0 flex-col border-b max-md:max-h-56 md:w-60 md:border-r md:border-b-0"
    >
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-2">
        <Button
          variant={view === "waiting" ? "secondary" : "ghost"}
          size="sm"
          className="w-full justify-start"
          aria-current={view === "waiting" ? "page" : undefined}
          onClick={() => onSelect("waiting")}
        >
          <Inbox />
          <span>Waiting for you</span>
          {waitingCount > 0 ? (
            <Badge variant="secondary" className="ml-auto">
              {waitingCount}
            </Badge>
          ) : null}
        </Button>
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
            const selected =
              view !== null && view !== "waiting" && view.roomId === room.id;
            return (
              <Button
                key={room.id}
                variant={selected ? "secondary" : "ghost"}
                size="sm"
                className="w-full justify-start"
                aria-current={selected ? "page" : undefined}
                onClick={() => onSelect({ roomId: room.id })}
              >
                <Hash className="text-muted-foreground" />
                <span className="min-w-0 truncate">{room.name}</span>
                {room.private ? (
                  <Lock className="ml-auto text-muted-foreground" />
                ) : null}
              </Button>
            );
          })}
        </div>
      </div>
      <div className="border-t p-2">
        <Popover>
          <PopoverTrigger asChild>
            <Button variant="ghost" size="sm" className="w-full justify-start">
              <Terminal />
              <span>Connect the CLI</span>
            </Button>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-96 space-y-1.5">
            <div className="text-xs text-muted-foreground">
              Once on each machine, connect the archestra CLI to this address.
              It asks for your API key: it reads the key from standard input, or
              from ARCHESTRA_API_KEY.
            </div>
            <CopyableCode
              value={`archestra rooms connect --url ${window.location.origin}`}
              toastMessage="Connect command copied"
            />
          </PopoverContent>
        </Popover>
      </div>
    </nav>
  );
}
