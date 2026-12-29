"use client";

import { Button } from "@/components/kit/button";
import { Dialog } from "@/components/kit/dialog";
import type { SkillUsageReference } from "@/lib/skills/skill.query";
import { SkillUsagePanel } from "./skill-usage-panel";

/**
 * Usage of a skill that has no page of its own to hold a Usage tab: one
 * served by an MCP server, or one that came with a plugin.
 */
export function SkillUsageDialog({
  skillRef,
  skillName,
  allTime,
  open,
  onOpenChange,
}: {
  skillRef: SkillUsageReference;
  skillName: string;
  allTime: { usageCount: number; lastUsedAt: string | null };
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={`${skillName} usage`}
      size="xl"
      fixedHeight
      footer={
        <Button type="button" onClick={() => onOpenChange(false)}>
          Close
        </Button>
      }
    >
      <SkillUsagePanel skillRef={skillRef} enabled={open} allTime={allTime} />
    </Dialog>
  );
}
