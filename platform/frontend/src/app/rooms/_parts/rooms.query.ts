import { archestraApiClient } from "@archestra/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { handleApiError, throwOnApiError, toApiError } from "@/lib/utils/api";

// The rooms endpoints are not in the API reference, so the generated client
// has no functions or types for them.
export type Room = {
  id: string;
  name: string;
  topic: string;
  inviteCode: string;
  /** Who made the room; null when that person is gone. */
  createdByName: string | null;
};

export function useRooms({ enabled }: { enabled: boolean }) {
  return useQuery({
    queryKey: ["rooms"],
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

export function useCreateRoom() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (body: { name: string; topic?: string }) => {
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
      queryClient.invalidateQueries({ queryKey: ["rooms"] });
    },
  });
}
