"use client";

import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { SkillContentEditor } from "@/app/skills/_parts/skill-content-editor";
import { Button } from "@/components/kit/button";
import { Card } from "@/components/kit/card";
import { Dialog } from "@/components/kit/dialog";
import { Field } from "@/components/kit/field";
import { Notice } from "@/components/kit/notice";
import { Select } from "@/components/kit/select";
import { Spinner } from "@/components/kit/skeleton";
import {
  type PluginDetail,
  useApplyGithubPluginUpdate,
  usePreviewGithubPluginUpdate,
  useTriggerPluginGithubSync,
  useUpdatePluginGithubSync,
} from "@/lib/plugins/plugin.query";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";

/**
 * A Git plugin's updates: how often its repository is checked (saved as
 * soon as it is picked), a check now, and the commit waiting for review.
 * Its files can be read before Approve and apply installs them.
 */
export function PluginUpdatesDialog({
  plugin,
  open,
  onOpenChange,
}: {
  plugin: PluginDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const check = useTriggerPluginGithubSync(plugin.id);
  const updateCadence = useUpdatePluginGithubSync(plugin.id);
  const preview = usePreviewGithubPluginUpdate(plugin.id);
  const apply = useApplyGithubPluginUpdate(plugin.id);
  const [previewRequested, setPreviewRequested] = useState(false);
  const candidate = plugin.pendingSourceSha;
  // Only the files of the commit waiting for review can be approved.
  const previewMatchesCandidate =
    !!candidate &&
    preview.data?.commitSha.toLowerCase() === candidate.toLowerCase();

  const close = (next: boolean) => {
    if (!next) {
      preview.reset();
      setPreviewRequested(false);
    }
    onOpenChange(next);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={close}
      title="Updates"
      size="xl"
      fixedHeight={previewRequested}
      footer={
        <>
          <Button type="button" onClick={() => close(false)}>
            Close
          </Button>
          {previewMatchesCandidate && candidate && (
            <Button
              type="button"
              variant="primary"
              disabled={apply.isPending}
              onClick={async () => {
                const applied = await apply
                  .mutateAsync(candidate)
                  .catch(() => null);
                if (applied) close(false);
              }}
            >
              {apply.isPending && <Spinner className="text-current" />}
              {apply.isPending ? "Applying…" : "Approve and apply"}
            </Button>
          )}
        </>
      }
    >
      <div className="flex h-full min-h-0 flex-col gap-6">
        <div className="flex flex-wrap items-end gap-4">
          <Field
            id="plugin-update-cadence"
            label="Check for updates"
            hint={`Last checked ${formatRelativeTimeFromNow(plugin.lastSyncedAt, { neverLabel: "never" }).toLowerCase()}`}
            className="min-w-48 flex-1"
          >
            <Select
              id="plugin-update-cadence"
              value={plugin.githubSyncInterval ?? "off"}
              disabled={updateCadence.isPending}
              onValueChange={(value) =>
                updateCadence.mutate(
                  value === "off" ? null : (value as "15m" | "1h" | "1d"),
                )
              }
              options={CADENCE_OPTIONS}
            />
          </Field>
          <Button
            type="button"
            disabled={check.isPending}
            onClick={() => check.mutate()}
          >
            <RefreshCw
              aria-hidden
              className={check.isPending ? "animate-spin" : undefined}
            />
            Check now
          </Button>
        </div>

        {plugin.lastSyncError && (
          <Notice tone="error" title="Couldn't check for updates">
            {plugin.lastSyncError}
          </Notice>
        )}

        {candidate ? (
          <section
            aria-label="Update ready for review"
            className="flex min-h-0 flex-1 flex-col gap-3"
          >
            <Card className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-medium text-strong">
                  Update ready for review
                </p>
                <p className="font-mono text-xs text-muted-foreground">
                  {plugin.sourceSha?.slice(0, 10) ?? "unknown"} to{" "}
                  {candidate.slice(0, 10)}
                </p>
              </div>
              {!previewMatchesCandidate && (
                <Button
                  type="button"
                  disabled={preview.isPending}
                  onClick={() => {
                    setPreviewRequested(true);
                    preview.mutate();
                  }}
                >
                  {preview.isPending && <Spinner />}
                  {preview.isPending ? "Loading…" : "Review files"}
                </Button>
              )}
            </Card>
            {previewRequested && preview.data && (
              <SkillContentEditor
                manifest={null}
                files={preview.data.files}
                onManifestChange={() => {}}
                onFilesChange={() => {}}
                readOnly
                readOnlyMarker={false}
                className="min-h-80 flex-1"
              />
            )}
          </section>
        ) : (
          <Card className="text-sm text-muted-foreground">
            No update is waiting for approval.
          </Card>
        )}
      </div>
    </Dialog>
  );
}

const CADENCE_OPTIONS = [
  { value: "off", label: "Only when asked" },
  { value: "15m", label: "Every 15 minutes" },
  { value: "1h", label: "Every hour" },
  { value: "1d", label: "Every day" },
];
