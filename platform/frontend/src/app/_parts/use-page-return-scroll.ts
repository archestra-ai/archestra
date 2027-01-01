import { useEffect, useRef } from "react";

/**
 * Puts a page back where it was scrolled when the reader returns to it from
 * chat. `href` is the page on screen; `onChat` whether that is a chat page.
 */
export function usePageReturnScroll({
  selector,
  href,
  onChat,
}: {
  selector: string;
  href: string;
  onChat: boolean;
}) {
  const left = useRef({ href: "", scrollTop: 0 });
  useEffect(() => {
    if (onChat) return;
    const area = document.querySelector(selector);
    if (!area) return;
    const target = left.current.href === href ? left.current.scrollTop : 0;
    left.current = { href, scrollTop: target };
    let frame = 0;
    const startedAt = performance.now();
    // The page's rows can take a moment to be tall enough to scroll to.
    const restore = () => {
      area.scrollTo({ top: target });
      const reached = Math.abs(area.scrollTop - target) < 2;
      if (!reached && performance.now() - startedAt < RESTORE_MS) {
        frame = requestAnimationFrame(restore);
      } else {
        frame = 0;
      }
    };
    if (target > 0) frame = requestAnimationFrame(restore);
    const stop = () => {
      cancelAnimationFrame(frame);
      frame = 0;
    };
    const remember = () => {
      if (!frame) left.current = { href, scrollTop: area.scrollTop };
    };
    area.addEventListener("scroll", remember, { passive: true });
    // The reader's own scrolling wins.
    area.addEventListener("wheel", stop, { passive: true });
    area.addEventListener("touchstart", stop, { passive: true });
    return () => {
      stop();
      area.removeEventListener("scroll", remember);
      area.removeEventListener("wheel", stop);
      area.removeEventListener("touchstart", stop);
    };
  }, [selector, href, onChat]);
}

// === Internal helpers

const RESTORE_MS = 1500;
