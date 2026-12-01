interface WebOrigin {
  readonly opaque: boolean;
  isSameOrigin(other: WebOrigin): boolean;
}

interface WebOriginConstructor {
  from(value: unknown): WebOrigin;
}

/**
 * Checks whether a candidate URL string, `URL`, or `<a>` element shares the
 * exact tuple origin of the current `window`.
 *
 * Uses the platform `Origin` API (`Origin.from()`) when available and falls
 * back to `new URL()` while explicitly rejecting `"null"` serialized opaque
 * origins (`data:`, `mailto:`, or sandboxed iframes) so two unrelated opaque
 * contexts never compare equal.
 */
export function isSameWindowOrigin(
  candidate: string | URL | HTMLAnchorElement,
): boolean {
  if (typeof window === "undefined") return false;
  try {
    const originApi = (
      globalThis as unknown as { Origin?: WebOriginConstructor }
    ).Origin;
    if (originApi && typeof originApi.from === "function") {
      // Pass `window` rather than `window.location`: `Location` does not define
      // HTML origin-extraction steps and throws a TypeError in `Origin.from()`.
      const currentOrigin = originApi.from(window);
      const targetInput =
        typeof candidate === "string"
          ? new URL(candidate, window.location.href)
          : candidate;
      const targetOrigin = originApi.from(targetInput);
      return !targetOrigin.opaque && targetOrigin.isSameOrigin(currentOrigin);
    }

    const rawHref = typeof candidate === "string" ? candidate : candidate.href;
    const candidateUrl = new URL(rawHref, window.location.href);
    return (
      candidateUrl.origin !== "null" &&
      window.location.origin !== "null" &&
      candidateUrl.origin === window.location.origin
    );
  } catch {
    return false;
  }
}
