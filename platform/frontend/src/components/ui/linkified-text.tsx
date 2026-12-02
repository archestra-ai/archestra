import type { ReactNode } from "react";

const URL_REGEX = /(https?:\/\/[^\s,)}\]>]+)/g;

/**
 * Renders text with URLs automatically converted to clickable links
 * that open in a new tab. Pass as children to any text container.
 *
 * Punctuation that ends the sentence a URL closes ("…at https://x.test/a.")
 * stays outside the link, so the link opens the address and not the address
 * plus a full stop.
 */
export function LinkifiedText({ children }: { children: string }) {
  // A split on one capture group puts the matches at the odd indices.
  const parts = children.split(URL_REGEX);
  const result: ReactNode[] = [];

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (i % 2 === 0) {
      result.push(part);
      continue;
    }
    const trailing = part.match(TRAILING_PUNCTUATION)?.[0] ?? "";
    const url = trailing ? part.slice(0, -trailing.length) : part;
    result.push(
      <a
        key={i}
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        className="text-primary underline hover:no-underline"
      >
        {url}
      </a>,
    );
    if (trailing) result.push(trailing);
  }

  return <>{result}</>;
}

const TRAILING_PUNCTUATION = /[.!?:;'"]+$/;
