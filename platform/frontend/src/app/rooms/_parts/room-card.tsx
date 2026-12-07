"use client";

import { Lock } from "lucide-react";
import { CopyableCode } from "@/components/copyable-code";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { type Room, useJoinRoom, useUpdateRoom } from "./rooms.query";
import { shellArgument } from "./rooms.utils";

export function RoomCard({
  room,
  isMember,
  onOpen,
}: {
  room: Room;
  /** Whether the person is a member: only a member opens and changes it. */
  isMember: boolean;
  onOpen: () => void;
}) {
  const joinRoom = useJoinRoom();
  const updateRoom = useUpdateRoom();
  const autoJoinId = `room-auto-join-${room.id}`;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <span className="min-w-0 break-words">{room.name}</span>
          {room.private ? (
            <Badge variant="secondary">
              <Lock />
              <span>Only me</span>
            </Badge>
          ) : null}
        </CardTitle>
        {room.topic ? <CardDescription>{room.topic}</CardDescription> : null}
        {room.createdByName ? (
          <div className="text-xs text-muted-foreground">
            Made by {room.createdByName}
          </div>
        ) : null}
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="space-y-1.5">
          <div className="text-xs text-muted-foreground">
            <span>A session joins with this command.</span>
            {room.autoJoin ? (
              <span>
                {" "}
                Auto-join is on: the sessions of the room's members are asked to
                join by themselves.
              </span>
            ) : null}
          </div>
          <CopyableCode
            value={`archestra rooms join ${shellArgument(room.name)}`}
            toastMessage="Join command copied"
          />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          {isMember ? (
            <>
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
              <Button variant="outline" size="sm" onClick={onOpen}>
                Open
              </Button>
            </>
          ) : (
            <Button
              variant="outline"
              size="sm"
              className="ml-auto"
              disabled={joinRoom.isPending}
              onClick={() => joinRoom.mutate(room.inviteCode)}
            >
              Join
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
