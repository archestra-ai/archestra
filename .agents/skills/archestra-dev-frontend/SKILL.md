---
name: archestra-dev-frontend
description: Use when modifying Archestra frontend React code, UI components, forms, TanStack Query hooks, generated API client usage, frontend copy, or documentation links.
---

# Archestra Frontend Development

Use this skill before changing files under `platform/frontend/` or frontend-facing shared code.

This is the skill for day-to-day platform UI work. For visual design direction on a greenfield, user-facing surface — a marketing or landing page, a generated app, a standalone page — see `design-taste-frontend` instead.

## Commands

Run commands from `platform/` unless specifically instructed otherwise.

```bash
pnpm codegen   # regenerates the OpenAPI spec and the API client
pnpm type-check
pnpm lint
pnpm test
pnpm knip   # flags unused exports; part of frontend check:ci
```

## File and folder naming

`platform/frontend/AGENTS.md`, "Conventions", holds the table: `_parts/` for route-private folders, `use-<thing>.ts` hooks beside their feature, kebab-case names, and the closed list of dot suffixes. oxlint enforces it, so a misnamed file fails `pnpm lint`.

## Data fetching

- Use TanStack Query for data fetching.
- Prefer `useQuery` over `useSuspenseQuery` with explicit loading states.
- Prefer TanStack Query over prop drilling when a component can fetch data by identifier itself.
- Only pass minimal identifiers, such as `catalogId`, needed for child components to fetch or filter their own data.
- TanStack Query caching prevents duplicate requests when multiple components use the same query.

## API clients

- Frontend `.query.ts` files should never call the Archestra backend with `fetch()` directly — use the generated SDK. Raw `fetch()` is only for third-party APIs the SDK does not cover (e.g. GitHub, see `lib/github/*.query.ts`).
- Run `pnpm codegen` first to ensure the generated SDK is up to date (`codegen:api-client` alone only exists inside `@archestra/shared` and needs the env var: `CODEGEN=true pnpm --filter @archestra/shared codegen:api-client` — without `CODEGEN=true` it reads a live `localhost:9000` instead of the committed spec).
- Use generated SDK methods instead of manual API calls for type safety and consistency.
- Reuse API types from `@archestra/shared`, especially `archestraApiTypes` types such as `archestraApiTypes.CreateXxxData["body"]` and `archestraApiTypes.GetXxxResponses["200"]`.
- Do not define duplicate frontend API types when generated/shared types already exist.

## Query error handling

- Handle toasts in `.query.ts` files, not in components.
- Define mutation success/error toasts in `onSuccess` and `onError` callbacks.
- Queries must fail loud: call `throwOnApiError(error)` after the SDK call so the query enters its error state, then keep the existing success return (`return data ?? []`). Swallowing an error into a default makes an outage indistinguishable from a genuinely empty result, which is how an offline app showed "Add an LLM Provider Key".
- `throwOnApiError(error)` toasts via `handleApiError` by default. Screens that render their own error state (e.g. a `QueryLoadError` retry panel gated on `isLoadingError`) pass `{ toastOnError: false }` to avoid a redundant toast and a fresh toast on every retry. Detail endpoints where a 404 means "does not exist" rather than an outage pass `{ allowNotFound: true }` and keep returning their `null` default for that case.
- Mutations keep `handleApiError(error)` + `throw toApiError(error)` in the `mutationFn`.
- Components should not use `try`/`catch` for API calls; API error handling belongs in `.query.ts` files.

## UI components

- Use shadcn/ui components only.
- Add shadcn/ui components with `npx shadcn@latest add <component>`.
- Prefer components from `frontend/src/components/ui` over plain HTML elements when a component exists.
- Use `Input` over raw `<input>`, and the matching UI component for selects and other controls.

## Pickers over records

A picker whose options are records people create (teams, users, projects, virtual keys, OAuth clients, agents, knowledge sources, MCP servers) must be searchable and scroll inside a bounded popover. Never render such a list as a plain `Select`/`SelectItem`: an organization with a few hundred rows gets a full-height, unsearchable wall of names.

Use the canonical picker for the entity, so it looks the same on every screen:

| Entity | Component |
| --- | --- |
| Team (one) | `TeamSelect` (`components/team-select.tsx`). `noneOption` adds a pinned "no team" choice; `labelFor` shows e.g. the hierarchy path |
| User | `RemoteUserSelect`, `UserSearchableMultiSelect` |
| Virtual key | `VirtualKeySearchableSelect` |
| Credential on a connect step (key or OAuth client) | `CredentialSelect` (`components/connect-rail.tsx`) |
| Anything else | `SearchableSelect` / `SearchableMultiSelect`. Use `pinnedItems` for standing choices ("None", "Create automatically") and `footerItems` for actions ("Create new …") |

