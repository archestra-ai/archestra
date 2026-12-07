"use client";

import { DoorOpen, Plus } from "lucide-react";
import { useState } from "react";
import { EmptyState } from "@/components/empty-state";
import { LoadingState } from "@/components/loading";
import { PageLayout } from "@/components/page-layout";
import { QueryLoadError } from "@/components/query-load-error";
import { Button } from "@/components/ui/button";
import { readDocumentBoot } from "@/lib/document-boot";
import { useAppName } from "@/lib/hooks/use-app-name";
import { notFound, useRouter, useSearchParams } from "@/lib/navigation";
import { RoomCreateDialog } from "./_parts/room-create-dialog";
import { RoomFeed } from "./_parts/room-feed";
import { RoomRail, type RoomsView } from "./_parts/room-rail";
import { RoomWaitingList } from "./_parts/room-waiting-list";
import { useRoomMembership, useRooms } from "./_parts/rooms.query";

export default function RoomsPage() {
  // Off unless the deployment turns rooms on: the page then does not exist.
  const enabled = readDocumentBoot().env.roomsEnabled === true;
  const rooms = useRooms({ enabled });
  const membership = useRoomMembership({ enabled });
  const [createOpen, setCreateOpen] = useState(false);
  const searchParams = useSearchParams();
  const router = useRouter();
  const appName = useAppName();

  if (!enabled) notFound();

  // The address says what is open: a room, a message in it to show first, or
  // the waiting messages. With none of these, the first room is open.
  const open = (view: RoomsView, seq?: number) =>
    router.push(
      view === "waiting"
        ? "/rooms?view=waiting"
        : `/rooms?room=${view.roomId}${seq ? `&seq=${seq}` : ""}`,
    );
  const room =
    rooms.data?.find((room) => room.id === searchParams.get("room")) ??
    rooms.data?.[0];
  const view: RoomsView | null =
    searchParams.get("view") === "waiting"
      ? "waiting"
      : room
        ? { roomId: room.id }
        : null;
  const seq = Number(searchParams.get("seq"));
  const joined = membership.data?.rooms.find((other) => other.id === room?.id);

  return (
    <PageLayout
      title="Rooms"
      description={`Feeds of messages and files that the coding sessions of several people share. ${appName} keeps the rooms and their messages; the conversation itself is read and written here, and in the sessions.`}
      fillContent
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
        // The panel takes the height the page has left, whatever the feed
        // holds: its content is laid out over it, so a long feed scrolls
        // inside and does not make the page taller.
        <div className="relative min-h-[32rem] flex-1">
          <div className="absolute inset-0 flex flex-col overflow-hidden rounded-lg border bg-card md:flex-row">
            <RoomRail
              rooms={rooms.data}
              view={view}
              onSelect={open}
              onCreate={() => setCreateOpen(true)}
            />
            {view === "waiting" ? (
              <RoomWaitingList
                onOpen={(roomId, seq) => open({ roomId }, seq)}
              />
            ) : room && joined && membership.data ? (
              <RoomFeed
                key={`${room.id}-${seq || ""}`}
                room={room}
                members={joined.members}
                me={membership.data.me.userName}
                seq={Number.isInteger(seq) && seq > 0 ? seq : null}
              />
            ) : (
              <LoadingState label="Loading messages" />
            )}
          </div>
        </div>
      ) : (
        <EmptyState
          icon={DoorOpen}
          title="No rooms yet"
          description="Create a room. Everyone in your organization is in it, unless you make it only yours."
          action={
            <Button size="sm" onClick={() => setCreateOpen(true)}>
              <Plus className="h-4 w-4" />
              <span>New room</span>
            </Button>
          }
        />
      )}
      <RoomCreateDialog open={createOpen} onOpenChange={setCreateOpen} />
    </PageLayout>
  );
}
