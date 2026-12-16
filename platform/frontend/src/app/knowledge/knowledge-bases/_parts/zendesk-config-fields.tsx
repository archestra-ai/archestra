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
import { joinIfArray } from "./transform-config-array-fields";

interface ZendeskConfigFieldsProps {
  // oxlint-disable-next-line typescript/no-explicit-any -- form type is generic across different form schemas
  form: UseFormReturn<any>;
  prefix?: string;
}

export function ZendeskConfigFields({
  form,
  prefix = "config",
}: ZendeskConfigFieldsProps) {
  return (
    <div className="space-y-4">
      <FormField
        control={form.control}
        name={`${prefix}.ticketStatuses`}
        render={({ field }) => (
          <FormItem>
            <FormLabel>Ticket Statuses (optional)</FormLabel>
            <FormDescription>
              Comma-separated statuses to sync: new, open, pending, hold,
              solved, closed. Leave blank to sync every status.
            </FormDescription>
            <FormControl>
              <Input
                placeholder="solved, closed"
                {...field}
                value={joinIfArray(field.value)}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />

      <FormField
        control={form.control}
        name={`${prefix}.tagsToSkip`}
        render={({ field }) => (
          <FormItem>
            <FormLabel>Tags to Skip (optional)</FormLabel>
            <FormDescription>
              Comma-separated ticket tags. Tickets with any of them are not
              synced.
            </FormDescription>
            <FormControl>
              <Input
                placeholder="spam, internal"
                {...field}
                value={joinIfArray(field.value)}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />

      <FormField
        control={form.control}
        name={`${prefix}.includeHelpCenterArticles`}
        render={({ field }) => (
          <FormItem className="flex items-center justify-between rounded-lg border p-3">
            <div className="space-y-0.5">
              <FormLabel>Include Help Center Articles</FormLabel>
              <FormDescription>
                Also sync published articles from your Help Center.
              </FormDescription>
            </div>
            <FormControl>
              <Switch
                checked={field.value ?? false}
                onCheckedChange={field.onChange}
              />
            </FormControl>
          </FormItem>
        )}
      />

      <FormField
        control={form.control}
        name={`${prefix}.batchSize`}
        render={({ field }) => (
          <FormItem>
            <FormLabel>Batch Size (optional)</FormLabel>
            <FormDescription>
              Tickets per export page, up to 1000 (default: 100).
            </FormDescription>
            <FormControl>
              <Input
                type="number"
                min={1}
                max={1000}
                placeholder="100"
                {...field}
                value={field.value ?? ""}
                onChange={(e) =>
                  field.onChange(
                    e.target.value === "" ? undefined : Number(e.target.value),
                  )
                }
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
    </div>
  );
}