Add a new entity's canonical picker next to these, then use it everywhere that entity is picked; do not restyle the rows per screen. A plain `Select` stays right for short fixed sets (enums, a scope or format choice).

The options must be the whole list: read it with `fetchAllPages` (`lib/utils/fetch-all-pages.ts`), never one 100-row page, or search on the server.

## Buttons

Never use a raw `<button>`; use `Button` with a standard size. The `archestra/no-raw-button` rule in `tools/oxlint-plugins/archestra.mjs` fails the build on a raw `<button>` outside `components/ui/`; do not suppress it.

Pick the size by where the button sits:

- `sm` / `icon-sm` (32px) — the standard. Page and detail-page header actions, card and section actions, sticky save rows on a page, toolbars, filter bars, empty states, table row actions, pagination.
- `default` / `icon` (36px) — dialog and sheet footers, and buttons sharing a row with form inputs (inputs are 36px).
- `xs` / `icon-xs` (28px) — dense controls inside content: table cells, list items, chat messages, code blocks, notices.

Do not resize a `Button` with `className` (`h-*`, `size-*`, `px-*`, `py-*`, `text-xs`). Change the `size` prop instead. Layout, position and colour classes are fine. `h-auto` is fine on `link` buttons and multi-line content.

Selects and toggles that sit beside buttons take the same height: `SelectTrigger size="sm"` and `Toggle size="sm"` next to `sm` buttons.

A clickable surface that does not look like a button — a whole row, card, tile, listbox option, or a glyph inside a chip — uses `UnstyledButton` from `components/ui/unstyled-button.tsx`. Do not use it to dodge `Button`'s sizes.
- Keep components small and focused, with extracted business logic where it improves clarity.
- Keep frontend files flat where practical and avoid barrel files.
- Import helpers from focused `@/lib/utils/*` modules (`tailwind` for `cn`, `api` for API errors, `date-time` for dates). The `@/lib/utils` barrel eagerly loads unrelated modules, including `date-fns`, in every test or server module that imports it. oxlint rejects that barrel path.
- Only export what is needed externally.

## Notices, warnings, and announcements

Render every notice, warning, error, or announcement through one of two shared
components. Do not hand-roll a notice. Do not restyle one with your own
colour, border, radius, or padding classes.

- `InlineNotice` (`components/ui/inline-notice.tsx`) is the default choice.
  Use it for a notice about the surface it sits on. Examples: a form that
  cannot reach a repository, a read-only panel, a validation failure. The
  variants are `warning` (the default), `error`, `info`, and `neutral`.
  Compose it in this order: the icon, a `<span className="font-medium">`
  title, then an `<InlineNoticeText>` explanation. Pass buttons and links
  through the `action` prop, never as children: the notice centres them
  beside the text and moves them under it when the strip is narrow. The
  `archestra/inline-notice-action-prop` lint rule rejects a loose action.
  Add the `floating` prop when the notice sits over content that scrolls
  under it.
- `Alert` (`components/ui/alert.tsx`) is a page-level banner. It is the
  content of its own row. Its body can hold several sentences, lists, or
  links. Its padding is too large inside a form or a dialog. Use
  `InlineNotice` there.

Extend `InlineNotice` when a new case does not fit. Add a variant, or let the
variant own the new colour. Do not add utility classes at the call site. Do
not write another bespoke notice div.

The app once carried about forty hand-rolled copies of these two components.
Those copies used four amber palettes and three paddings. This rule prevents
that.

The variant owns every colour, including the colour of the explanation. Never
give a child its own amber, red, or blue class. The two values drift apart
when a palette moves.

## Tables and pagination

Every table is a `DataTable` (`components/ui/data-table.tsx`), and where its
page lives is decided there, not in each page:

- **The server pages the rows** (`pagination` or `cursorPagination` with
  `manualPagination`): read `pageIndex`/`pageSize` from
  `useDataTableQueryParams()` and pass its `setPagination`.
- **The table pages its own rows, and it is the page's main table**: pass
  `urlPagination`. The page then lives in the URL (`page`, `pageSize`), so a
  reload, the Back button and a shared link open the same rows.
- **The table pages its own rows inside a card or a dialog**: it has no claim
  on the URL. Pass `resetPageKey` with whatever narrows the rows (the search
  text, a filter signature), so a narrowed list starts from its first page.

A control that narrows a URL-backed list must return it to the first page in
the same write. `SearchInput`, `ResourceAccessFilter` and the label filter do.
For a page's own filters, write through `setFilters` from
`useDataTableQueryParams()`; keep `updateQueryParams` for URL state that
leaves the rows alone, such as which row is open. Do not keep a table's page
in `useState` beside a search that writes `page=1` to the URL: the table then
ignores the URL, loses its page on reload, and a search made on page 3 stays
on page 3.

