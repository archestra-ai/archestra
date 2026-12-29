// Project-specific oxlint rules. Loaded through `jsPlugins` in
// `platform/.oxlintrc.json`; each rule is scoped to its files there.

const ICON_BUTTON_SIZES = new Set(["icon", "icon-sm", "icon-xs", "icon-lg"]);

const RAW_BUTTON_MESSAGE =
  "Use <Button> from @/components/ui/button with a standard size instead of a raw <button>. For a clickable row, card, or tile that is not a button visually, use <UnstyledButton> from @/components/ui/unstyled-button.";

const HOOK_FILE_MESSAGE =
  "Name hooks by their export, `use-<thing>.ts`, beside the feature that uses them; promote to `lib/hooks/` when a second feature imports it. The `.hook.ts` suffix is retired. See `platform/frontend/AGENTS.md`, Conventions.";

const ROUTE_FOLDER_MESSAGE =
  "Route-private folders are named `_parts/` (not `_components/`). Rename this folder. See `platform/frontend/AGENTS.md`, Conventions.";

const TRANSLATE_CRASH =
  "crashes React when the page is machine-translated (Chrome translate re-parents text nodes, facebook/react#11538)";

/** Visit `node` and every descendant, stopping early when `visit` returns true. */
function some(node, visit) {
  if (!node || typeof node.type !== "string") return false;
  if (visit(node)) return true;
  for (const key in node) {
    if (key === "parent") continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const child of value) if (some(child, visit)) return true;
    } else if (value && typeof value.type === "string") {
      if (some(value, visit)) return true;
    }
  }
  return false;
}

const isJsxElement = (node) => node.type === "JSXElement";
const isJsxElementOrFragment = (node) =>
  node.type === "JSXElement" || node.type === "JSXFragment";

function hasAncestor(node, type) {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (cur.type === type) return true;
  }
  return false;
}

function elementName(openingElement) {
  const { name } = openingElement;
  return name.type === "JSXIdentifier" ? name.name : null;
}

/** True when any identifier inside the attributes is one of `names`. */
function attributesMention(attributes, names) {
  return attributes.some((attribute) =>
    some(
      attribute,
      (node) =>
        (node.type === "JSXIdentifier" || node.type === "Identifier") &&
        names.has(node.name),
    ),
  );
}

function reportOncePerFile(context, message) {
  return {
    Program(node) {
      const anchor =
        node.body.find((statement) => statement.type === "ImportDeclaration") ??
        node;
      context.report({ node: anchor, message });
    },
  };
}

// --- design-arena ----------------------------------------------------------
// Design-arena prototypes live under `__arena__` and must not be committed.
const noDesignArenaImport = {
  create(context) {
    return {
      ImportDeclaration(node) {
        if (
          node.specifiers.length > 0 &&
          node.source.value.includes("__arena__")
        ) {
          context.report({
            node: node.source,
            message: "design-arena: do not commit",
          });
        }
      },
    };
  },
};

// --- hook file naming ------------------------------------------------------
// Hooks are named after their export, `use-<thing>.ts`, and live beside the
// feature that uses them; a hook that a second feature imports moves to
// `lib/hooks/`. The older `<thing>.hook.ts` suffix is retired: the same hook
// could be found under either name, and `.hook` said nothing about which hook
// the file exported. Reports once per file: rename the file.
const hookFileName = {
  create(context) {
    if (!/\.hook(\.test)?\.tsx?$/.test(context.filename)) return {};
    return reportOncePerFile(context, HOOK_FILE_MESSAGE);
  },
};

// --- route-private folder naming -------------------------------------------
// Folders under `src/app` that start with `_` are opted out of routing, and
// this app keeps the components, hooks, utils and types that belong to one
// route in such a folder. The name is `_parts/`, not `_components/`. Reports
// once per file: rename the folder.
const routePrivateFolder = {
  create(context) {
    const path = context.filename.replaceAll("\\", "/");
    const marker = "/src/app/";
    const start = path.indexOf(marker);
    if (start === -1) return {};
    const folders = path
      .slice(start + marker.length)
      .split("/")
      .slice(0, -1);
    const wronglyNamed =
      folders.some((folder) => folder.startsWith("_")) &&
      !folders.includes("_parts") &&
      !path.includes("/__mocks__/");
    if (!wronglyNamed) return {};
    return reportOncePerFile(context, ROUTE_FOLDER_MESSAGE);
  },
};

