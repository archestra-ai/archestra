export type TerminalDimensions = {
  cols: number;
  rows: number;
};

/**
 * xterm may report NaN or a technically positive but unusably tiny grid while
 * a newly-mounted tab or responsive panel is still being laid out. Writing a
 * TUI frame at that transient size permanently bakes the early wraps into its
 * scrollback, even after the terminal is fitted to its real dimensions.
 */
export function isUsableTerminalDimensions(
  dimensions: TerminalDimensions | undefined,
): dimensions is TerminalDimensions {
  return (
    dimensions !== undefined &&
    Number.isInteger(dimensions.cols) &&
    dimensions.cols >= 20 &&
    Number.isInteger(dimensions.rows) &&
    dimensions.rows >= 5
  );
}

type DisposableTerminal = {
  readonly element: HTMLElement | undefined;
  readonly modes: { readonly mouseTrackingMode: string };
  dispose(): void;
};

/**
 * Dispose an xterm terminal without leaving its mouse listeners on the page.
 *
 * While a program in the terminal tracks the mouse (vim, htop, tmux), a mouse
 * press in the terminal adds `mouseup`/`mousemove` listeners to the document
 * that xterm (6.0) removes only on the next mouse release. A terminal disposed
 * before that release (closing the dialog, leaving the page) leaves them
 * behind, and every later click anywhere throws "Cannot read properties of
 * undefined (reading 'dimensions')" from the disposed renderer. A release
 * sent while the terminal is still alive lets xterm remove them itself.
 *
 * The release goes to the document, where those listeners are. React disposes
 * the terminal from an effect cleanup, which on unmount runs after the element
 * has left the page, and a release sent from a detached element never bubbles
 * up to the document.
 */
export function disposeTerminal(terminal: DisposableTerminal): void {
  if (terminal.element && terminal.modes.mouseTrackingMode !== "none") {
    terminal.element.ownerDocument.dispatchEvent(
      new MouseEvent("mouseup", { bubbles: true, buttons: 0 }),
    );
  }
  terminal.dispose();
}
