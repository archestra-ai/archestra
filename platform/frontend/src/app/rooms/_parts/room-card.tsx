"use client";

import { Lock } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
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
import { copyToClipboard } from "@/lib/clipboard";
import { useAppName } from "@/lib/hooks/use-app-name";
import { RoomSetupDialog } from "./room-setup-dialog";
import type { Room } from "./rooms.query";
import { roomSetupPrompt, shellArgument } from "./rooms.utils";

export function RoomCard({ room, onOpen }: { room: Room; onOpen: () => void }) {
  const appName = useAppName();
  // The prompt is made on the click, and is null while the dialog is closed.
  const [setup, setSetup] = useState<{
    prompt: string;
    copied: boolean;
  } | null>(null);

  const setUp = async () => {
    const prompt = roomSetupPrompt({
      appName,
      origin: window.location.origin,
      roomName: room.name,
    });
    let copied = true;
    try {
      await copyToClipboard(prompt);
      toast.success("Setup prompt copied");
    } catch {
      copied = false;
    }
    setSetup({ prompt, copied });
  };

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
        <div className="flex justify-end gap-2">
          <Button variant="outline" size="sm" onClick={setUp}>
            Set up once
          </Button>
          <Button variant="outline" size="sm" onClick={onOpen}>
            Open
          </Button>
        </div>
      </CardContent>
      <RoomSetupDialog
        prompt={setup?.prompt ?? null}
        copied={setup?.copied ?? false}
        onClose={() => setSetup(null)}
      />
    </Card>
  );
}
