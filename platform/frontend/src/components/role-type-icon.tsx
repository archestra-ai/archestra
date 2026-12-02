"use client";

import { Shield } from "lucide-react";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils/tailwind";

type RoleTypeIconProps = {
  predefined: boolean;
  className?: string;
  withTooltip?: boolean;
};

type RoleOptionLabelProps = {
  predefined: boolean;
  /**
   * The role's name as it should read. It is shown as given: a custom role
   * keeps the capitalisation its author typed ("iOS devs").
   */
  label: string;
  className?: string;
  iconClassName?: string;
  withTooltip?: boolean;
};

export function RoleTypeIcon({
  predefined,
  className,
  withTooltip = false,
}: RoleTypeIconProps) {
  const icon = (
    <Shield
      className={cn(
        "h-4 w-4 shrink-0",
        predefined ? "text-primary" : "text-muted-foreground",
        className,
      )}
    />
  );

  if (!withTooltip) {
    return icon;
  }

  return (
    <Tooltip>
      <TooltipTrigger asChild>{icon}</TooltipTrigger>
      <TooltipContent>
        {predefined ? "Built-in role" : "Custom role"}
      </TooltipContent>
    </Tooltip>
  );
}

export function RoleOptionLabel({
  predefined,
  label,
  className,
  iconClassName,
  withTooltip = false,
}: RoleOptionLabelProps) {
  return (
    <span className={cn("flex min-w-0 items-center gap-2", className)}>
      <RoleTypeIcon
        predefined={predefined}
        className={iconClassName}
        withTooltip={withTooltip}
      />
      <span className="min-w-0 truncate">{label}</span>
    </span>
  );
}
