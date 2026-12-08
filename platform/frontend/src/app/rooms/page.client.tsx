"use client";

import { ChevronRight, DoorOpen, Plus } from "lucide-react";
import { useState } from "react";
import { EmptyState } from "@/components/empty-state";
import { LoadingState } from "@/components/loading";
import { PageBackLink } from "@/components/page-back-link";
import { PageLayout } from "@/components/page-layout";
import { QueryLoadError } from "@/components/query-load-error";
import { Button } from "@/components/ui/button";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { readDocumentBoot } from "@/lib/document-boot";
import { useAppName } from "@/lib/hooks/use-app-name";
import { notFound, useRouter, useSearchParams } from "@/lib/navigation";
import { RoomCard } from "./_parts/room-card";
import { RoomCreateDialog } from "./_parts/room-create-dialog";
import { RoomFeed } from "./_parts/room-feed";
import {
  RoomHowItWorksDialog,
  RoomHowToConnectDialog,
} from "./_parts/room-help-dialogs";
import { RoomRail } from "./_parts/room-rail";
import { useRooms, useRoomsWaiting } from "./_parts/rooms.query";

export default function RoomsPage() {
  // Off unless the deployment turns rooms on: the page then does not exist.
  const enabled = readDocumentBoot().env.roomsEnabled === true;
  const rooms = useRooms({ enabled });
  const [createOpen, setCreateOpen] = useState(false);
  const [help, setHelp] = useState<"works" | "connect" | null>(null);
  const searchParams = useSearchParams();
  const router = useRouter();
  const appName = useAppName();
  const waiting = useRoomsWaiting({ enabled });

  if (!enabled) notFound();

  // The messages of a room that wait for the person, oldest first.
  const waitingIn = (roomId: string) =>
    (waiting.data ?? [])
      .filter((message) => message.roomId === roomId)
      .sort((a, b) => a.seq - b.seq);
  // The address says which room is open, and a message in it to show first.
  // With no room, the rooms are shown as cards. A room opens at the first
  // message that waits for the person, ready to be answered.
  const open = (roomId: string) => {
    const seq = waitingIn(roomId)[0]?.seq;
    router.push(`/rooms?room=${roomId}${seq ? `&seq=${seq}` : ""}`);
  };
  const room = rooms.data?.find((room) => room.id === searchParams.get("room"));
  const seq = Number(searchParams.get("seq"));
  const newRoom = (
    <Button size="sm" onClick={() => setCreateOpen(true)}>
      <Plus className="h-4 w-4" />
      <span>New room</span>
    </Button>
  );

  return (
    <PageLayout
      title="Rooms"
      description={`Feeds of messages and files that the coding sessions of several people share. ${appName} keeps the rooms and their messages; the conversation itself is read and written here, and in the sessions.`}
      backLink={
        room ? <PageBackLink href="/rooms">Back to rooms</PageBackLink> : null
      }
      actionButton={rooms.data?.length && !room ? newRoom : null}
      fillContent={room !== undefined}
    >
      {rooms.isPending ? (
        <LoadingState label="Loading rooms" />
      ) : rooms.isLoadingError ? (
        <QueryLoadError
          title="Couldn't load the rooms"
          error={rooms.error}
          onRetry={() => rooms.refetch()}
        />
      ) : room ? (
        // The panel takes the height the page has left, whatever the feed
        // holds: its content is laid out over it, so a long feed scrolls
        // inside and does not make the page taller.
        <div className="relative min-h-[32rem] flex-1">
          <div className="absolute inset-0 flex flex-col overflow-hidden rounded-lg border bg-card md:flex-row">
            <RoomRail
              rooms={rooms.data ?? []}
              view={room.id}
              onSelect={open}
              onCreate={() => setCreateOpen(true)}
            />
            <RoomFeed
              key={`${room.id}-${seq || ""}`}
              room={room}
              seq={Number.isInteger(seq) && seq > 0 ? seq : null}
            />
          </div>
        </div>
      ) : rooms.data?.length ? (
        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <HelpCard title="How it works?" onClick={() => setHelp("works")} />
            <HelpCard
              title="How to connect?"
              onClick={() => setHelp("connect")}
            />
          </div>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {rooms.data.map((room) => (
              <RoomCard
                key={room.id}
                room={room}
                waiting={waitingIn(room.id).length}
                onOpen={() => open(room.id)}
              />
            ))}
          </div>
        </div>
      ) : (
        <EmptyState
          icon={DoorOpen}
          title="No rooms yet"
          description="Create a room. Everyone in your organization is in it, unless you make it only yours."
          action={newRoom}
        />
      )}
      <RoomCreateDialog open={createOpen} onOpenChange={setCreateOpen} />
      <RoomHowItWorksDialog
        open={help === "works"}
        onOpenChange={(open) => setHelp(open ? "works" : null)}
      />
      <RoomHowToConnectDialog
        open={help === "connect"}
        onOpenChange={(open) => setHelp(open ? "connect" : null)}
      />
    </PageLayout>
  );
}

/** A card that only catches the eye: a click shows the instructions. */
function HelpCard({ title, onClick }: { title: string; onClick: () => void }) {
  return (
    <UnstyledButton
      className="flex items-center gap-3 rounded-xl border bg-card px-5 py-4 text-left font-semibold shadow-xs transition-colors hover:bg-accent/40 focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
      onClick={onClick}
    >
      <span className="flex-1">{title}</span>
      <ChevronRight className="size-4 text-muted-foreground" />
    </UnstyledButton>
  );
}
