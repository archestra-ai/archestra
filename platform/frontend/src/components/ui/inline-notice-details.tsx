export type InlineNoticeDetailsProps = {
  children: string;
  className?: string;
  /** What the toggle shows and hides, as in "Show full error". */
  label?: string;
  /** Show diagnostics without a toggle below the sm breakpoint. */
  expandOnMobile?: boolean;
};

/**
 * The exact text behind an `<InlineNotice>` — a server's raw error, a
 * provider's response — collapsed behind a "Show details" toggle so the
 * notice stays one line tall until someone asks for it.
 *
 * Place it as a direct child of the notice (a fragment or a condition around
 * it is fine). The notice renders it: the toggle under the message, in line
 * with the text, and the opened text on a row of its own below, in monospace,
 * coloured by the notice's variant. On its own it renders nothing.
 */
export function InlineNoticeDetails(_props: InlineNoticeDetailsProps) {
  return null;
}
