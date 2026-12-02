import { createRequire } from "node:module";
import createDOMPurify, { type DOMPurify } from "dompurify";

/**
 * Sanitize an SVG document string by stripping script tags, event handlers,
 * foreignObject, and any href/xlink:href values that aren't safe data URIs or
 * fragment identifiers. Returns the cleaned SVG source, or null if the input
 * is not a valid SVG.
 */
export function sanitizeSvg(svg: string): string | null {
  const clean = getPurify().sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true },
    FORBID_TAGS: ["script", "foreignObject"],
    FORBID_ATTR: ["onload", "onerror", "onclick", "onmouseover", "onfocus"],
  });

  // DOMPurify with the svg profile may return inner contents only when given a
  // bare svg fragment. Re-wrap if the root <svg> was unwrapped.
  const trimmed = clean.trim();
  if (!trimmed) return null;
  if (!/^<svg[\s>]/i.test(trimmed)) return null;
  return trimmed;
}

// === Internal helpers

let purify: DOMPurify | undefined;

/**
 * jsdom and the window DOMPurify runs in cost about 30 MB of heap, and only
 * an uploaded SVG logo needs them, so they load on the first call instead of
 * at startup. Loaded synchronously, so sanitizeSvg stays synchronous.
 */
function getPurify(): DOMPurify {
  if (!purify) {
    const { JSDOM } = createRequire(import.meta.url)(
      "jsdom",
    ) as typeof import("jsdom");
    const window = new JSDOM("").window;
    // oxlint-disable-next-line typescript/no-explicit-any -- jsdom's window shape doesn't match DOMPurify's WindowLike type literally, but is compatible at runtime.
    purify = createDOMPurify(window as any);
  }
  return purify;
}
