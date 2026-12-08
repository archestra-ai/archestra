import { archestraApiClient } from "@archestra/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { handleApiError, throwOnApiError, toApiError } from "@/lib/utils/api";
import { mergeRoomMessages } from "./rooms.utils";

// The rooms endpoints are not in the API reference, so the generated client
// has no functions or types for them.
export type Room = {
  id: string;
  name: string;
  topic: string;
  /** Coding sessions are told to join it by themselves. */
  autoJoin: boolean;
  /** Available only to the person who made it. */
  private: boolean;
  /** Who made the room; null when that person is gone. */
  createdByName: string | null;
};

/** The rooms the caller is in, and who the caller is there. */
type Membership = {
  me: { userName: string; email: string };
  rooms: (Omit<Room, "createdByName"> & { members: string[] })[];
};

export type RoomMessage = {
  seq: number;
  userName: string;
  /** The coding session that posted it; empty when the person did. */
  senderLabel: string;
  body: string;
  replyToSeq: number | null;
  files: { id: string; name: string; size: number }[];
  createdAt: string;
};

type RoomWaitingMessage = RoomMessage & {
  roomId: string;
  roomName: string;
};

/** The part of a room's feed the page has read so far, oldest first. */
type RoomFeed = { messages: RoomMessage[]; head: number };

type PostRoomMessageBody = {
  clientRequestId: string;
  senderLabel: string;
  body: string;
  replyToSeq?: number;
  fileIds?: string[];
  askEmail?: string;
};

const roomKeys = {
  all: ["rooms"] as const,
  directory: ["rooms", "directory"] as const,
  membership: ["rooms", "membership"] as const,
  waiting: ["rooms", "waiting"] as const,
  messages: (roomId: string | null) => ["rooms", "messages", roomId] as const,
};

export function roomFileUrl(roomId: string, fileId: string): string {
  return `/api/rooms/${roomId}/files/${fileId}`;
}

export function useRooms({ enabled }: { enabled: boolean }) {
  return useQuery({
    queryKey: roomKeys.directory,
    queryFn: async () => {
      const { data, error } = await archestraApiClient.get<{
        200: { rooms: Room[] };
      }>({ url: "/api/rooms/all" });
      throwOnApiError(error, { toastOnError: false });
      return data?.rooms ?? [];
    },
    enabled,
  });
}

/** The rooms the person is in, each with the names of the people in it. */
export function useRoomMembership({ enabled }: { enabled: boolean }) {
  return useQuery({
    queryKey: roomKeys.membership,
    queryFn: async () => {
      const { data, error } = await archestraApiClient.get<{
        200: Membership;
      }>({ url: "/api/rooms" });
      throwOnApiError(error);
      return data ?? null;
    },
    enabled,
  });
}

export function useCreateRoom() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (body: {
      name: string;
      topic?: string;
      autoJoin?: boolean;
      private?: boolean;
    }) => {
      const { data, error } = await archestraApiClient.post<{
        200: Omit<Room, "createdByName">;
      }>({
        url: "/api/rooms",
        body,
        headers: { "Content-Type": "application/json" },
      });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
    onSuccess: () => {
      toast.success("Room created");
      queryClient.invalidateQueries({ queryKey: roomKeys.all });
    },
  });
}

export function useUpdateRoom() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (params: { roomId: string; autoJoin: boolean }) => {
      const { data, error } = await archestraApiClient.patch<{
        200: Omit<Room, "createdByName">;
      }>({
        url: `/api/rooms/${params.roomId}`,
        body: { autoJoin: params.autoJoin },
        headers: { "Content-Type": "application/json" },
      });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: roomKeys.directory });
      queryClient.invalidateQueries({ queryKey: roomKeys.membership });
    },
  });
}

/**
 * A room's feed, read again every few seconds. The first read takes the
 * room's last messages, and starts earlier when `from` asks for an older
 * one; each later read adds what was posted since.
 */
export function useRoomMessages(params: {
  roomId: string | null;
  /** A message the feed must reach back to. */
  from?: number | null;
}) {
  const { roomId, from } = params;
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: roomKeys.messages(roomId),
    queryFn: async (): Promise<RoomFeed> => {
      if (!roomId) return { messages: [], head: 0 };
      const read = () =>
        queryClient.getQueryData<RoomFeed>(roomKeys.messages(roomId));

      const known = read();
      let fetched: RoomFeed;
      if (known) {
        fetched = await fetchRoomMessages({
          roomId,
          after: known.messages.at(-1)?.seq ?? 0,
        });
      } else {
        const first = await fetchRoomMessagePage(roomId, 0);
        const last = first.messages.at(-1)?.seq ?? 0;
        fetched =
          last >= first.head
            ? first
            : await fetchRoomMessages({
                roomId,
                after: Math.max(
                  0,
                  Math.min(
                    first.head - MESSAGE_PAGE_SIZE,
                    (from ?? Number.POSITIVE_INFINITY) - 1,
                  ),
                ),
              });
      }
      // Earlier messages may have been added while this read was under way.
      return {
        messages: mergeRoomMessages(read()?.messages ?? [], fetched.messages),
        head: fetched.head,
      };
    },
    enabled: roomId !== null,
    refetchInterval: ROOM_REFRESH_MS,
  });
}

