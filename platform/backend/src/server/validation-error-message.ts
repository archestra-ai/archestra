import { en } from "zod/locales";

/** One schema issue as fastify-type-provider-zod reports it. */
export interface RequestValidationIssue {
  /** The Zod issue code, such as `too_small`. */
  keyword: string;
  /** Where in the request part the value sits: `/name`, `/tiers/2/name`. */
  instancePath: string;
  message?: string;
  /** The rest of the Zod issue: `minimum`, `origin`, `format`, `values`... */
  params?: Record<string, unknown>;
}

/**
 * The 400 message of a request that fails its schema, as sentences a person
 * can act on. The product shows this message as it is, so it must not read
 * `body/name Too small: expected string to have >=1 characters`.
 *
 * Every sentence says where the value sits, in words, because the message is
 * also all an API client or a script gets: `/labels/0/key` reads "Key in
 * labels (item 1)". A message the schema's author wrote as a whole sentence
 * ("Role name is required") passes through; one written as a predicate ("Must
 * be a CIDR such as …") gets the field in front. A stock Zod message is
 * rewritten from the issue's own data. A value that fits no member of a
 * union is described by the member it comes closest to. A field reports its
 * first problem only, and a sentence is not repeated.
 */
export function describeRequestValidationIssues(
  issues: readonly RequestValidationIssue[],
): string {
  const sentences = describeIssues(issues);
  if (sentences.length === 0) return "The request is not valid";
  if (sentences.length === 1) return sentences[0];
  return sentences.map(endSentence).join(" ");
}

// === Internal helpers

/** One sentence per field (its first problem), none repeated. */
function describeIssues(issues: readonly RequestValidationIssue[]): string[] {
  const seenPaths = new Set<string>();
  const sentences: string[] = [];
  for (const issue of issues) {
    if (seenPaths.has(issue.instancePath)) continue;
    seenPaths.add(issue.instancePath);
    for (const sentence of describeIssue(issue)) {
      if (!sentences.includes(sentence)) sentences.push(sentence);
    }
  }
  return sentences;
}

function describeIssue(issue: RequestValidationIssue): string[] {
  const message = issue.message?.trim();
  const field = fieldLabel(issue.instancePath);
  const params = issue.params ?? {};
  // A union told apart by one field names that field and its choices itself;
  // Zod's sentence for it is not one its locale rebuilds.
  if (issue.keyword === "invalid_union" && Array.isArray(params.options)) {
    return [`${field} must be one of: ${params.options.join(", ")}`];
  }
  if (message && !isStockMessage(issue, message)) {
    return [nameTheField(message, field)];
  }

  switch (issue.keyword) {
    case "invalid_type":
      return [
        message && isStockMessageFor(issue, message, undefined)
          ? `${field} is required`
          : `${field} must be ${TYPE_NOUNS[String(params.expected)] ?? "a different kind of value"}`,
      ];
    case "too_small":
      return [
        describeSize({
          field,
          params,
          bound: "minimum",
          isListItem: endsWithIndex(issue.instancePath),
        }),
      ];
    case "too_big":
      return [describeSize({ field, params, bound: "maximum" })];
    case "invalid_format":
      return [
        `${field} must be ${FORMAT_NOUNS[String(params.format)] ?? "in the expected format"}`,
      ];
    case "invalid_value": {
      const values = Array.isArray(params.values) ? params.values : [];
      return [
        values.length > 0 && values.length <= MAX_LISTED_VALUES
          ? `${field} must be one of: ${values.join(", ")}`
          : `${field} is not one of the allowed values`,
      ];
    }
    case "unrecognized_keys": {
      const keys = Array.isArray(params.keys) ? params.keys : [];
      const where = issue.instancePath.split("/").some(Boolean)
        ? field.charAt(0).toLowerCase() + field.slice(1)
        : "this request";
      return [
        keys.length === 1
          ? `"${keys[0]}" is not a field of ${where}`
          : `These are not fields of ${where}: ${keys.join(", ")}`,
      ];
    }
    case "invalid_union": {
      const closest = closestUnionMember(issue);
      return closest.length > 0 ? closest : [`${field} is not valid`];
    }
    default:
      return [`${field} is not valid`];
  }
}