## Text nodes and machine translation

Chrome page-translate re-parents bare text nodes into `<font>` wrappers. React still holds the original nodes, so deleting one — or inserting an element before it — throws `NotFoundError` and crashes the page (facebook/react#11538, no upstream fix). Never let React add, remove, or replace a **bare** text node: wrap conditional text in an element so only elements move.

The `archestra/no-conditional-bare-jsx-text` rule in `tools/oxlint-plugins/archestra.mjs` fails the build on the shapes below; do not suppress it — write them wrapped in the first place:

- `{cond ? <Icon /> : "More"}` → `{cond ? <Icon /> : <span>More</span>}`.
- `{cond ? (<><Loader2 />Loading…</>) : ("Load more")}` → wrap both branches; the fragment's own bare text is deleted when the branch flips, so `<span>Loading…</span>` inside it and `<span>Load more</span>` for the string.
- `{saved && "Saved!"}` → `{saved && <span>Saved!</span>}`.
- `{n > 0 ? " and more" : ""}` → `{n > 0 ? <span> and more</span> : null}` — return `null`, never `""`, and keep the padding spaces inside the span.
- `<Button>{pending ? <Loader2 /> : <Icon />} Save</Button>` → wrap the label: `<span>Save</span>`. Same for a label expression: `<span>{agent ? "Update" : "Create"}</span>`.

The rule cannot see these; apply the convention by hand:

- A `ReactNode` prop or variable rendered next to a conditional sibling (`{icon}{label}`) — wrap it: `{icon}<span>{label}</span>` (`app/messaging-channels/layout.tsx`).
- Loading/empty/data branches whose roots are the **same tag** — React reconciles the element and deletes the bare status text in place. Wrap each branch's text (`<span>Loading tools…</span>`) or give the branches distinct `key`s.
- A shared component rendering a `ReactNode` slot inside an element that persists across content changes — key the wrapper by the content, as `components/form-dialog.tsx` and `components/ui/searchable-select.tsx` do.

Safe, do not churn: text→text updates (`{saving ? "Saving…" : "Save"}`), whole-element unmounts, and strings in attributes.

Wrapping splits a string across sibling elements, so Testing Library's default `getByText` stops matching. Scope to a container with `toHaveTextContent`, or use a function matcher constrained by tag — do not unwrap the span to satisfy a test.

## Forms

- Prefer `useForm` from `react-hook-form` over multiple `useState` hooks for form state.
- Pass form objects to child components as `form: UseFormReturn<FormValues>` rather than passing individual setters.
- Parent components should handle mutations and submission.
- Form components should focus on rendering and validation UI.

## Copy and documentation links

- Do not hardcode `Archestra` in frontend UI copy.
- Use `const appName = useAppName();` and interpolate the app name so white-labeled deployments render correctly.
- Always use `getDocsUrl(DocsPage.PageName, "optional-anchor")` from `@archestra/shared` for documentation links.
- Never hardcode documentation URLs.

## Test mocking

- Frequently-mocked modules have Jest-style `__mocks__` canonical mocks — activate with a bare `vi.mock("<specifier>");` and configure per test via `vi.mocked(...)`. Covered: `@/lib/auth/auth.query`, `@/lib/organization.query`, `@/lib/config/config.query`, `@/lib/teams/team.query`, `@/lib/hooks/use-app-name`, `@/lib/clients/auth/auth-client` (a memoized proxy — every path like `authClient.signIn.email` is a stable `vi.fn()`), `@/lib/navigation`, plus the root-level `__mocks__/` for `sonner`.
- Do not write a bespoke partial factory for those specifiers. Exception: a file that partially mocks `@/lib/config/config` may keep factories for the query mocks — the canonical mocks' `importActual` chain eagerly loads `auth-client` → `config/config` and breaks under a partial config mock.
- The `@` alias must stay declared in `vitest.config.ts` `resolve.alias` with an absolute path — tsconfig-paths-only aliasing silently breaks `__mocks__` resolution (vitest-dev/vitest#8343).

- After adding hover, tooltip or other visual UI behaviour, check it in the running app before reporting it as done.

## Matching the product

- Before building a new page, panel or setup flow, find the closest existing one (e.g. the MCP registry table, the Connect page agent cards) and reuse its layout and components.
- Don't use tiny font sizes for labels or section headings (such as "Steps"), in the app or in mock-ups.

## UI copy

Keep forms, dialogs and tables to the text the user needs to act, and keep helper text short and sparse. Leave out format notes, example file names, storage addresses and descriptions of internal behavior (such as a test object being written) unless the user asks for them.

## Hover explanations

- Show hover text with the UI tooltip component from `components/ui`, not a native `title` attribute, including on greyed-out table rows.
- Confirm in the running UI that the tooltip appears on hover before reporting it done.
