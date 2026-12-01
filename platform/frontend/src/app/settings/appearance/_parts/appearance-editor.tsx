// This file contains Enterprise regions licensed under LICENSE_ENTERPRISE.
"use client";

import { APP_NAME_MAX_LENGTH } from "@archestra/shared";
import { type ReactNode, useEffect } from "react";
import type { UseFormReturn } from "react-hook-form";
import { SettingsBlock } from "@/components/settings/settings-block";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import config from "@/lib/config/config";
import { type AppearanceDraft, getAppNameProblem } from "./appearance-form";
import type { AppearanceSectionId } from "./appearance-pages";
import {
  BrandingAssets,
  BrandingPalette,
  type LogoField,
} from "./branding-controls";
import {
  ChatErrorSettings,
  ChatPrompts,
  ChatShortcutLinks,
} from "./chat-controls";
import { validateChatLink } from "./chat-links-editor.utils";
import { validateOnboardingWizard } from "./onboarding-wizards-editor.utils";
import { OnboardingGuide, SiteAnnouncement } from "./welcome-controls";

export function AppearanceEditor({
  id,
  form,
  canEdit,
  showErrors,
}: {
  id: AppearanceSectionId;
  form: UseFormReturn<AppearanceDraft>;
  canEdit: boolean;
  showErrors: boolean;
}) {
  const draft = form.watch();
  const change = <K extends keyof AppearanceDraft>(
    field: K,
    value: AppearanceDraft[K],
  ) => {
    if (canEdit) form.setValue(field, value as never, { shouldDirty: true });
  };
  const { errors } = form.formState;
  const { clearErrors } = form;
  useEffect(() => {
    if (id === "logos") return () => clearErrors(LOGO_FIELDS);
  }, [id, clearErrors]);
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  // Only a fully white-labeled deployment renames the built-in MCP server and
  // its tools after the app name, so only there does the help text say so.
  const renamesBuiltInTools = config.enterpriseFeatures.fullWhiteLabeling;
  // SPDX-SnippetEnd
  let content: ReactNode;
  switch (id) {
    case "brand":
      content = (
        <div className="space-y-8">
          <SettingsBlock
            title="App name"
            description={
              <span id="appearance-app-name-description">
                {renamesBuiltInTools
                  ? "Shown in the browser title, link previews, and built-in MCP server and tool names."
                  : "Shown in the browser title and link previews."}
              </span>
            }
            control={
              <div className="w-full space-y-1.5 sm:w-80">
                <Input
                  id="appearance-app-name"
                  aria-label="App name"
                  aria-describedby={
                    errors.appName
                      ? "appearance-app-name-description appearance-app-name-error"
                      : "appearance-app-name-description"
                  }
                  aria-invalid={!!errors.appName}
                  {...form.register("appName", {
                    validate: (value) => getAppNameProblem(value) ?? true,
                  })}
                  maxLength={APP_NAME_MAX_LENGTH}
                  placeholder="Default app name"
                />
                {errors.appName?.message && (
                  <p
                    id="appearance-app-name-error"
                    className="text-xs text-destructive"
                  >
                    {errors.appName.message}
                  </p>
                )}
              </div>
            }
          />
          <SettingsBlock
            title="OpenGraph description"
            description={
              <span id="appearance-description-description">
                Shown when someone shares a platform link.
              </span>
            }
            control={
              <Textarea
                id="appearance-description"
                aria-label="OpenGraph description"
                aria-describedby="appearance-description-description"
                {...form.register("ogDescription")}
                maxLength={500}
                rows={2}
                className="w-full sm:w-80"
              />
            }
          />
          <SettingsBlock
            title="Footer text"
            description={
              <span id="appearance-footer-description">
                Custom text shown in the footer alongside the version number.
              </span>
            }
            control={
              <Input
                id="appearance-footer"
                aria-label="Footer text"
                aria-describedby="appearance-footer-description"
                {...form.register("footerText")}
                maxLength={500}
                placeholder="Leave empty to show the version number"
                className="w-full sm:w-80"
              />
            }
          />
        </div>
      );
      break;
    case "theme":
      content = (
        <BrandingPalette
          value={draft.theme}
          disabled={!canEdit}
          onChange={(value) =>
            change("theme", value as AppearanceDraft["theme"])
          }
        />
      );
      break;
    case "logos":
      content = (
        <BrandingAssets
          values={draft}
          problems={Object.fromEntries(
            LOGO_FIELDS.map((field) => [field, errors[field]?.message]),
          )}
          disabled={!canEdit}
          onChange={(field, value) => change(field, value)}
          onProblem={(field, problem) => {
            if (problem)
              form.setError(field, { type: "file", message: problem });
            else form.clearErrors(field);
          }}
        />
      );
      break;
    case "placeholders":
      content = (
        <ChatPrompts
          values={draft.chatPlaceholders ?? []}
          animated={draft.animateChatPlaceholders}
          disabled={!canEdit}
          onChange={(value) => change("chatPlaceholders", value)}
          onAnimationChange={(value) =>
            change("animateChatPlaceholders", value)
          }
        />
      );
      break;
    case "links":
      content = (
        <ChatShortcutLinks
          values={draft.chatLinks ?? []}
          errors={(draft.chatLinks ?? []).map((link) =>
            validateChatLink(link, { requireComplete: showErrors }),
          )}
          disabled={!canEdit}
          onChange={(value) => change("chatLinks", value)}
        />
      );
      break;
    case "onboarding":
      content = (
        <OnboardingGuide
          wizard={draft.onboardingWizard}
          errors={validateOnboardingWizard(draft.onboardingWizard, {
            requireComplete: showErrors,
          })}
          disabled={!canEdit}
          onChange={(value) =>
            change(
              "onboardingWizard",
              value as AppearanceDraft["onboardingWizard"],
            )
          }
        />
      );
      break;
    case "support":
      content = (
        <ChatErrorSettings
          message={draft.chatErrorSupportMessage ?? ""}
          simplified={draft.slimChatErrorUi}
          disabled={!canEdit}
          onMessageChange={(value) => change("chatErrorSupportMessage", value)}
          onSimplifiedChange={(value) => change("slimChatErrorUi", value)}
        />
      );
      break;
    case "notification":
      content = (
        <SiteAnnouncement
          content={draft.notificationContent}
          expiresAt={draft.notificationExpiresAt}
          dismissible={draft.notificationDismissible}
          disabled={!canEdit}
          onChange={({ content, expiresAt, dismissible }) => {
            change("notificationContent", content);
            change("notificationExpiresAt", expiresAt);
            change("notificationDismissible", dismissible);
            change("notificationDeleted", false);
          }}
          onRemove={() => {
            change("notificationContent", "");
            change("notificationExpiresAt", null);
            change("notificationDismissible", true);
            change("notificationDeleted", true);
          }}
        />
      );
      break;
  }
  return (
    <fieldset
      disabled={!canEdit && id !== "onboarding" && id !== "notification"}
      className="min-w-0"
    >
      {content}
    </fieldset>
  );
}

const LOGO_FIELDS: LogoField[] = [
  "logo",
  "logoDark",
  "iconLogo",
  "iconLogoDark",
  "favicon",
];