/**
 * A value that fits no member of a union carries each member's own issues.
 * The member the value comes closest to says what to fix: one whose fixed
 * `type`-like field matches is preferred, then the one with the fewest
 * problems. Its issues are described at their place inside the union's value.
 */
function closestUnionMember(issue: RequestValidationIssue): string[] {
  const members = issue.params?.errors;
  if (!Array.isArray(members)) return [];
  const described = members
    .filter((member): member is UnionMemberIssue[] => Array.isArray(member))
    .filter((member) => member.length > 0)
    .map((member) => {
      // A fixed value one step down (`type: "s3"`) that does not match means
      // the value was not meant for this member.
      const kinds = member.filter(
        (inner) =>
          inner.code === "invalid_value" &&
          inner.path?.length === 1 &&
          Array.isArray(inner.values) &&
          inner.values.length === 1,
      );
      return { issues: member, kinds, isOtherKind: kinds.length > 0 };
    });
  const candidates = [...described].sort(
    (a, b) =>
      Number(a.isOtherKind) - Number(b.isOtherKind) ||
      a.issues.length - b.issues.length,
  );
  // Meant for none of them: say which kinds there are, from every member.
  // The field that tells the members apart is the one each of them fixes.
  const kindField = described[0]?.kinds
    .map((inner) => inner.path?.[0])
    .find((key) =>
      described.every((member) =>
        member.kinds.some((inner) => inner.path?.[0] === key),
      ),
    );
  if (described.length > 1 && kindField !== undefined) {
    return describeIssues([
      {
        keyword: "invalid_value",
        instancePath: memberPath(issue.instancePath, [kindField]),
        params: {
          // Zod does not report the members in the schema's order.
          values: [
            ...new Set(
              described.flatMap((member) =>
                member.kinds
                  .filter((inner) => inner.path?.[0] === kindField)
                  .flatMap((inner) => (inner.values as unknown[]).map(String)),
              ),
            ),
          ].sort(),
        },
      },
    ]);
  }
  const closest = candidates[0];
  // A member refused the value as a whole (text where a number or text may
  // go): no single member says what to fix.
  if (!closest || closest.issues.some((inner) => !inner.path?.length)) {
    return [];
  }
  return describeIssues(
    closest.issues.map(({ code, path, message, ...params }) => ({
      keyword: String(code),
      instancePath: memberPath(issue.instancePath, path ?? []),
      message,
      params,
    })),
  );
}

/** The place of a member's issue: the union's own place, then the issue's. */
function memberPath(
  unionPath: string,
  path: ReadonlyArray<string | number>,
): string {
  return `/${[...unionPath.split("/").filter(Boolean), ...path].join("/")}`;
}

/** A Zod issue of one union member, as the union's issue carries it. */
interface UnionMemberIssue {
  code?: string;
  path?: Array<string | number>;
  message?: string;
  [key: string]: unknown;
}

/**
 * An author's message, with the field in front when the message is only a
 * predicate. "Must be …" is how schema authors here write a rule that several
 * fields share; every other message names its own subject.
 */
function nameTheField(message: string, field: string): string {
  return /^must\b/i.test(message) ? `${field} m${message.slice(1)}` : message;
}

function describeSize(args: {
  field: string;
  params: Record<string, unknown>;
  bound: "minimum" | "maximum";
  /** The value is an entry of a list: an empty one is not "required". */
  isListItem?: boolean;
}): string {
  const { field, params, bound } = args;
  const limit = params[bound];
  const inclusive = params.inclusive !== false;
  const isMinimum = bound === "minimum";
  switch (params.origin) {
    case "string":
      if (isMinimum && limit === 1) {
        return args.isListItem ? `${field} is empty` : `${field} is required`;
      }
      return `${field} must be at ${isMinimum ? "least" : "most"} ${limit} ${plural(limit, "character")}`;
    case "array":
    case "set":
      return isMinimum
        ? `${field} needs at least ${limit} ${plural(limit, "item")}`
        : `${field} can have at most ${limit} ${plural(limit, "item")}`;
    case "file":
      return `${field} is too ${isMinimum ? "small" : "large"}`;
    default:
      if (inclusive) {
        return `${field} must be at ${isMinimum ? "least" : "most"} ${limit}`;
      }
      return `${field} must be ${isMinimum ? "greater" : "less"} than ${limit}`;
  }
}

