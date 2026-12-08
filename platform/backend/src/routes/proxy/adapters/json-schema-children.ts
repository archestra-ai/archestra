type SchemaObject = Record<string, unknown>;

// keywords whose value is a single subschema (recurse only when it is an object)
const SINGLE_SUBSCHEMA_KEYS = [
  "additionalProperties",
  "unevaluatedProperties",
  "propertyNames",
  "contains",
  "not",
  "if",
  "then",
  "else",
  "unevaluatedItems",
] as const;

// keywords whose value is a map of named subschemas
const SUBSCHEMA_MAP_KEYS = [
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
  // draft-07 `dependencies` may hold subschemas (or property-name arrays, which
  // pass through the walk unchanged)
  "dependencies",
] as const;

// keywords whose value is an array of subschemas
const SUBSCHEMA_ARRAY_KEYS = [
  "anyOf",
  "oneOf",
  "allOf",
  "prefixItems",
] as const;

/**
 * Replace only child schemas on a caller-owned node (typically a shallow copy).
 * Property names, examples, defaults and other data are not schema nodes.
 */
export function mapJsonSchemaChildren(
  node: SchemaObject,
  mapChild: (schema: unknown, keyword: string) => unknown,
): void {
  for (const key of SUBSCHEMA_MAP_KEYS) {
    const map = node[key];
    if (isSchemaObject(map)) {
      node[key] = Object.fromEntries(
        Object.entries(map).map(([name, child]) => [
          name,
          mapChild(child, key),
        ]),
      );
    }
  }

  for (const key of SUBSCHEMA_ARRAY_KEYS) {
    const array = node[key];
    if (Array.isArray(array)) {
      node[key] = array.map((child) => mapChild(child, key));
    }
  }

  // Draft-07 tuple forms can have a list of child schemas.
  for (const key of ["items", "additionalItems"] as const) {
    const value = node[key];
    if (Array.isArray(value)) {
      node[key] = value.map((child) => mapChild(child, key));
    } else if (isSchemaObject(value)) {
      node[key] = mapChild(value, key);
    }
  }

  for (const key of SINGLE_SUBSCHEMA_KEYS) {
    const value = node[key];
    if (isSchemaObject(value)) {
      node[key] = mapChild(value, key);
    }
  }
}

function isSchemaObject(value: unknown): value is SchemaObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
