import * as devRuntime from "react/jsx-dev-runtime";
import * as runtime from "react/jsx-runtime";

/**
 * The JSX runtime of `/next` page files, which `not-kit-plugin.ts` points
 * there. It adds a class to every element a page styles itself, so the
 * "Not kit" marker can outline it: a page lays kit components out, and the
 * kit decides how they look.
 *
 * It is a class, not a data attribute, because it has to reach the element
 * the same way the styling does: a kit component passes `className` on, and
 * may drop any other prop.
 */
export const Fragment = runtime.Fragment;

export const jsx: typeof runtime.jsx = (type, props, key) =>
  runtime.jsx(type, markOwnLook(props), key);

export const jsxs: typeof runtime.jsxs = (type, props, key) =>
  runtime.jsxs(type, markOwnLook(props), key);

export const jsxDEV: typeof devRuntime.jsxDEV = (type, props, ...rest) =>
  devRuntime.jsxDEV(type, markOwnLook(props), ...rest);

/** On an element whose page sets its font, text size, border or background. */
export const OWN_LOOK_CLASS = "not-kit-look";

/**
 * On an element whose page sets its height, padding or text colour. Plain
 * layout markup does that all the time, so it counts on kit elements only.
 */
export const OWN_BOX_CLASS = "not-kit-box";

/** `className` with the marker classes its own classes call for. */
export function markClassName(className: string): string {
  const known = marked.get(className);
  if (known !== undefined) return known;
  const utilities = className.split(/\s+/).filter(Boolean).map(utilityOf);
  const result = [
    className,
    utilities.some((name) => OWN_LOOK.test(name)) && OWN_LOOK_CLASS,
    utilities.some(isOwnBox) && OWN_BOX_CLASS,
  ]
    .filter(Boolean)
    .join(" ");
  marked.set(className, result);
  return result;
}

// === Internal helpers

const marked = new Map<string, string>();

const TEXT_SIZE = /^text-(?:xs|sm|base|lg|\d*xl|\[[\d.]+(?:px|r?em)\])(?:\/|$)/;

const OWN_LOOK = new RegExp(
  [
    TEXT_SIZE.source,
    "^(?:font|leading|tracking|bg|shadow|ring|divide)-",
    "^(?:border|rounded)(?:-|$)",
    "^(?:shadow|ring|italic|uppercase|lowercase|capitalize|underline)$",
  ].join("|"),
);

const BOX = /^(?:h|min-h|max-h|size|p|px|py|pt|pr|pb|pl|ps|pe)-/;

/** `text-` utilities that place text rather than colour it. */
const TEXT_LAYOUT =
  /^text-(?:left|center|right|justify|start|end|wrap|nowrap|balance|pretty|ellipsis|clip)$/;

function isOwnBox(name: string): boolean {
  if (BOX.test(name)) return true;
  return (
    name.startsWith("text-") && !TEXT_SIZE.test(name) && !TEXT_LAYOUT.test(name)
  );
}

/** `md:hover:!text-sm` is `text-sm`; a colon inside brackets is no variant. */
function utilityOf(token: string): string {
  let depth = 0;
  let start = 0;
  for (let index = 0; index < token.length; index++) {
    const char = token[index];
    if (char === "[" || char === "(") depth++;
    else if (char === "]" || char === ")") depth--;
    else if (char === ":" && depth === 0) start = index + 1;
  }
  return token.slice(start).replace(/^[!-]+|!$/g, "");
}

/** Every class prop counts: `className`, `triggerClassName`. */
function markOwnLook<Props>(props: Props): Props {
  const changes: Record<string, string> = {};
  for (const [name, value] of Object.entries(props ?? {})) {
    if (typeof value !== "string" || !/^className$|ClassName$/.test(name)) {
      continue;
    }
    const withMarks = markClassName(value);
    if (withMarks !== value) changes[name] = withMarks;
  }
  return Object.keys(changes).length > 0 ? { ...props, ...changes } : props;
}
