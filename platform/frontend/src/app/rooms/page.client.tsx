"use client";

import { DoorOpen, Plus } from "lucide-react";
import { useState } from "react";
import { CopyableCode } from "@/components/copyable-code";
import { EmptyState } from "@/components/empty-state";
import { LoadingState } from "@/components/loading";
import { PageLayout } from "@/components/page-layout";
import { QueryLoadError } from "@/components/query-load-error";
import { Button } from "@/components/ui/button";
import { readDocumentBoot } from "@/lib/document-boot";
import { useAppName } from "@/lib/hooks/use-app-name";
import { notFound } from "@/lib/navigation";
import { RoomCard } from "./_parts/room-card";
import { RoomCreateDialog } from "./_parts/room-create-dialog";
import { RoomMessagesDialog } from "./_parts/room-messages-dialog";
import { RoomWaitingList } from "./_parts/room-waiting-list";
import { useRoomMembership, useRooms } from "./_parts/rooms.query";

export default function RoomsPage() {
  // Off unless the deployment turns rooms on: the page then does not exist.
  const enabled = readDocumentBoot().env.roomsEnabled === true;
  const rooms = useRooms({ enabled });
  const membership = useRoomMembership({ enabled });
  const [createOpen, setCreateOpen] = useState(false);
  // The room whose messages are shown, and the message to show first.
  const [opened, setOpened] = useState<{
    roomId: string;
    seq: number | null;
  } | null>(null);
  const appName = useAppName();

  if (!enabled) notFound();

  const createButton = (
    <Button size="sm" onClick={() => setCreateOpen(true)}>
      <Plus className="h-4 w-4" />
      <span>New room</span>
    </Button>
  );

  const joined = membership.data?.rooms ?? [];
  const openedRoom = opened
    ? joined.find((room) => room.id === opened.roomId)
    : undefined;

  return (
    <PageLayout
      title="Rooms"
      description={`Feeds of messages and files that the coding sessions of several people share. ${appName} keeps the rooms and their messages; the conversation itself is read and written here, and in the sessions.`}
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
          <RoomWaitingList
            onOpen={(roomId, seq) => setOpened({ roomId, seq })}
          />
          <div className="max-w-xl space-y-1.5">
            <div className="text-xs text-muted-foreground">
              Once on each machine, connect the archestra CLI to this address.
              It asks for your API key: it reads the key from standard input, or
              from ARCHESTRA_API_KEY.
            </div>
            <CopyableCode
              value={`archestra rooms connect --url ${window.location.origin}`}
              toastMessage="Connect command copied"
            />
          </div>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {rooms.data.map((room) => (
              <RoomCard
                key={room.id}
                room={room}
                isMember={joined.some((mine) => mine.id === room.id)}
                onOpen={() => setOpened({ roomId: room.id, seq: null })}
              />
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
      <RoomMessagesDialog
        room={
          opened && openedRoom
            ? {
                id: openedRoom.id,
                name: openedRoom.name,
                topic: openedRoom.topic,
                members: openedRoom.members,
                me: membership.data?.me.userName ?? "",
                seq: opened.seq,
              }
            : null
        }
        onClose={() => setOpened(null)}
      />
    </PageLayout>
  );
}
