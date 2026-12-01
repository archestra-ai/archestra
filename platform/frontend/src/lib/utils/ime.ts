import type { KeyboardEvent as ReactKeyboardEvent } from "react";

/**
 * Whether a `keydown` event is part of an active Input Method Editor (IME)
 * composition session (e.g. Japanese, Chinese, or Korean candidate selection).
 *
 * Pairs `KeyboardEvent.isComposing` with `keyCode === 229` (`VK_PROCESSKEY`) to
 * cover Safari's `compositionend` / `keydown` delivery-order quirk (WebKit bug
 * 165004), where `isComposing` is already `false` on the confirming `Enter`
 * keystroke while `keyCode` remains `229`.
 */
export function isImeComposing(
  event: KeyboardEvent | ReactKeyboardEvent,
): boolean {
  const native = "nativeEvent" in event ? event.nativeEvent : event;
  return native.isComposing || native.keyCode === 229;
}
