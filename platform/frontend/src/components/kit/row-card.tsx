import type { ReactNode } from "react";
import { RowList } from "@/components/kit/row-list";
import { cn } from "@/lib/utils/tailwind";

/**
 * A card of rows separated by rules: Connect's base URL, key and guide;
 * Personal Settings' password, two-factor and roles. The same surface as
 * `RowList`, for rows that are a name over a value.
 */
export function RowCard({ children }: { children: ReactNode }) {
  return <RowList>{children}</RowList>;
}

/**
 * One row of a `RowCard`: a name, its value below it, and the row's actions
 * on the right. `mono` sets the value in code type, for URLs and secrets.
 * The value is one line cut off with "…"; `wrap` lets it run onto more lines,
 * for a value that is chips or a sentence.
 */
export function CardRow({
  label,
  value,
  mono,
  wrap = false,
  actions,
}: {
  label: string;
  value: ReactNode;
  mono?: boolean;
  wrap?: boolean;
  actions?: ReactNode;
}) {
  return (
    <div className="flex min-h-14 items-center gap-3 px-4 py-3">
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium">{label}</p>
        <div
          className={cn(
            "mt-1 text-muted-foreground",
            !wrap && "truncate",
            mono ? "font-mono text-sm" : "text-sm",
          )}
        >
          {value}
        </div>
      </div>
      {actions && (
        <div className="flex shrink-0 items-center gap-1">{actions}</div>
      )}
    </div>
  );
}
