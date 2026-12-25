"use client";

import type { Control } from "react-hook-form";
import {
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";

// oxlint-disable-next-line typescript/no-explicit-any -- form type is generic across different form schemas
export function DropboxConfigFields({ control }: { control: Control<any> }) {
  return (
    <div className="space-y-4">
      <FormField
        control={control}
        name="config.rootPath"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Folder Path</FormLabel>
            <FormDescription>
              The folder to sync. Leave empty to sync the entire account.
            </FormDescription>
            <FormControl>
              <Input
                placeholder="/optional/folder/path"
                {...field}
                value={(field.value as string) ?? ""}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
      <FormField
        control={control}
        name="config.fileTypes"
        render={({ field }) => (
          <FormItem>
            <FormLabel>File Types (optional)</FormLabel>
            <FormDescription>
              Comma-separated file extensions to include. Leave empty to sync
              all supported types.
            </FormDescription>
            <FormControl>
              <Input
                placeholder=".md, .txt, .json"
                {...field}
                value={(field.value as string) ?? ""}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
    </div>
  );
}
