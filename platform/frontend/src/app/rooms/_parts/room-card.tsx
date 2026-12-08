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
import type { Room } from "./rooms.query";
import { shellArgument } from "./rooms.utils";

export function RoomCard({ room, onOpen }: { room: Room; onOpen: () => void }) {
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
            A session joins with this command.
          </div>
          <CopyableCode
            value={`archestra rooms join ${shellArgument(room.name)}`}
            toastMessage="Join command copied"
          />
        </div>
        <div className="flex justify-end">
          <Button variant="outline" size="sm" onClick={onOpen}>
            Open
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
