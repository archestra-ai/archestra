"use client";

import { useEffect } from "react";
import { Controller, useForm } from "react-hook-form";
import { StandardFormDialog } from "@/components/standard-dialog";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { DialogCancelButton } from "@/components/unsaved-changes-guard";
import { type Room, useUpdateRoom } from "./rooms.query";

type EditFormValues = { topic: string; onlyMe: boolean };

/**
 * Change what a room is for. A room that is only the person's can also be
 * opened to everyone; one that everyone is in stays so.
 */
export function RoomEditDialog({
  room,
  open,
  onOpenChange,
}: {
  room: Room;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const updateRoom = useUpdateRoom();
  const form = useForm<EditFormValues>({
    defaultValues: { topic: room.topic, onlyMe: room.private },
  });
  const { reset } = form;
  useEffect(() => {
    if (open) reset({ topic: room.topic, onlyMe: room.private });
  }, [open, room.topic, room.private, reset]);

  const onSubmit = form.handleSubmit(async (values) => {
    await updateRoom.mutateAsync({
      roomId: room.id,
      topic: values.topic.trim(),
      ...(room.private && !values.onlyMe ? { private: false as const } : {}),
    });
    onOpenChange(false);
  });

  return (
    <StandardFormDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Edit room "${room.name}"`}
      isDirty={form.formState.isDirty}
      bodyClassName="space-y-4"
      onSubmit={onSubmit}
      footer={
        <>
          <DialogCancelButton />
          <Button type="submit" disabled={updateRoom.isPending}>
            {updateRoom.isPending ? "Saving…" : "Save"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="room-edit-topic">Description</Label>
        <Textarea
          id="room-edit-topic"
          rows={3}
          className="resize-none"
          placeholder="What the room is for"
          maxLength={2000}
          {...form.register("topic", { maxLength: 2000 })}
        />
      </div>
      {room.private ? (
        <Controller
          control={form.control}
          name="onlyMe"
          render={({ field }) => (
            <div className="flex items-start justify-between gap-4">
              <div>
                <Label htmlFor="room-edit-only-me">Only me</Label>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Turn this off to open the room to everyone in your
                  organization. This cannot be undone: a room that was opened
                  stays open.
                </p>
              </div>
              <Switch
                id="room-edit-only-me"
                checked={field.value}
                onCheckedChange={field.onChange}
              />
            </div>
          )}
        />
      ) : null}
    </StandardFormDialog>
  );
}
