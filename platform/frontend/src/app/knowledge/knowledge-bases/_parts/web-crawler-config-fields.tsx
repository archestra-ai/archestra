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
import { useAppName } from "@/lib/hooks/use-app-name";

interface WebCrawlerConfigFieldsProps {
  // oxlint-disable-next-line typescript/no-explicit-any -- form type is generic across different connector schemas
  form: UseFormReturn<any>;
  prefix?: string;
}

export function WebCrawlerConfigFields({
  form,
  prefix = "config",
}: WebCrawlerConfigFieldsProps) {
  // Mirrors the backend crawler's default User-Agent, which is branded too.
  const appName = useAppName();
  return (
    <div className="space-y-4">
      {[
        {
          name: "additionalStartUrls",
          label: "Additional Start URLs",
          description:
            "Comma-separated seed URLs. All seeds share the page and depth limits.",
          placeholder: "https://example.org/news/",
        },
        {
          name: "allowedOrigins",
          label: "Additional Allowed Origins",
          description:
            "Comma-separated origins to follow when linked. Include the scheme and optional port, without paths.",
          placeholder: "https://news.example.org",
        },
      ].map(({ name, label, description, placeholder }) => (
        <FormField
          key={name}
          control={form.control}
          name={`${prefix}.${name}`}
          render={({ field }) => (
            <FormItem>
              <FormLabel>{label} (optional)</FormLabel>
              <FormDescription>{description}</FormDescription>
              <FormControl>
                <Input
                  {...field}
                  placeholder={placeholder}
                  value={formatArrayValue(field.value)}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      ))}
      <FormField
        control={form.control}
        name={`${prefix}.renderJavaScript`}
        render={({ field }) => (
          <FormItem>
            <FormLabel>Render JavaScript</FormLabel>
            <FormDescription>
              Use Chromium for pages that load content with JavaScript. Requires
              a browser installed on the server.
            </FormDescription>
            <FormControl>
              <Switch
                checked={field.value ?? false}
                onCheckedChange={field.onChange}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
      {form.watch(`${prefix}.renderJavaScript`) && (
        <NumberField
          form={form}
          name={`${prefix}.renderWaitMs`}
          label="Render Wait"
          placeholder="1000"
          description="Milliseconds to wait after loading the page, up to 10000."
        />
      )}

      <FormField
        control={form.control}
        name={`${prefix}.includePathPrefixes`}
        render={({ field }) => (
          <FormItem>
            <FormLabel>Include Path Prefixes (optional)</FormLabel>
            <FormDescription>
              Comma-separated paths to crawl. Defaults to the start URL&apos;s
              path.
            </FormDescription>
            <FormControl>
              <Input
                placeholder="/docs/, /guides/"
                {...field}
                value={formatArrayValue(field.value)}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />

      <FormField
        control={form.control}
        name={`${prefix}.excludePathPatterns`}
        render={({ field }) => (
          <FormItem>
            <FormLabel>Exclude Path Patterns (optional)</FormLabel>
            <FormDescription>
              Comma-separated regular expressions matched against path and
              query.
            </FormDescription>
            <FormControl>
              <Input
                placeholder="/search, /archive/.*"
                {...field}
                value={formatArrayValue(field.value)}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />

      <FormField
        control={form.control}
        name={`${prefix}.contentSelector`}
        render={({ field }) => (
          <FormItem>
            <FormLabel>Content Selector (optional)</FormLabel>
            <FormDescription>
              CSS selector for the page content root. Leave empty to use the
              default document selectors.
            </FormDescription>
            <FormControl>
              <Input
                placeholder="main, article, .document"
                {...field}
                value={(field.value as string | undefined) ?? ""}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />

      <FormField
        control={form.control}
        name={`${prefix}.excludeSelectors`}
        render={({ field }) => (
          <FormItem>
            <FormLabel>Exclude Selectors (optional)</FormLabel>
            <FormDescription>
              Comma-separated CSS selectors to remove before extracting text.
            </FormDescription>
            <FormControl>
              <Input
                placeholder=".sidebar, .breadcrumb, .toc"
                {...field}
                value={formatArrayValue(field.value)}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <NumberField
          form={form}
          name={`${prefix}.maxPages`}
          label="Max Pages"
          placeholder="250"
          description="Stops the crawl after this many pages."
          min={1}
        />
        <NumberField
          form={form}
          name={`${prefix}.maxDepth`}
          label="Max Depth"
          placeholder="3"
          description="Maximum link depth from the start URL."
        />
        <NumberField
          form={form}
          name={`${prefix}.batchSize`}
          label="Batch Size"
          placeholder="25"
          description="Documents yielded per sync batch."
          min={1}
        />
        <NumberField
          form={form}
          name={`${prefix}.requestDelayMs`}
          label="Request Delay"
          placeholder="0"
          description="Delay between requests, in milliseconds."
        />
      </div>

      <FormField
        control={form.control}
        name={`${prefix}.userAgent`}
        render={({ field }) => (
          <FormItem>
            <FormLabel>User Agent (optional)</FormLabel>
            <FormDescription>
              Custom User-Agent header for crawl requests.
            </FormDescription>
            <FormControl>
              <Input
                placeholder={`${appName} Web Crawler`}
                {...field}
                value={(field.value as string | undefined) ?? ""}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
    </div>
  );
}

function NumberField({
  form,
  name,
  label,
  placeholder,
  description,
  min = 0,
}: {
  // oxlint-disable-next-line typescript/no-explicit-any -- form type is generic across different connector schemas
  form: UseFormReturn<any>;
  name: string;
  label: string;
  placeholder: string;
  description: string;
  min?: number;
}) {
  return (
    <FormField
      control={form.control}
      name={name}
      render={({ field }) => (
        <FormItem>
          <FormLabel>{label} (optional)</FormLabel>
          <FormDescription>{description}</FormDescription>
          <FormControl>
            <Input
              type="number"
              min={min}
              placeholder={placeholder}
              {...field}
              value={(field.value as number | undefined) ?? ""}
              onChange={(event) =>
                field.onChange(
                  event.target.value === ""
                    ? undefined
                    : Number(event.target.value),
                )
              }
            />
          </FormControl>
          <FormMessage />
        </FormItem>
      )}
    />
  );
}

function formatArrayValue(value: unknown): string {
  return Array.isArray(value) ? value.join(", ") : ((value as string) ?? "");
}
