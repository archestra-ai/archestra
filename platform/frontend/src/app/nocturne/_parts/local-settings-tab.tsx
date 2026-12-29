"use client";

import {
  type NocturneLocalSettings,
  type NocturneLocalThresholds,
  type PutNocturneLocalSettingsBody,
  PutNocturneLocalSettingsBodySchema,
} from "@archestra/shared/nocturne";
import { X } from "lucide-react";
import { useEffect, useState } from "react";
import { Controller, useFieldArray, useForm } from "react-hook-form";
import { QueryLoadError } from "@/components/query-load-error";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SearchableSelect } from "@/components/ui/searchable-select";
import {
  useNocturneLocalModels,
  useNocturneLocalSettings,
  useSaveNocturneLocalSettings,
} from "./nocturne.query";

/**
 * The local app's settings: the OpenRouter key (sent, never shown), or a
 * note that the person's subscription needs none, and the model of each step; the repository folders the Curator reads, how many
 * days of sessions a run reads, and the thresholds.
 */
export function LocalSettingsTab() {
  const settings = useNocturneLocalSettings();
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
  repos: { path: string }[];
  windowDays: number;
  sessionsDir: string;
  thresholds: NocturneLocalThresholds;
};

type ModelField = "minerModel" | "grouperModel" | "curatorModel";

/** In the order a run uses them, as the cloud's settings name them. */
const MODELS: { field: ModelField; label: string; description: string }[] = [
  {
    field: "minerModel",
    label: "Miner",
    description: "Reviews each session and writes its record.",
  },
  {
    field: "grouperModel",
    label: "Grouper",
    description: "Groups the records into insights.",
  },
  {
    field: "curatorModel",
    label: "Curator",
    description: "Writes the proposals from the insights.",
  },
];

/** Beside the days a run reads, in the grid of the Sessions section. */
const THRESHOLDS: { key: keyof NocturneLocalThresholds; label: string }[] = [
  { key: "minPrompts", label: "Prompts a session needs for a record" },
  { key: "minMinutes", label: "Minutes a session needs for a record" },
  { key: "insightSessions", label: "Sessions a new insight needs" },
];

/**
 * The subscriptions a run can use through a program on this computer, which
 * need no key; OpenRouter has none.
 */
const SUBSCRIPTIONS: Record<
  NonNullable<NocturneLocalSettings["modelSource"]>,
  { note: string } | null
> = {
  openrouter: null,
  claude_subscription: {
    note: "Runs use your Claude subscription through Claude Code on this computer. No key is needed.",
  },
  codex_subscription: {
    note: "Runs use your ChatGPT subscription through Codex on this computer. No key is needed.",
  },
};

/** What a saved key shows: never the key. */
const SAVED_KEY = "••••••••••••••••••••";

