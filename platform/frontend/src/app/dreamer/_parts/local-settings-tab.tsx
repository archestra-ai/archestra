"use client";

import {
  type DreamerLocalSettings,
  type DreamerLocalThresholds,
  type PutDreamerLocalSettingsBody,
  PutDreamerLocalSettingsBodySchema,
} from "@archestra/shared/dreamer";
import { CircleCheck } from "lucide-react";
import { useEffect } from "react";
import { useForm } from "react-hook-form";
import { QueryLoadError } from "@/components/query-load-error";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  useDreamerLocalSettings,
  useSaveDreamerLocalSettings,
} from "./dreamer.query";

/**
 * The local app's settings: the OpenRouter key (sent, never shown), the
 * model of each step, the repository folders the Curator reads, how many
 * days of sessions a run reads, and the thresholds.
 */
export function LocalSettingsTab() {
  const settings = useDreamerLocalSettings();
  if (settings.isLoadingError) {
    return (
      <QueryLoadError
        title="Couldn't load the settings"
        onRetry={() => settings.refetch()}
      />
    );
  }
  if (!settings.data) return null;
  return <LocalSettingsForm settings={settings.data} />;
}

// === internal ===

type FormValues = {
  key: string;
  minerModel: string;
  grouperModel: string;
  curatorModel: string;
  /** One folder per line. */
  repos: string;
  windowDays: number;
  sessionsDir: string;
  thresholds: DreamerLocalThresholds;
};

const MODELS: {
  field: "minerModel" | "grouperModel" | "curatorModel";
  label: string;
  description: string;
}[] = [
  {
    field: "minerModel",
    label: "Miner",
    description: "Reads each session.",
  },
  {
    field: "grouperModel",
    label: "Grouper",
    description: "Groups records into insights.",
  },
  {
    field: "curatorModel",
    label: "Curator",
    description: "Writes proposals from insights.",
  },
];

const THRESHOLDS: { key: keyof DreamerLocalThresholds; label: string }[] = [
  { key: "minPrompts", label: "Prompts a session needs for a record" },
  { key: "minMinutes", label: "Minutes a session needs for a record" },
  { key: "insightSessions", label: "Sessions a new insight needs" },
];

function LocalSettingsForm({ settings }: { settings: DreamerLocalSettings }) {
  const save = useSaveDreamerLocalSettings();
  const form = useForm<FormValues>({ defaultValues: valuesOf(settings) });
  const { reset } = form;
  // A saved key is never sent back: the field empties after each save.
  useEffect(() => reset(valuesOf(settings)), [settings, reset]);
  const body = bodyOf(form.watch());
  const valid = PutDreamerLocalSettingsBodySchema.safeParse(body).success;

  return (
    <form
      className="flex max-w-2xl flex-col gap-8"
      onSubmit={form.handleSubmit((values) => save.mutate(bodyOf(values)))}
    >
      <section className="flex flex-col gap-4">
        <h2 className="text-base font-semibold">Models</h2>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="dreamer-local-key">OpenRouter key</Label>
          <Input
            id="dreamer-local-key"
            type="password"
            autoComplete="off"
            placeholder={
              settings.hasKey
                ? "Paste a new key to replace it"
                : "Paste your key"
            }
            {...form.register("key")}
          />
          {settings.hasKey ? (
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <CircleCheck className="size-3.5 text-green-600" />
              <span>A key is saved.</span>
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">No key saved.</p>
          )}
        </div>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          {MODELS.map(({ field, label, description }) => (
            <div key={field} className="flex flex-col gap-1.5">
              <Label htmlFor={`dreamer-local-${field}`}>{label} model</Label>
              <Input
                id={`dreamer-local-${field}`}
                placeholder="vendor/model"
                spellCheck={false}
                {...form.register(field)}
              />
              <p className="text-xs text-muted-foreground">{description}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="flex flex-col gap-4">
        <h2 className="text-base font-semibold">Sessions</h2>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="dreamer-local-window">
              Days of sessions a run reads
            </Label>
            <Input
              id="dreamer-local-window"
              type="number"
              min={1}
              step={1}
              {...form.register("windowDays", { valueAsNumber: true })}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="dreamer-local-sessions-dir">Sessions folder</Label>
            <Input
              id="dreamer-local-sessions-dir"
              placeholder="~/.claude/projects"
              spellCheck={false}
              {...form.register("sessionsDir")}
            />
          </div>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="dreamer-local-repos">Repository folders</Label>
          <Textarea
            id="dreamer-local-repos"
            rows={3}
            spellCheck={false}
            placeholder="~/code/my-repo"
            {...form.register("repos")}
          />
          <p className="text-xs text-muted-foreground">
            One per line. The Curator reads them to check its proposals.
          </p>
        </div>
      </section>

      <section className="flex flex-col gap-4">
        <h2 className="text-base font-semibold">Thresholds</h2>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {THRESHOLDS.map(({ key, label }) => (
            <div key={key} className="flex flex-col gap-1.5">
              <Label htmlFor={`dreamer-local-${key}`}>{label}</Label>
              <Input
                id={`dreamer-local-${key}`}
                type="number"
                min={0}
                step={1}
                {...form.register(`thresholds.${key}`, { valueAsNumber: true })}
              />
            </div>
          ))}
        </div>
      </section>

      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={!valid || save.isPending}>
          Save
        </Button>
      </div>
    </form>
  );
}

function valuesOf(settings: DreamerLocalSettings): FormValues {
  return {
    key: "",
    minerModel: settings.minerModel ?? "",
    grouperModel: settings.grouperModel ?? "",
    curatorModel: settings.curatorModel ?? "",
    repos: settings.repos.join("\n"),
    windowDays: settings.windowDays,
    sessionsDir: settings.sessionsDir ?? "",
    thresholds: {
      minPrompts: settings.thresholds.minPrompts,
      minMinutes: settings.thresholds.minMinutes,
      insightSessions: settings.thresholds.insightSessions,
    },
  };
}

/** The body to save: blank fields are null, and a blank key keeps the saved one. */
function bodyOf(values: FormValues): PutDreamerLocalSettingsBody {
  const text = (value: string) => value.trim() || null;
  const key = values.key.trim();
  return {
    minerModel: text(values.minerModel),
    grouperModel: text(values.grouperModel),
    curatorModel: text(values.curatorModel),
    repos: values.repos
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean),
    windowDays: values.windowDays,
    sessionsDir: text(values.sessionsDir),
    thresholds: values.thresholds,
    ...(key && { key }),
  };
}