// --- accessibility: icon-only buttons need a name --------------------------
// Icon-only buttons render no readable text, so without a name they are
// invisible to screen-reader and voice-control users — a WCAG 2.2 SC 4.1.2
// (Name, Role, Value) / 1.1.1 (Non-text Content) failure. The built-in a11y
// rules cannot detect this, because they do not reason about an element's
// computed accessible name.
//
// Two shapes are covered:
//   1. The shadcn `<Button>` at an icon size whose content includes an icon
//      (a self-closing JSX element).
//   2. A native `<button>` whose SOLE child is an icon. A native `<button>`
//      with an icon AND visible text is named by its text and is not flagged.
//
// A button counts as named when it carries `aria-label`, `aria-labelledby`, or
// `title`, contains a visually-hidden `className="sr-only"` child, or (shadcn
// only) uses `asChild` to delegate rendering to a child that carries the name.
const NAMING_ATTRIBUTES = new Set(["aria-label", "aria-labelledby", "title"]);
const SHADCN_NAMING_ATTRIBUTES = new Set([...NAMING_ATTRIBUTES, "asChild"]);

const isSelfClosingElement = (node) =>
  node.type === "JSXElement" && node.openingElement.selfClosing;

const isSrOnlyClassName = (node) =>
  node.type === "JSXAttribute" &&
  node.name.type === "JSXIdentifier" &&
  node.name.name === "className" &&
  node.value?.type === "Literal" &&
  node.value.value === "sr-only";

const iconButtonAriaLabel = {
  create(context) {
    return {
      JSXElement(node) {
        const opening = node.openingElement;
        if (opening.selfClosing) return;
        const name = elementName(opening);
        const attributes = opening.attributes;

        if (name === "Button") {
          const iconSized = attributes.some(
            (attribute) =>
              attribute.type === "JSXAttribute" &&
              attribute.name.type === "JSXIdentifier" &&
              attribute.name.name === "size" &&
              attribute.value?.type === "Literal" &&
              ICON_BUTTON_SIZES.has(attribute.value.value),
          );
          if (!iconSized) return;
          if (attributesMention(attributes, SHADCN_NAMING_ATTRIBUTES)) return;
          const hasIcon = node.children.some((child) =>
            some(child, isSelfClosingElement),
          );
          if (!hasIcon) return;
          const hasSrOnly = node.children.some((child) =>
            some(child, isSrOnlyClassName),
          );
          if (hasSrOnly) return;
          context.report({
            node: opening,
            message:
              "Icon-only <Button> needs an accessible name: add aria-label or a visually-hidden sr-only text child (WCAG 2.2 SC 4.1.2 Name, Role, Value).",
          });
          return;
        }

        if (name === "button") {
          if (attributesMention(attributes, NAMING_ATTRIBUTES)) return;
          const { children } = node;
          if (children.length !== 1 || !isSelfClosingElement(children[0])) {
            return;
          }
          context.report({
            node: opening,
            message:
              "Icon-only <button> needs an accessible name: add aria-label or a visually-hidden sr-only text child (WCAG 2.2 SC 4.1.2 Name, Role, Value).",
          });
        }
      },
    };
  },
};

// --- white-labelling: provider names go through the catalog ----------------
// Admins can rename model providers, and the resolution lives in one place per
// side: `shared/integration-overrides.ts` for the rules, and
// `useModelProviderCatalog` in `frontend/src/lib/integration-overrides.ts` for
// consumption. Indexing the built-in name map renders the shipped name and
// silently ignores the organization's own. Enumerating the map
// (`Object.keys(providerDisplayNames)`) or passing it as a fallback does not
// index it and is not flagged.
const integrationLabelsViaCatalog = {
  create(context) {
    return {
      MemberExpression(node) {
        if (
          node.computed &&
          node.object.type === "Identifier" &&
          node.object.name === "providerDisplayNames"
        ) {
          context.report({
            node: node.property,
            message:
              "Use the organization's own name for the provider: `useModelProviderCatalog().label(id)`. Indexing providerDisplayNames renders the shipped name and ignores an admin's rename.",
          });
        }
      },
    };
  },
};

