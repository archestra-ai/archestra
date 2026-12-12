"use client";

import type { archestraApiTypes } from "@archestra/shared";
import { Info } from "lucide-react";
import { Controller, useForm } from "react-hook-form";
import { FormDialog } from "@/components/form-dialog";
import { Button } from "@/components/ui/button";
import {
  DialogBody,
  DialogForm,
  DialogStickyFooter,
} from "@/components/ui/dialog";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SecretInput } from "@/components/ui/secret-input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useUpdateJiraChatOpsConfig } from "@/lib/chatops/jira.query";

type JiraConfig = archestraApiTypes.GetJiraChatOpsConfigResponses["200"];

/**
 * Which Jira Cloud site, and how its comment events arrive: polled, or sent to
 * a webhook with a shared secret. Saving closes it; the site's webhook URL is
 * then on the setup step.
 */
export function JiraSetupDialog({
  config,
  onClose,
}: {
  config: JiraConfig;
  onClose: () => void;
}) {
  const update = useUpdateJiraChatOpsConfig();
  const form = useForm({
    defaultValues: {
      siteUrl: config.siteUrl,
      ingressMode: config.ingressMode,
      enabled: config.enabled,
      webhookSecret: "",
    },
  });
  const ingressMode = form.watch("ingressMode");

  return (
    <FormDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Setup Jira"
      description="Jira Cloud only. Choose polling for private installations, or receive webhooks at a public HTTPS address. Jira Server and Data Center are not supported yet."
      isDirty={form.formState.isDirty}
    >
      <DialogForm
        onSubmit={form.handleSubmit((values) =>
          update.mutate(
            {
              enabled: values.enabled,
              siteUrl: values.siteUrl.trim(),
              ingressMode: values.ingressMode,
              ...(values.ingressMode !== "poll" &&
                values.webhookSecret.trim() && {
                  webhookSecret: values.webhookSecret.trim(),
                }),
            },
            { onSuccess: onClose },
          ),
        )}
      >
        <DialogBody className="flex flex-col gap-4">
          <InlineNotice variant="info">
            <Info />
            <span className="font-medium">How Jira conversations work</span>
            <InlineNoticeText>
              <ul className="list-disc pl-4">
                <li>
                  People talk to an agent with its bot's actual Jira mention.
                  Commenting “mute” or adding the archestra-mute label stops
                  replies on an issue.
                </li>
                <li>
                  Restricted issues and comments are not supported. Connect only
                  projects whose issues and comments are visible to every person
                  allowed to use the agent.
                </li>
              </ul>
            </InlineNoticeText>
          </InlineNotice>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="jira-site-url">Jira site URL</Label>
            <Input
              id="jira-site-url"
              placeholder="https://example.atlassian.net"
              disabled={config.bots.length > 0}
              aria-invalid={!!form.formState.errors.siteUrl}
              {...form.register("siteUrl", {
                required: "Enter your Jira Cloud site URL",
                validate: (value) =>
                  /^https:\/\/[a-z0-9][a-z0-9-]*\.atlassian\.net(?:\/jira\/?)?\/?$/i.test(
                    value.trim(),
                  ) ||
                  "Use an HTTPS tenant.atlassian.net URL without a query or fragment",
              })}
            />
            {form.formState.errors.siteUrl && (
              <p className="text-xs text-destructive">
                {form.formState.errors.siteUrl.message}
              </p>
            )}
            {config.bots.length > 0 && (
              <p className="text-xs text-muted-foreground">
                Disconnect the site's bots before changing the site URL.
              </p>
            )}
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="jira-ingress-mode">Event delivery</Label>
              <Controller
                name="ingressMode"
                control={form.control}
                render={({ field }) => (
                  <Select value={field.value} onValueChange={field.onChange}>
                    <SelectTrigger id="jira-ingress-mode" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="poll">
                        Poll Jira every minute
                      </SelectItem>
                      <SelectItem value="hmac">Signed Jira webhook</SelectItem>
                      <SelectItem value="automation">
                        Jira Automation web request
                      </SelectItem>
                    </SelectContent>
                  </Select>
                )}
              />
            </div>
            {ingressMode !== "poll" && (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="jira-webhook-secret">
                  {ingressMode === "hmac"
                    ? "Webhook signing secret"
                    : "Automation header secret"}
                </Label>
                <SecretInput
                  id="jira-webhook-secret"
                  placeholder={
                    config.hasWebhookSecret
                      ? "Saved — leave blank to keep"
                      : "Enter a shared secret"
                  }
                  {...form.register("webhookSecret", {
                    validate: (value) =>
                      form.getValues("ingressMode") === "poll" ||
                      (!value.trim() && config.hasWebhookSecret) ||
                      value.trim().length >= 16 ||
                      "Use a secret with at least 16 characters",
                  })}
                />
                {form.formState.errors.webhookSecret && (
                  <p className="text-xs text-destructive">
                    {form.formState.errors.webhookSecret.message}
                  </p>
                )}
              </div>
            )}
          </div>
          {ingressMode === "poll" ? (
            <p className="text-xs text-muted-foreground">
              Checks connected projects every minute. No public callback or
              webhook secret is needed. Only comments created or edited after
              polling is enabled start conversations.
            </p>
          ) : (
            <>
              <p className="text-xs text-muted-foreground">
                {ingressMode === "hmac"
                  ? "Configure Jira to sign comment events with this secret."
                  : "Set the Automation request's x-archestra-jira-secret header to this value."}{" "}
                This secret authenticates incoming events; it is separate from
                each bot's Jira API token.
              </p>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="jira-webhook-url">Webhook URL</Label>
                <Input
                  id="jira-webhook-url"
                  readOnly
                  value={config.webhookUrl ?? ""}
                  placeholder="Save the site to get its webhook URL"
                />
                <p className="text-xs text-muted-foreground">
                  Jira Cloud must be able to reach this HTTPS address. Configure
                  comment-created and comment-updated events for the projects
                  you connect.
                </p>
              </div>
            </>
          )}
          <div className="flex items-center gap-2">
            <Controller
              name="enabled"
              control={form.control}
              render={({ field }) => (
                <Switch
                  id="jira-enabled"
                  checked={field.value}
                  onCheckedChange={field.onChange}
                />
              )}
            />
            <Label htmlFor="jira-enabled">Receive Jira events</Label>
          </div>
        </DialogBody>
        <DialogStickyFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={update.isPending}>
            <span>{update.isPending ? "Saving…" : "Save Jira site"}</span>
          </Button>
        </DialogStickyFooter>
      </DialogForm>
    </FormDialog>
  );
}
