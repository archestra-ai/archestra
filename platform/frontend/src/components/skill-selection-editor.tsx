"use client";

import { BookOpen, TriangleAlert, X } from "lucide-react";
import { useState } from "react";
import {
  AssignmentCombobox,
  type AssignmentComboboxItem,
} from "@/components/ui/assignment-combobox";
import { Button } from "@/components/ui/button";
import { ExpandableText } from "@/components/ui/expandable-text";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { cn } from "@/lib/utils/tailwind";

export interface SkillSelectionItem extends AssignmentComboboxItem {
  id: string;
  name: string;
  removeLabel?: string;
}

interface SkillSelectionEditorProps {
  items: SkillSelectionItem[];
  selectedIds: string[];
  onSelectionChange: (ids: string[]) => void;
  tone?: "assign" | "exclude";
  onSearchChange?: (query: string) => void;
  isSearching?: boolean;
  placeholder?: string;
  emptyMessage?: string;
  testId?: string;
}

/**
 * Shared skill picker used by both MCP publication and internal-agent
 * activation. Source-specific authorization and display rules are projected
 * into `items` by the caller; this component owns only the common interaction.
 */
export function SkillSelectionEditor({
  items,
  selectedIds,
  onSelectionChange,
  tone = "assign",
  onSearchChange,
  isSearching = false,
  placeholder = "Search skills...",
  emptyMessage = "No skills found.",
  testId,
}: SkillSelectionEditorProps) {
  const handleToggle = (skillId: string) => {
    if (selectedIds.includes(skillId)) {
      onSelectionChange(selectedIds.filter((id) => id !== skillId));
    } else {
      onSelectionChange([...selectedIds, skillId]);
    }
  };

  const selectedSkills = items.filter((skill) =>
    selectedIds.includes(skill.id),
  );

  return (
    <div className="flex flex-wrap gap-2">
      {selectedSkills.map((skill) => (
        <SkillPill
          key={skill.id}
          skill={skill}
          tone={tone}
          onRemove={() => handleToggle(skill.id)}
        />
      ))}
      <AssignmentCombobox
        items={items}
        selectedIds={selectedIds}
        onToggle={handleToggle}
        label={tone === "exclude" ? "Disable Skill" : undefined}
        onSearchChange={onSearchChange}
        isSearching={isSearching}
        placeholder={placeholder}
        emptyMessage={emptyMessage}
        testId={testId}
      />
    </div>
  );
}

interface SkillPillProps {
  skill: SkillSelectionItem;
  tone: "assign" | "exclude";
  onRemove: () => void;
}

/** A selected skill's chip, with a popover of its details — the skill
 * counterpart of `SubagentPill` in `agent-form.tsx`, reusing the same
 * trigger/content shape so both dropdowns behave identically. */
function SkillPill({ skill, tone, onRemove }: SkillPillProps) {
  const [open, setOpen] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen} modal>
      <div className="flex items-center">
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="max-w-[260px] rounded-r-none border-r-0 text-xs"
          >
            <span
              className={cn(
                "h-2 w-2 shrink-0 rounded-full",
                tone === "exclude"
                  ? "bg-red-500"
                  : skill.disabledReason
                    ? "bg-amber-500"
                    : "bg-green-500",
              )}
            />
            {skill.icon ?? <BookOpen className="h-3 w-3 shrink-0" />}
            <span
              className={cn(
                "truncate font-medium",
                skill.disabledReason && "text-muted-foreground line-through",
              )}
            >
              {skill.name}
            </span>
          </Button>
        </PopoverTrigger>
        <Button
          type="button"
          variant="outline"
          size="icon-sm"
          className="rounded-l-none text-muted-foreground hover:text-destructive"
          onClick={onRemove}
          aria-label={skill.removeLabel ?? `Remove ${skill.name}`}
        >
          <X className="h-3 w-3" />
        </Button>
      </div>
      <PopoverContent
        className="w-[300px] max-w-[calc(100vw-2rem)] p-0"
        side="bottom"
        align="start"
        sideOffset={6}
        avoidCollisions
        collisionPadding={16}
      >
        <div className="flex items-start justify-between gap-2 px-3 py-2.5">
          <div className="min-w-0 flex-1">
            <h4 className="truncate text-sm font-semibold">{skill.name}</h4>
            {skill.description && (
              <ExpandableText
                text={skill.description}
                maxLines={2}
                className="mt-0.5 text-xs text-muted-foreground"
              />
            )}
          </div>
          <Button
            variant="ghost"
            size="icon-xs"
            className="-mr-1 shrink-0"
            onClick={() => setOpen(false)}
            aria-label="Close"
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
        {(skill.badge || skill.disabledReason) && (
          <div className="space-y-1 border-t bg-muted/30 px-3 py-2 text-xs">
            {skill.badge && (
              <p className="flex items-center gap-1.5 text-muted-foreground">
                {skill.icon}
                <span className="truncate">{skill.badge}</span>
              </p>
            )}
            {skill.disabledReason && (
              <p className="flex items-start gap-1.5 text-amber-600 dark:text-amber-500">
                <TriangleAlert className="mt-px h-3.5 w-3.5 shrink-0" />
                <span>{skill.disabledReason}</span>
              </p>
            )}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