// --- button consistency ----------------------------------------------------
// Hand-rolled buttons each picked their own height, padding, and font size.
// Use the shared `Button` with a standard size (`sm` / `icon-sm` for page,
// card, and toolbar actions; `default` / `icon` for dialog footers and rows
// with form inputs; `xs` / `icon-xs` for dense controls inside content). A
// clickable surface that does not look like a button uses `UnstyledButton`.
const noRawButton = {
  create(context) {
    return {
      JSXOpeningElement(node) {
        if (elementName(node) === "button") {
          context.report({ node, message: RAW_BUTTON_MESSAGE });
        }
      },
    };
  },
};

// --- inline notice actions -----------------------------------------------
// `<InlineNotice>` lays out its own icon, text and actions. An action passed
// as a loose child lands in the text column, where it wraps onto a row of
// its own and is left stranded at the bottom right. Actions go in the
// notice's `action` prop, which keeps them beside the text, centred, and
// moves them under the text only when the strip is too narrow.
//
// Flags a button or link element (`Button`, `*Button`, `Link`, `*Link`, `a`)
// written inside an `<InlineNotice>`'s children, unless it sits inside
// `<InlineNoticeText>` (a link within the prose) or inside some attribute
// (the `action` prop, a tooltip). Stops at a function boundary: a render
// callback's buttons belong to whatever renders them. Also flags the retired
// `data-slot="inline-notice-action"` marker.
const INLINE_NOTICE_ACTION_MESSAGE =
  "Pass a notice's buttons and links through `<InlineNotice action={...}>`, not as children: a loose action wraps onto a row of its own. A link inside the prose belongs in <InlineNoticeText>.";

const isNoticeActionName = (name) =>
  name === "a" ||
  name === "Button" ||
  name === "Link" ||
  /^[A-Z]\w*(Button|Link)$/.test(name);

const FUNCTION_TYPES = new Set([
  "ArrowFunctionExpression",
  "FunctionExpression",
  "FunctionDeclaration",
]);

function looseInlineNoticeChild(element) {
  for (let cur = element.parent; cur; cur = cur.parent) {
    if (cur.type === "JSXAttribute" || FUNCTION_TYPES.has(cur.type)) {
      return false;
    }
    if (cur.type !== "JSXElement") continue;
    const name = elementName(cur.openingElement);
    if (name === "InlineNoticeText") return false;
    if (name === "InlineNotice") return true;
  }
  return false;
}

const inlineNoticeActionProp = {
  create(context) {
    return {
      JSXElement(node) {
        const name = elementName(node.openingElement);
        if (name && isNoticeActionName(name) && looseInlineNoticeChild(node)) {
          context.report({
            node: node.openingElement,
            message: INLINE_NOTICE_ACTION_MESSAGE,
          });
        }
      },
      JSXAttribute(node) {
        if (
          node.name.type === "JSXIdentifier" &&
          node.name.name === "data-slot" &&
          node.value?.type === "Literal" &&
          node.value.value === "inline-notice-action"
        ) {
          context.report({ node, message: INLINE_NOTICE_ACTION_MESSAGE });
        }
      },
    };
  },
};

// --- machine-translation crash guard ---------------------------------------
// Chrome's page translate re-parents DOM text nodes into injected <font>
// wrappers. React keeps references to the original text nodes, so a commit
// that deletes such a text node, or inserts before it, throws
// "NotFoundError: Failed to execute 'removeChild'/'insertBefore' on 'Node'"
// and crashes the page (facebook/react#11538). The convention is to never let
// React add, remove or replace a BARE text node: conditional text is wrapped
// in an element (usually a <span>).
//
// Three shapes:
//   1. TERNARY — a JSX-child ternary with a non-empty string branch whose
//      other branch is definitely not the same text node: an element or
//      fragment, null/undefined/boolean, or the empty string.
//   2. LOGICAL — {cond && "text"}: the text node appears and disappears.
//   3. SIBLING — a conditional-ELEMENT expression immediately followed by
//      literal label text in the same parent: flipping the condition makes
//      React insertBefore the new element in front of the translated text.
//
// Not flagged: ternaries whose branches are both non-empty text at runtime
// (React updates the text node in place), and string branches against
// unknowable variables.
const isTextBranch = (node) =>
  node.type === "Literal" && typeof node.value === "string" && node.value !== "";

const isEmptyTextBranch = (node) => node.type === "Literal" && node.value === "";

