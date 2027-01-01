import type { ComponentProps } from "react";
import Link from "@/components/link";

/**
 * A link that stands on its own beside other text, such as "In My Gateway"
 * next to a section's title: 14px, in the link colour.
 */
export function TextLink(
  props: Omit<ComponentProps<typeof Link>, "className">,
) {
  return (
    <Link
      data-kit
      data-slot="text-link"
      {...props}
      className="text-sm text-link underline-offset-4 hover:underline"
    />
  );
}
