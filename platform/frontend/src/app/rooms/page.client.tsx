"use client";

import { DoorOpen, Inbox, Plus } from "lucide-react";
import { useState } from "react";
import { EmptyState } from "@/components/empty-state";
import { LoadingState } from "@/components/loading";
import { PageBackLink } from "@/components/page-back-link";
import { PageLayout } from "@/components/page-layout";
import { QueryLoadError } from "@/components/query-load-error";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { readDocumentBoot } from "@/lib/document-boot";
import { useAppName } from "@/lib/hooks/use-app-name";
import { notFound, useRouter, useSearchParams } from "@/lib/navigation";
import { RoomCard } from "./_parts/room-card";
import { RoomConnectPopover } from "./_parts/room-connect-popover";
import { RoomCreateDialog } from "./_parts/room-create-dialog";
import { RoomFeed } from "./_parts/room-feed";
import { RoomRail, type RoomsView } from "./_parts/room-rail";
import { RoomWaitingList } from "./_parts/room-waiting-list";
import { useRooms, useRoomsWaiting } from "./_parts/rooms.query";

export default function RoomsPage() {
  // Off unless the deployment turns rooms on: the page then does not exist.
  const enabled = readDocumentBoot().env.roomsEnabled === true;
  const rooms = useRooms({ enabled });
  const [createOpen, setCreateOpen] = useState(false);
  const searchParams = useSearchParams();
  const router = useRouter();
  const appName = useAppName();
  const waiting = useRoomsWaiting({ enabled });
  const waitingCount = waiting.data?.length ?? 0;

  if (!enabled) notFound();

  // The address says what is open: a room, a message in it to show first, or
  // the waiting messages. With none of these, the rooms are shown as cards.
  const open = (view: RoomsView, seq?: number) =>
    router.push(
      view === "waiting"
        ? "/rooms?view=waiting"
        : `/rooms?room=${view.roomId}${seq ? `&seq=${seq}` : ""}`,
    );
  const room = rooms.data?.find((room) => room.id === searchParams.get("room"));
  const view: RoomsView | null =
    searchParams.get("view") === "waiting"
      ? "waiting"
      : room
        ? { roomId: room.id }
        : null;
  const seq = Number(searchParams.get("seq"));

  return (
    <PageLayout
      title="Rooms"
      description={`Feeds of messages and files that the coding sessions of several people share. ${appName} keeps the rooms and their messages; the conversation itself is read and written here, and in the sessions.`}
      backLink={
        view ? <PageBackLink href="/rooms">Back to rooms</PageBackLink> : null
      }
      actionButton={
        rooms.data?.length && !view ? (
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button variant="outline" size="sm" onClick={() => open("waiting")}>
              <Inbox />
              <span>Waiting for you</span>
              {waitingCount > 0 ? <Badge>{waitingCount}</Badge> : null}
            </Button>
            <RoomConnectPopover variant="outline" align="end" />
            <Button size="sm" onClick={() => setCreateOpen(true)}>
              <Plus className="h-4 w-4" />
              <span>New room</span>
            </Button>
          </div>
        ) : null
      }
      fillContent={view !== null}
    >
      {rooms.isPending ? (
        <LoadingState label="Loading rooms" />
      ) : rooms.isLoadingError ? (
        <QueryLoadError
          title="Couldn't load the rooms"
          error={rooms.error}
          onRetry={() => rooms.refetch()}
        />
      ) : rooms.data?.length && !view ? (
        <div>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {rooms.data.map((room) => (
              <RoomCard
                key={room.id}
                room={room}
                waiting={(waiting.data ?? []).filter(
                  (message) => message.roomId === room.id,
                )}
                onOpen={(seq) => open({ roomId: room.id }, seq)}
              />
            ))}
          </div>
        </div>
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
            ) : room ? (
              <RoomFeed
                key={`${room.id}-${seq || ""}`}
                room={room}
                seq={Number.isInteger(seq) && seq > 0 ? seq : null}
              />
            ) : null}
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
