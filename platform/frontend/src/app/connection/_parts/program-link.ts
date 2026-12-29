/**
 * Opens an `archestra://` link from a hidden frame, so that the page stays
 * whatever the browser makes of the link: a page that itself goes to a link
 * no program takes can end on the browser's error page. The browser asks to
 * open the app for the frame's link as it does for the page's own, and the
 * click lets the frame start it. The frame goes after a while; a question the
 * browser still shows stays.
 */
export function openProgramLink(link: string) {
  const frame = document.createElement("iframe");
  frame.hidden = true;
  frame.src = link;
  document.body.append(frame);
  window.setTimeout(() => frame.remove(), 10_000);
}

/** A link in a line of muted text. */
export const TEXT_LINK =
  "rounded-sm underline decoration-muted-foreground/40 underline-offset-4 hover:text-foreground hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none";

/** A command wraps at its box's width, clear of the Copy button. */
export const WRAPPED_COMMAND =
  "[&>pre]:whitespace-pre-wrap [&>pre]:[overflow-wrap:anywhere]";