const isNonTextBranch = (node) =>
  (node.type === "Literal" &&
    (node.value === null || typeof node.value === "boolean")) ||
  (node.type === "Identifier" && node.name === "undefined") ||
  some(node, isJsxElementOrFragment);

const isElementConditional = (node) =>
  (node.type === "ConditionalExpression" &&
    (some(node.consequent, isJsxElement) ||
      some(node.alternate, isJsxElement))) ||
  (node.type === "LogicalExpression" &&
    node.operator === "&&" &&
    some(node.right, isJsxElement));

const isJsxChildExpression = (node) =>
  hasAncestor(node, "JSXExpressionContainer") &&
  !hasAncestor(node, "JSXAttribute");

const noConditionalBareJsxText = {
  create(context) {
    // Only the first expression child of an element is examined, together
    // with the child right after it, and whitespace between two children
    // counts as text. That is how this check has always matched, so later
    // expressions in the same element are not reported.
    function checkSiblings(node) {
      const { children } = node;
      const index = children.findIndex(
        (child) => child.type === "JSXExpressionContainer",
      );
      if (index === -1) return;
      const expression = children[index];
      const label = children[index + 1];
      if (
        label?.type === "JSXText" &&
        label.value.trim() !== "" &&
        some(expression.expression, isElementConditional)
      ) {
        context.report({
          node: label,
          message: `Bare label text after a conditional element ${TRANSLATE_CRASH}: flipping the condition inserts the new element before this translated text node — wrap the text in a <span>.`,
        });
      }
    }

    return {
      ConditionalExpression(node) {
        if (!isJsxChildExpression(node)) return;
        const { consequent, alternate } = node;
        const swapsTextNode = (text, other) =>
          isTextBranch(text) &&
          (isNonTextBranch(other) || isEmptyTextBranch(other));
        if (
          swapsTextNode(consequent, alternate) ||
          swapsTextNode(alternate, consequent)
        ) {
          context.report({
            node,
            message: `Conditional bare text in JSX ${TRANSLATE_CRASH}: wrap the string branch in an element, e.g. <span>text</span>.`,
          });
        }
      },
      LogicalExpression(node) {
        if (node.operator !== "&&" || !isTextBranch(node.right)) return;
        if (!isJsxChildExpression(node)) return;
        context.report({
          node,
          message: `Conditional bare text in JSX ${TRANSLATE_CRASH}: wrap the string in an element, e.g. {cond && <span>text</span>}.`,
        });
      },
      JSXElement: checkSiblings,
      JSXFragment: checkSiblings,
    };
  },
};

// --- semantic elements -----------------------------------------------------
// A DOM element given one of these roles has a native HTML element that
// carries the role already (`<button>`, `<nav>`, `<section>`, …): use that.
// Roles with no element of their own (`img` on a wrapper, `dialog`,
// `combobox`, `option`, `tab`, …) are fine, as are components and roles
// computed at runtime. The built-in `jsx-a11y/prefer-tag-over-role` flags all
// of those too, which is why this rule exists.
const ROLES_WITH_A_NATIVE_ELEMENT = new Set([
  "article",
  "banner",
  "blockquote",
  "button",
  "caption",
  "cell",
  "checkbox",
  "code",
  "columnheader",
  "complementary",
  "contentinfo",
  "deletion",
  "emphasis",
  "figure",
  "form",
  "generic",
  "grid",
  "gridcell",
  "group",
  "heading",
  "insertion",
  "link",
  "list",
  "listitem",
  "main",
  "meter",
  "navigation",
  "paragraph",
  "radio",
  "region",
  "row",
  "rowgroup",
  "rowheader",
  "search",
  "searchbox",
  "separator",
  "status",
  "strong",
  "subscript",
  "superscript",
  "table",
  "term",
  "textbox",
  "time",
]);

function staticString(value) {
  if (!value) return null;
  if (value.type === "Literal") {
    return typeof value.value === "string" ? value.value : null;
  }
  if (value.type !== "JSXExpressionContainer") return null;
  const { expression } = value;
  if (expression.type === "Literal" && typeof expression.value === "string") {
    return expression.value;
  }
  if (expression.type === "TemplateLiteral" && expression.quasis.length === 1) {
    return expression.quasis[0].value.cooked;
  }
  return null;
}