/**
 * Whether Zod wrote the message itself. The installed English locale
 * rebuilds the text from the issue, so the comparison follows Zod's wording
 * when it changes. A wrong-type message also names what it received, which
 * the issue no longer carries, so it is rebuilt for each kind of value a
 * request can hold.
 */
function isStockMessage(
  issue: RequestValidationIssue,
  message: string,
): boolean {
  if (issue.keyword === "invalid_type") {
    return REQUEST_VALUE_SAMPLES.some((sample) =>
      isStockMessageFor(issue, message, sample),
    );
  }
  return isStockMessageFor(issue, message, undefined);
}

/** Whether `message` is what Zod says about this issue for the value `input`. */
function isStockMessageFor(
  issue: RequestValidationIssue,
  message: string,
  input: unknown,
): boolean {
  try {
    const stock = stockMessage({
      ...issue.params,
      code: issue.keyword,
      input,
    } as never);
    return (typeof stock === "string" ? stock : stock?.message) === message;
  } catch {
    return false;
  }
}

const stockMessage = en().localeError;

/** One value of each kind JSON, a query string or a form can deliver. */
const REQUEST_VALUE_SAMPLES: readonly unknown[] = [
  undefined,
  null,
  "",
  0,
  Number.NaN,
  true,
  [],
  {},
];

/**
 * Where the value sits, as a person would say it: the field first, then what
 * it is inside. `/redirectUris/0` reads "Redirect URIs (item 1)",
 * `/labels/0/key` reads "Key in labels (item 1)", `/config/keyPrefix` reads
 * "Key prefix in config".
 */
function fieldLabel(instancePath: string): string {
  // Each named step with the list position that follows it, if any.
  const places: string[] = [];
  for (const step of instancePath.split("/").filter(Boolean)) {
    if (!isIndex(step)) places.push(fieldName(step));
    else if (places.length === 0) places.push(`item ${Number(step) + 1}`);
    else places[places.length - 1] += ` (item ${Number(step) + 1})`;
  }
  if (places.length === 0) return "The request";
  const label = places.reverse().join(" in ");
  return label.charAt(0).toUpperCase() + label.slice(1);
}

/** A field's name in lower-case words: `memoryLimitMiB` reads "memory limit (MiB)". */
function fieldName(step: string): string {
  // A unit at the end of the name is not a word of it.
  const unit = /(?:Mi|Gi)B$/.exec(step)?.[0];
  const words = (unit ? step.slice(0, -unit.length) : step)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((word) => ACRONYMS[word.toLowerCase()] ?? word.toLowerCase());
  return words.join(" ") + (unit ? ` (${unit})` : "");
}

function endsWithIndex(instancePath: string): boolean {
  const last = instancePath.split("/").filter(Boolean).at(-1);
  return last !== undefined && isIndex(last);
}

function isIndex(step: string): boolean {
  return /^\d+$/.test(step);
}

function plural(count: unknown, noun: string): string {
  return count === 1 ? noun : `${noun}s`;
}

function endSentence(sentence: string): string {
  return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
}

const MAX_LISTED_VALUES = 8;

const TYPE_NOUNS: Record<string, string> = {
  string: "text",
  number: "a number",
  int: "a whole number",
  boolean: "true or false",
  array: "a list",
  object: "an object",
  date: "a date",
};

const FORMAT_NOUNS: Record<string, string> = {
  url: "a valid URL",
  email: "a valid email address",
  uuid: "a valid ID",
  guid: "a valid ID",
  datetime: "a date and time such as 2030-01-31T09:00:00Z",
  date: "a date such as 2030-01-31",
  time: "a time such as 09:00:00",
  ipv4: "an IPv4 address",
  ipv6: "an IPv6 address",
  cidrv4: "an IPv4 range such as 203.0.113.0/24",
  cidrv6: "an IPv6 range such as 2001:db8::/32",
};

/** Words that keep their own capitals inside a field name. */
const ACRONYMS: Record<string, string> = {
  id: "ID",
  ids: "IDs",
  url: "URL",
  urls: "URLs",
  uri: "URI",
  uris: "URIs",
  api: "API",
  cidr: "CIDR",
  cidrs: "CIDRs",
  cpu: "CPU",
  ip: "IP",
  llm: "LLM",
  mcp: "MCP",
  oauth: "OAuth",
  oidc: "OIDC",
  saml: "SAML",
  sso: "SSO",
};
