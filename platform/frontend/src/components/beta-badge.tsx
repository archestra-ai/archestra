import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils/tailwind";

/** The small chip beside the name of a feature in beta. */
export function BetaBadge({ className }: { className?: string }) {
  return (
    <Badge size="xs" variant="secondary" className={cn("shrink-0", className)}>
      Beta
    </Badge>
  );
}
