"use client";

import { Tag } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { UnstyledButton } from "@/components/ui/unstyled-button";

interface Label {
  key: string;
  value: string;
}

interface LabelTagsProps {
  labels: Label[];
}

export function LabelTags({ labels }: LabelTagsProps) {
  if (!labels || labels.length === 0) return null;

  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <UnstyledButton
            type="button"
            className="inline-flex shrink-0"
            aria-label={`View ${labels.length} ${labels.length === 1 ? "label" : "labels"}`}
            onClick={(event) => event.stopPropagation()}
          >
            <Tag className="h-4 w-4 text-muted-foreground" />
          </UnstyledButton>
        </TooltipTrigger>
        <TooltipContent>
          <div className="flex flex-wrap gap-1 max-w-xs">
            {labels.map((label) => (
              <Badge
                key={label.key}
                variant="secondary"
                className="block max-w-full shrink rounded-md text-left text-xs whitespace-normal [overflow-wrap:anywhere]"
              >
                <span className="font-semibold">{label.key}:</span>
                <span className="ml-1">{label.value}</span>
              </Badge>
            ))}
          </div>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
