"use client";

import { useForm } from "react-hook-form";
import { StandardFormDialog } from "@/components/standard-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { DialogCancelButton } from "@/components/unsaved-changes-guard";
import { useCreateRoom } from "./rooms.query";

type CreateFormValues = { name: string; topic: string };

export function RoomCreateDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const createRoom = useCreateRoom();
  const form = useForm<CreateFormValues>({
    defaultValues: { name: "", topic: "" },
  });

  const handleOpenChange = (next: boolean) => {
    if (!next) form.reset();
    onOpenChange(next);
  };

  const onSubmit = form.handleSubmit(async (values) => {
    const topic = values.topic.trim();
    await createRoom.mutateAsync({
      name: values.name.trim(),
      ...(topic ? { topic } : {}),
    });
    handleOpenChange(false);
  });

  return (
    <StandardFormDialog
      open={open}
      onOpenChange={handleOpenChange}
      title="New room"
      description="You become its first member. The sessions join with the line on its card."
      isDirty={form.formState.isDirty}
      bodyClassName="space-y-4"
      onSubmit={onSubmit}
      footer={
        <>
          <DialogCancelButton />
          <Button type="submit" disabled={createRoom.isPending}>
            {createRoom.isPending ? "Creating…" : "Create"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="room-name">Name</Label>
        <Input
          id="room-name"
          placeholder="e.g. backend, release, design"
          aria-invalid={!!form.formState.errors.name}
          {...form.register("name", {
            maxLength: {
              value: 100,
              message: "Name must be 100 characters or fewer.",
            },
            validate: (value) => value.trim().length > 0 || "Name is required.",
          })}
        />
        {form.formState.errors.name?.message ? (
          <p className="text-xs text-destructive">
            {form.formState.errors.name.message}
          </p>
        ) : null}
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="room-topic">Topic</Label>
        <Input
          id="room-topic"
          placeholder="What the room is for, in a line"
          {...form.register("topic", { maxLength: 500 })}
        />
      </div>
    </StandardFormDialog>
  );
}
