"use client";

import type { UseFormReturn } from "react-hook-form";
import {
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";

interface OneDriveConfigFieldsProps {
  // oxlint-disable-next-line typescript/no-explicit-any -- form type is generic across different form schemas
  form: UseFormReturn<any>;
  prefix?: string;
}

export function OneDriveConfigFields({
  form,
  prefix = "config",
}: OneDriveConfigFieldsProps) {
  return (
    <div className="space-y-4">
      <FormField
        control={form.control}
        name={`${prefix}.folderId`}
        render={({ field }) => (
          <FormItem>
            <FormLabel>Folder ID (optional)</FormLabel>
            <FormDescription>
              Restrict sync to a specific folder by its OneDrive item ID. Leave
              blank to sync the entire drive root.
            </FormDescription>
            <FormControl>
              <Input
                placeholder="01ABCDEF..."
                {...field}
                value={(field.value as string) ?? ""}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />

      <FormField
        control={form.control}
        name={`${prefix}.recursive`}
        render={({ field }) => (
          <FormItem className="flex items-center justify-between rounded-lg border p-3">
            <div className="space-y-0.5">
              <FormLabel>Recursive</FormLabel>
              <FormDescription>
                Traverse subfolders and include files from all nested
                directories.
              </FormDescription>
            </div>
            <FormControl>
              <Switch
                checked={field.value ?? true}
                onCheckedChange={field.onChange}
              />
            </FormControl>
          </FormItem>
        )}
      />
    </div>
  );
}