/** Adds the messages before the first one the feed has, back to `from`. */
export function useEarlierRoomMessages(roomId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (params: { before: number; from?: number }) => {
      const after = Math.max(
        0,
        Math.min(
          params.before - 1 - MESSAGE_PAGE_SIZE,
          (params.from ?? params.before) - 1,
        ),
      );
      return fetchRoomMessages({
        roomId,
        after,
        until: params.before - 1,
        toastOnError: true,
      });
    },
    onSuccess: (earlier, params) => {
      queryClient.setQueryData<RoomFeed>(
        roomKeys.messages(roomId),
        (feed) =>
          feed && {
            ...feed,
            messages: mergeRoomMessages(
              earlier.messages.filter((message) => message.seq < params.before),
              feed.messages,
            ),
          },
      );
    },
  });
}

export function usePostRoomMessage(roomId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (
      message: Omit<PostRoomMessageBody, "clientRequestId" | "senderLabel">,
    ) => {
      const body: PostRoomMessageBody = {
        ...message,
        // A fresh id for every message; a session's label, and the page has
        // none: the message is from the person.
        clientRequestId: crypto.randomUUID(),
        senderLabel: "",
      };
      const { data, error } = await archestraApiClient.post<{
        200: RoomMessage;
      }>({
        url: `/api/rooms/${roomId}/messages`,
        body,
        headers: { "Content-Type": "application/json" },
      });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: roomKeys.messages(roomId) });
      // A reply closes the message it answers.
      queryClient.invalidateQueries({ queryKey: roomKeys.waiting });
    },
  });
}

/** Stores a file in the room, for the next message to attach. */
export function useUploadRoomFile(roomId: string) {
  return useMutation({
    mutationFn: async (file: File) => {
      const { data, error } = await archestraApiClient.put<{
        200: RoomMessage["files"][number];
      }>({
        url: `/api/rooms/${roomId}/files`,
        query: { name: file.name, clientRequestId: crypto.randomUUID() },
        headers: { "Content-Type": "application/octet-stream" },
        // The route takes the file's raw bytes.
        body: file as never,
        bodySerializer: null,
      });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
  });
}

/** The messages that wait for the person, across their rooms. */
export function useRoomsWaiting({ enabled }: { enabled: boolean }) {
  return useQuery({
    queryKey: roomKeys.waiting,
    queryFn: async () => {
      const { data, error } = await archestraApiClient.get<{
        200: { messages: RoomWaitingMessage[] };
      }>({ url: "/api/rooms/waiting" });
      throwOnApiError(error, { toastOnError: false });
      return data?.messages ?? [];
    },
    enabled,
    refetchInterval: ROOM_REFRESH_MS,
  });
}

export function useCloseRoomAsk() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (params: { roomId: string; seq: number }) => {
      const { data, error } = await archestraApiClient.post<{
        200: RoomMessage;
      }>({ url: `/api/rooms/${params.roomId}/messages/${params.seq}/close` });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: roomKeys.waiting });
    },
  });
}

// === internal ===

/** How often an open room and the waiting list are read again. */
const ROOM_REFRESH_MS = 5_000;

/** The most messages the server gives in one answer. */
const MESSAGE_PAGE_SIZE = 200;

async function fetchRoomMessagePage(
  roomId: string,
  after: number,
  toastOnError = false,
): Promise<RoomFeed> {
  const { data, error } = await archestraApiClient.get<{ 200: RoomFeed }>({
    url: `/api/rooms/${roomId}/messages`,
    query: { after, limit: MESSAGE_PAGE_SIZE },
  });
  throwOnApiError(error, { toastOnError });
  return data ?? { messages: [], head: 0 };
}

/** The messages after `after`, page by page, up to `until` or the last one. */
async function fetchRoomMessages(params: {
  roomId: string;
  after: number;
  until?: number;
  toastOnError?: boolean;
}): Promise<RoomFeed> {
  const messages: RoomMessage[] = [];
  let after = params.after;
  for (;;) {
    const page = await fetchRoomMessagePage(
      params.roomId,
      after,
      params.toastOnError,
    );
    messages.push(...page.messages);
    const last = page.messages.at(-1)?.seq;
    if (
      last === undefined ||
      page.messages.length < MESSAGE_PAGE_SIZE ||
      last >= (params.until ?? page.head)
    ) {
      return { messages, head: page.head };
    }
    after = last;
  }
}