const useSemanticElements = {
  create(context) {
    return {
      JSXOpeningElement(node) {
        const name = elementName(node);
        if (!name || !/^[a-z]/.test(name)) return;
        const attribute = node.attributes.find(
          (candidate) =>
            candidate.type === "JSXAttribute" &&
            candidate.name.type === "JSXIdentifier" &&
            candidate.name.name === "role",
        );
        if (!attribute) return;
        const role = staticString(attribute.value)?.trim().split(/\s+/)[0];
        if (!role || !ROLES_WITH_A_NATIVE_ELEMENT.has(role)) return;
        context.report({
          node: attribute,
          message: `Use the native HTML element for the \`${role}\` role instead of a \`role\` attribute.`,
        });
      },
    };
  },
};

// --- required ARIA attributes ----------------------------------------------
// A DOM element given one of these roles must also carry the state the role
// reports. Components are not checked: `<Button role="combobox">` inside a
// Radix `PopoverTrigger` gets `aria-expanded` and `aria-controls` from the
// trigger at runtime, which the built-in
// `jsx-a11y/role-has-required-aria-props` cannot see and reports.
const REQUIRED_ARIA_PROPS = {
  checkbox: ["aria-checked"],
  combobox: ["aria-expanded"],
  heading: ["aria-level"],
  menuitemcheckbox: ["aria-checked"],
  menuitemradio: ["aria-checked"],
  meter: ["aria-valuenow"],
  radio: ["aria-checked"],
  scrollbar: ["aria-controls", "aria-valuenow"],
  separator: ["aria-valuenow"],
  slider: ["aria-valuenow"],
  switch: ["aria-checked"],
};

const useAriaPropsForRole = {
  create(context) {
    return {
      JSXOpeningElement(node) {
        const name = elementName(node);
        if (!name || !/^[a-z]/.test(name)) return;
        const present = new Set();
        let roleAttribute;
        for (const attribute of node.attributes) {
          if (
            attribute.type !== "JSXAttribute" ||
            attribute.name.type !== "JSXIdentifier"
          ) {
            continue;
          }
          present.add(attribute.name.name);
          if (attribute.name.name === "role") roleAttribute = attribute;
        }
        if (roleAttribute?.value?.type !== "Literal") return;
        const role = String(roleAttribute.value.value).trim().split(/\s+/)[0];
        const missing = (REQUIRED_ARIA_PROPS[role] ?? []).filter(
          (attribute) => !present.has(attribute),
        );
        if (missing.length === 0) return;
        context.report({
          node: roleAttribute,
          message: `An element with the \`${role}\` role needs ${missing.map((attribute) => `\`${attribute}\``).join(" and ")}.`,
        });
      },
    };
  },
};

// --- file naming -----------------------------------------------------------
// Options: `{ match: string }` — a regular expression the whole file name must
// match. Its first capture group is the name proper and must be kebab-case;
// the rest of the pattern fixes which dotted suffixes are allowed.
const KEBAB_CASE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const filenameConvention = {
  meta: {
    schema: [
      {
        type: "object",
        properties: { match: { type: "string" } },
        required: ["match"],
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const { match } = context.options[0];
    const pattern = new RegExp(`^(?:${match})$`);
    const fileName = context.filename.replaceAll("\\", "/").split("/").pop();
    const name = pattern.exec(fileName)?.[1];
    if (name !== undefined && KEBAB_CASE.test(name)) return {};
    return {
      Program(node) {
        context.report({
          node,
          message:
            name === undefined
              ? `The file name "${fileName}" does not match the allowed pattern ${match}: use a kebab-case name and one of the allowed dotted suffixes.`
              : `The file name "${fileName}" should be kebab-case.`,
        });
      },
    };
  },
};

export default {
  meta: { name: "archestra" },
  rules: {
    "filename-convention": filenameConvention,
    "hook-file-name": hookFileName,
    "icon-button-aria-label": iconButtonAriaLabel,
    "inline-notice-action-prop": inlineNoticeActionProp,
    "integration-labels-via-catalog": integrationLabelsViaCatalog,
    "no-conditional-bare-jsx-text": noConditionalBareJsxText,
    "no-design-arena-import": noDesignArenaImport,
    "no-raw-button": noRawButton,
    "route-private-folder": routePrivateFolder,
    "use-aria-props-for-role": useAriaPropsForRole,
    "use-semantic-elements": useSemanticElements,
  },
};
