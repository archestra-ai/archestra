import { createLucideIcon } from "lucide-react";
import { cn } from "@/lib/utils/tailwind";
import styles from "./nocturne-icon.module.css";

/** A spinning top, drawn with the same stroke as the lucide icons beside it. */
export const NocturneIcon = createLucideIcon("Nocturne", [
  [
    "path",
    {
      key: "stem-and-disc",
      d: "M12 2v6c0 3-1.5 4-4 4.7L3 14c-1 .3-1 1.8 0 2h18c1-.2 1-1.7 0-2l-5-1.3c-2.5-.7-4-1.7-4-4.7",
    },
  ],
  ["path", { key: "point", d: "M7 16c2.5 1 3 3 5 6 2-3 2.5-5 5-6" }],
]);

/** The top, spinning. It stands still for readers who asked for reduced motion. */
export function NocturneSpinningIcon({ className }: { className?: string }) {
  return (
    <NocturneIcon className={cn(styles.wobble, className)}>
      <path className={styles.mark} d="M11 14.5h2" />
    </NocturneIcon>
  );
}