function LocalSettingsForm({ settings }: { settings: NocturneLocalSettings }) {
  const save = useSaveNocturneLocalSettings();
  // The model list is read once a model select opens.
  const [modelsWanted, setModelsWanted] = useState(false);
  const models = useNocturneLocalModels({ enabled: modelsWanted });
  const form = useForm<FormValues>({ defaultValues: valuesOf(settings) });
  const repos = useFieldArray({ control: form.control, name: "repos" });
  const [replacingKey, setReplacingKey] = useState(false);
  const { reset } = form;
  // A saved key is never sent back: the field empties after each save.
  useEffect(() => {
    reset(valuesOf(settings));
    setReplacingKey(false);
  }, [settings, reset]);
  const body = bodyOf(form.watch());
  const valid = PutNocturneLocalSettingsBodySchema.safeParse(body).success;
  const keyEditable = !settings.hasKey || replacingKey;
  const subscription = SUBSCRIPTIONS[settings.modelSource ?? "openrouter"];

  return (
    <form
      className="flex max-w-2xl flex-col gap-8"
      onSubmit={form.handleSubmit((values) => save.mutate(bodyOf(values)))}
    >
      <section className="flex flex-col gap-4">
        <SectionHeading
          title="Models"
          description={
            subscription
              ? subscription.note
              : "Calls go from this computer straight to OpenRouter."
          }
        />
        {subscription ? null : (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="nocturne-local-key">OpenRouter key</Label>
            <div className="flex gap-2">
              <Input
                id="nocturne-local-key"
                type="password"
                autoComplete="off"
                readOnly={!keyEditable}
                placeholder={
                  keyEditable
                    ? settings.hasKey
                      ? "Paste a new key"
                      : "Paste your key"
                    : SAVED_KEY
                }
                className={keyEditable ? undefined : "bg-muted/40"}
                {...form.register("key")}
              />
              {settings.hasKey ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    if (replacingKey) form.setValue("key", "");
                    setReplacingKey(!replacingKey);
                  }}
                >
                  {replacingKey ? "Keep" : "Replace"}
                </Button>
              ) : null}
            </div>
            <p className="text-xs text-muted-foreground">
              {settings.hasKey
                ? "Saved on this computer only."
                : "No key yet. It is saved on this computer only."}
            </p>
          </div>
        )}
        {MODELS.map(({ field, label, description }) => (
          <div key={field} className="flex flex-col gap-1.5">
            <Label htmlFor={`nocturne-local-${field}`}>{label}</Label>
            <Controller
              control={form.control}
              name={field}
              render={({ field: { value, onChange } }) => (
                <SearchableSelect
                  id={`nocturne-local-${field}`}
                  ariaLabel={`${label} model`}
                  value={value}
                  onValueChange={onChange}
                  onOpenChange={(open) => open && setModelsWanted(true)}
                  placeholder={subscription ? "Default" : "Select a model"}
                  searchPlaceholder={
                    subscription
                      ? "Search models…"
                      : "Search OpenRouter's models…"
                  }
                  allowCustom
                  className="w-full font-mono text-xs"
                  items={modelItems(models.data, value)}
                  emptyMessage={
                    models.isError
                      ? subscription
                        ? "The model list did not load. Type a model name."
                        : "OpenRouter's list did not load. Type a model id."
                      : models.isPending
                        ? subscription
                          ? "Loading models…"
                          : "Loading OpenRouter's models…"
                        : "No model found."
                  }
                />
              )}
            />
            <p className="text-xs text-muted-foreground">{description}</p>
          </div>
        ))}
      </section>

      <section className="flex flex-col gap-4">
        <SectionHeading
          title="Sessions"
          description="Which Claude Code sessions a run reads."
        />
        <fieldset className="m-0 flex flex-col gap-1.5 border-0 p-0">
          <legend className="mb-1.5 text-sm font-medium">
            Repository folders
          </legend>
          {repos.fields.map((repo, index) => (
            <div key={repo.id} className="flex items-center gap-1">
              <Input
                aria-label={`Repository folder ${index + 1}`}
                placeholder="~/code/my-repo"
                spellCheck={false}
                className="font-mono text-xs"
                {...form.register(`repos.${index}.path`)}
              />
              <Button
                type="button"
                size="icon"
                variant="ghost"
                aria-label={`Remove ${form.watch(`repos.${index}.path`) || "this folder"}`}
                onClick={() => repos.remove(index)}
              >
                <X className="size-4" />
              </Button>
            </div>
          ))}
          <div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => repos.append({ path: "" })}
            >
              Add folder
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            The Curator reads them to check its proposals.
          </p>
        </fieldset>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <NumberField
            id="nocturne-local-window"
            label="Days of sessions to read"
            min={1}
            defaultValue={settings.defaultWindowDays}
            register={form.register("windowDays", { valueAsNumber: true })}
          />
          {THRESHOLDS.map(({ key, label }) => (
            <NumberField
              key={key}
              id={`nocturne-local-${key}`}
              label={label}
              min={0}
              defaultValue={settings.defaultThresholds[key]}
              register={form.register(`thresholds.${key}`, {
                valueAsNumber: true,
              })}
            />
          ))}
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="nocturne-local-sessions-dir">Sessions folder</Label>
            <Input
              id="nocturne-local-sessions-dir"
              placeholder="~/.claude/projects"
              spellCheck={false}
              {...form.register("sessionsDir")}
            />
            <p className="text-xs text-muted-foreground">
              Default: ~/.claude/projects
            </p>
          </div>
        </div>
      </section>

      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={!valid || save.isPending}>
          Save
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            reset(valuesOf(settings));
            setReplacingKey(false);
          }}
        >
          Reset
        </Button>
      </div>
    </form>
  );
}

function SectionHeading({
  title,
  description,
}: {
  title: string;
  description: string;
}) {
  return (
    <div className="flex flex-col gap-1">
      <h2 className="text-base font-semibold">{title}</h2>
      <p className="text-sm text-muted-foreground">{description}</p>
    </div>
  );
}

function NumberField({
  id,
  label,
  min,
  defaultValue,
  register,
}: {
  id: string;
  label: string;
  min: number;
  defaultValue: number;
  register: ReturnType<ReturnType<typeof useForm<FormValues>>["register"]>;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} type="number" min={min} step={1} {...register} />
      <p className="text-xs text-muted-foreground">Default: {defaultValue}</p>
    </div>
  );
}

/** OpenRouter's models, with the saved one first when it lists none. */
function modelItems(
  listed: { id: string; name: string }[] | undefined,
  value: string,
) {
  const items = (listed ?? []).map((model) => ({
    value: model.id,
    label: model.id,
    searchText: `${model.id} ${model.name}`,
  }));
  if (value && !items.some((item) => item.value === value)) {
    items.unshift({ value, label: value, searchText: value });
  }
  return items;
}

function valuesOf(settings: NocturneLocalSettings): FormValues {
  return {
    key: "",
    minerModel: settings.minerModel ?? "",
    grouperModel: settings.grouperModel ?? "",
    curatorModel: settings.curatorModel ?? "",
    repos: settings.repos.map((path) => ({ path })),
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
function bodyOf(values: FormValues): PutNocturneLocalSettingsBody {
  const text = (value: string) => value.trim() || null;
  const key = values.key.trim();
  return {
    minerModel: text(values.minerModel),
    grouperModel: text(values.grouperModel),
    curatorModel: text(values.curatorModel),
    repos: values.repos.map(({ path }) => path.trim()).filter(Boolean),
    windowDays: values.windowDays,
    sessionsDir: text(values.sessionsDir),
    thresholds: values.thresholds,
    ...(key && { key }),
  };
}
