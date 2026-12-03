"use client";

import { DoorOpen, Plus } from "lucide-react";
import { useState } from "react";
import { CopyableCode } from "@/components/copyable-code";
import { EmptyState } from "@/components/empty-state";
import { LoadingState } from "@/components/loading";
import { PageLayout } from "@/components/page-layout";
import { QueryLoadError } from "@/components/query-load-error";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { readDocumentBoot } from "@/lib/document-boot";
import { notFound } from "@/lib/navigation";
import { RoomCreateDialog } from "./_parts/room-create-dialog";
import { type Room, useRooms } from "./_parts/rooms.query";

export default function RoomsPage() {
  // Off unless the deployment turns rooms on: the page then does not exist.
  const enabled = readDocumentBoot().env.roomsEnabled === true;
  const rooms = useRooms({ enabled });
  const [createOpen, setCreateOpen] = useState(false);

  if (!enabled) notFound();

  const createButton = (
    <Button size="sm" onClick={() => setCreateOpen(true)}>
      <Plus className="h-4 w-4" />
      <span>New room</span>
    </Button>
  );

  return (
    <PageLayout
      title="Rooms"
      description="Feeds of messages and files that the coding sessions of several people share. A session joins a room with the line on its card."
      actionButton={createButton}
    >
      {rooms.isPending ? (
        <LoadingState label="Loading rooms" />
      ) : rooms.isLoadingError ? (
        <QueryLoadError
          title="Couldn't load the rooms"
          error={rooms.error}
          onRetry={() => rooms.refetch()}
        />
      ) : rooms.data?.length ? (
        <div className="space-y-4">
          <div className="max-w-xl space-y-1.5">
            <div className="text-xs text-muted-foreground">
              Once on each machine, connect psylocibin to this address. It asks
              for your API key.
            </div>
            <CopyableCode
              value={`psylocibin room connect ${window.location.origin}`}
              toastMessage="Connect command copied"
            />
          </div>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {rooms.data.map((room) => (
              <RoomCard key={room.id} room={room} />
            ))}
          </div>
        </div>
      ) : (
        <EmptyState
          icon={DoorOpen}
          title="No rooms yet"
          description="Create a room, then give its join line to the sessions that should share it."
          action={createButton}
        />
      )}
      <RoomCreateDialog open={createOpen} onOpenChange={setCreateOpen} />
    </PageLayout>
  );
}

function RoomCard({ room }: { room: Room }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{room.name}</CardTitle>
        {room.topic ? <CardDescription>{room.topic}</CardDescription> : null}
      </CardHeader>
      <CardContent className="space-y-1.5">
        <div className="text-xs text-muted-foreground">
          To let a session in, paste this line into it, or put it in the
          CLAUDE.md or AGENTS.md of the project
        </div>
        <CopyableCode
          value={`psylocibin room join ${room.inviteCode}`}
          toastMessage="Join line copied"
        />
      </CardContent>
    </Card>
  );
}
