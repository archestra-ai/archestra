"use client";

import { Plus, TriangleAlert } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { Editor } from "@/components/editor";
import { PageBackLink } from "@/components/page-back-link";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  UnsavedChangesDialog,
  useBeforeUnloadWhileDirty,
  useGuardedInAppNavigation,
  useUnsavedChangesGuard,
} from "@/components/unsaved-changes-guard";
import { useListReturnHref } from "@/lib/hooks/use-list-return-url";
import { useRouter } from "@/lib/navigation";
import {
  APPA_EDITOR_THEMES,
  APPA_LANGUAGE_ID,
  registerAppaLanguage,
} from "../../_parts/appa-language";
import { EnvironmentSelect } from "../../_parts/environment-select";
import { POLICY_EDITOR_OPTIONS } from "../../_parts/policy-editor-options";
import { BUILT_IN_VALIDATION_ENVIRONMENT } from "../../_parts/validation-run-history";
import { useValidationHistoryGuard } from "../_parts/use-validation-history-guard";
import {
  useValidation,
  validationFileHref,
} from "../_parts/validation-context";
import {
  clearValidationDraft,
  getValidationDraft,
  retainValidationDraft,
} from "../_parts/validation-draft";
import { ValidationNotices } from "../_parts/validation-parts";

export default function NewValidationPage() {
  const suite = useValidation();
  const listHref = useListReturnHref("/openappa/validation");
  const router = useRouter();
  const [restored] = useState(() =>
    getValidationDraft(suite.sessionKey, "new"),
  );
  const [baseline] = useState(restored?.baseline ?? suite.collection);
  const sourceChanged =
    suite.sourceChanged ||
    baseline.version !== suite.collection.version ||
    baseline.source !== suite.collection.source ||
    baseline.activeDirectory !== suite.collection.activeDirectory;
  const paths = new Set(suite.baseline.files.map((file) => file.path));
  let number = baseline.files.length + 1;
  while (paths.has(`scenario-${number}.appa`)) number += 1;
  const form = useForm<{ path: string; content: string }>({
    defaultValues: { path: `scenario-${number}.appa`, content: "" },
  });
  // A validation belongs to one environment and runs there alone. The
  // built-in environment's are the collection's own files; another's are
  // kept in that environment's folder. A draft keeps the whole path, so the
  // folder says which environment it was written for.
  const environments = suite.collection.environments;
  const [restoredIn] = useState(() =>
    restored ? composedFor(restored.values.path, environments) : null,
  );
  const [chosen, setChosen] = useState<string | null>(
    restored
      ? (restoredIn?.environment ?? BUILT_IN_VALIDATION_ENVIRONMENT)
      : null,
  );
  // Until one is chosen: the environment the list was filtered to, else the
  // built-in one, which is listed first.
  const filteredTo = new URLSearchParams(listHref.split("?")[1]).get(
    "environment",
  );
  const environment =
    environments.find((item) => item.environment === (chosen ?? filteredTo)) ??
    environments[0] ??
    null;
  const folder =
    environment && environment.environment !== BUILT_IN_VALIDATION_ENVIRONMENT
      ? environment.folder
      : null;
  const pathOf = (name: string) => (folder ? `${folder}/${name}` : name);
  // A name that was refused is checked again in its new place.
  const { isSubmitted } = form.formState;
  useEffect(() => {
    if (isSubmitted) void form.trigger("path");
  }, [folder, isSubmitted, form]);
  useLayoutEffect(() => {
    if (restored)
      form.reset(
        {
          ...restored.values,
          path: restoredIn
            ? restored.values.path.slice(restoredIn.folder.length + 1)
            : restored.values.path,
        },
        { keepDefaultValues: true },
      );
  }, [form, restored, restoredIn]);
  const values = form.watch();
  useLayoutEffect(() => {
    if (form.formState.isDirty)
      retainValidationDraft({
        scope: suite.sessionKey,
        route: "new",
        baseline,
        values: {
          ...values,
          path: folder ? `${folder}/${values.path}` : values.path,
        },
      });
    else clearValidationDraft(suite.sessionKey, "new");
  }, [form.formState.isDirty, values, folder, baseline, suite.sessionKey]);
  function clearDraft() {
    clearValidationDraft(suite.sessionKey, "new");
  }
  function discardDraft() {
    clearDraft();
    form.reset();
  }
  const nextHref = useRef(listHref);
  const guard = useUnsavedChangesGuard({
    isDirty: form.formState.isDirty,
    onOpenChange: (open) => {
      if (!open) {
        discardDraft();
        router.push(nextHref.current);
      }
    },
  });
  useBeforeUnloadWhileDirty(form.formState.isDirty);
  useValidationHistoryGuard(form.formState.isDirty, discardDraft);
  useGuardedInAppNavigation({
    isDirty: form.formState.isDirty,
    onRequestNavigate: (href) => {
      nextHref.current = href;
      guard.requestClose();
    },
  });
  const disabled =
    suite.github ||
    !suite.canWrite ||
    suite.busy ||
    sourceChanged ||
    Boolean(suite.loadError || suite.collection.error) ||
    suite.baseline.files.length >= 32;
  function cancel() {
    nextHref.current = listHref;
    guard.requestClose();
  }
  return (
    <div className="space-y-4">
      <PageBackLink href={listHref} onNavigate={cancel} labelled>
        <span>Back to validation</span>
      </PageBackLink>
      <ValidationNotices sourceChanged={sourceChanged} />
      {suite.baseline.files.length >= 32 && (
        <InlineNotice>
          <TriangleAlert />
          <span className="font-medium">File limit reached</span>
          <InlineNoticeText>
            Delete a file before adding another validation.
          </InlineNoticeText>
        </InlineNotice>
      )}
      {form.formState.errors.root && (
        <InlineNotice variant="error">
          <TriangleAlert />
          <span className="font-medium">Could not create validation</span>
          <InlineNoticeText>
            {form.formState.errors.root.message}
          </InlineNoticeText>
        </InlineNotice>
      )}
      <form
        className="space-y-4"
        onSubmit={form.handleSubmit((file) => {
          if (disabled) return;
          form.clearErrors("root");
          const path = pathOf(file.path);
          suite.createFile(
            { ...file, path },
            baseline.version,
            () => {
              clearDraft();
              form.reset(file);
              router.push(validationFileHref(path));
            },
            (error) => form.setError("root", { message: error.message }),
          );
        })}
      >
        <div className="flex flex-wrap items-end justify-between gap-3">
          {
            // With one environment there is nothing to choose.
            environment && environments.length > 1 && (
              <EnvironmentSelect
                // As tall as the filename field it shares the row with.
                className="h-9"
                options={environments.map((item) => ({
                  id: item.environment,
                  name: item.name,
                }))}
                value={environment.environment}
                onChange={setChosen}
                disabled={disabled}
              />
            )
          }
          <div className="w-full max-w-xl flex-1 space-y-1.5">
            <Label htmlFor="new-validation-filename">Filename</Label>
            <Input
              id="new-validation-filename"
              className="font-mono"
              readOnly={disabled}
              aria-invalid={Boolean(form.formState.errors.path)}
              {...form.register("path", {
                validate: (path) => {
                  // Another environment's validations sit directly in its folder.
                  if (folder && !/^[a-zA-Z0-9_.-]+\.appa$/.test(path))
                    return "Use a file name ending in .appa, without folders.";
                  if (
                    !/^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*\.appa$/.test(
                      path,
                    ) ||
                    path
                      .split("/")
                      .some((part) => part === "." || part === "..")
                  )
                    return "Use a repository-relative filename ending in .appa.";
                  if (paths.has(pathOf(path)))
                    return "A validation with this filename already exists.";
                  return true;
                },
              })}
            />
            {form.formState.errors.path && (
              <p className="text-sm text-destructive">
                {form.formState.errors.path.message}
              </p>
            )}
          </div>
          <div className="flex gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={suite.busy}
              onClick={cancel}
            >
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={disabled}>
              <Plus />
              <span>{suite.busy ? "Creating…" : "Create validation"}</span>
            </Button>
          </div>
        </div>
        <Card className="overflow-hidden py-0">
          <CardContent className="px-0">
            <Controller
              control={form.control}
              name="content"
              render={({ field }) => (
                <Editor
                  height="55vh"
                  language={APPA_LANGUAGE_ID}
                  themes={APPA_EDITOR_THEMES}
                  beforeMount={registerAppaLanguage}
                  value={field.value}
                  onChange={(value) => field.onChange(value ?? "")}
                  options={{
                    ...POLICY_EDITOR_OPTIONS,
                    readOnly: disabled,
                    ariaLabel: "New validation content",
                  }}
                />
              )}
            />
          </CardContent>
        </Card>
      </form>
      <UnsavedChangesDialog
        open={guard.confirmOpen}
        onKeepEditing={guard.keepEditing}
        onDiscard={guard.discardChanges}
      />
    </div>
  );
}

/**
 * The environment a draft's path was composed for: the one, other than the
 * built-in, whose folder holds the file directly. Null for the built-in
 * environment's, which is kept outside every such folder.
 */
function composedFor<
  Environment extends { environment: string; folder: string },
>(path: string, environments: readonly Environment[]): Environment | null {
  const folder = path.slice(0, Math.max(0, path.lastIndexOf("/")));
  return (
    environments.find(
      (item) =>
        item.environment !== BUILT_IN_VALIDATION_ENVIRONMENT &&
        item.folder === folder,
    ) ?? null
  );
}
