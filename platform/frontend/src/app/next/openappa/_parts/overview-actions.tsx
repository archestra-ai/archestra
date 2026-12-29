"use client";

import { Settings } from "lucide-react";
import { useOpenAppaSetupState } from "@/app/openappa/_parts/use-openappa-setup-state";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { Tooltip } from "@/components/kit/tooltip";
import Link from "@/components/link";
import { useHasPermissions } from "@/lib/auth/auth.query";
import type { GuardrailsMode } from "@/lib/guardrails-deployment.query";

const MODE: Record<
  GuardrailsMode,
  { label: string; hint: string; tone: "neutral" | "warning" | "success" }
> = {
  off: {
    label: "Enforcement off",
    hint: "Your policy isn't applied, so agents can call any tool.",
    tone: "neutral",
  },
  observe: {
    label: "Observe only",
    hint: "Every tool call is checked and recorded, but calls your policy would block still run.",
    tone: "warning",
  },
  enforce: {
    label: "Enforcement on",
    hint: "Every tool call is checked against your policy before it runs.",
    tone: "success",
  },
};

/**
 * The Overview's actions: the mode Guardrails run in, and the way to the
 * Guardrails settings, where the mode and Git sync are set.
 */
export function OverviewActions() {
  const { mode } = useOpenAppaSetupState();
  const { data: canManage } = useHasPermissions({
    organizationSettings: ["update"],
  });
  const state = mode ? MODE[mode] : null;
  return (
    <>
      {state && (
        <Tooltip content={state.hint}>
          {/* On a phone the bar fits only the title and Settings. */}
          <span className="hidden rounded-md sm:inline-flex">
            <Chip
              tone={state.tone}
              dot={mode === "off" ? "hollow" : true}
              size="md"
            >
              {state.label}
            </Chip>
          </span>
        </Tooltip>
      )}
      {canManage && (
        <Button asChild>
          <Link href="/settings/guardrails">
            <Settings aria-hidden />
            <span>Settings</span>
          </Link>
        </Button>
      )}
    </>
  );
}
