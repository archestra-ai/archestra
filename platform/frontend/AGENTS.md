## Stack

A single-page React app built with Vite and served by the backend. There is no server rendering: every component runs in the browser.

| What | Where |
| --- | --- |
| Routes | Files under `src/app`: a `page.tsx` is a page, a `layout.tsx` wraps the pages below it, `[id]` is a parameter, `(group)` and `_parts` folders add no URL segment. `src/router.tsx` builds the route table from them. |
| Navigation | `@/lib/navigation` (`useRouter`, `usePathname`, `useSearchParams`, `useParams`, `notFound`) and `@/components/link`. Never import the router library in a component. |
| Images, lazy components | `@/components/image`, `@/lib/dynamic`. |
| Deployment settings | `readDocumentBoot()` (`@/lib/document-boot`): what the backend wrote into the document. The build carries no deployment values. |
| Page shell (`<head>`, theme, favicon) | The backend, in `backend/src/server/spa`. It also decides which paths are pages, from the route table the build writes. |

## Conventions

Load the `archestra-dev-frontend` skill (`.agents/skills/archestra-dev-frontend/SKILL.md`) before editing files here. For any UI work, you must use the `archcraft` skill; under `src/app/next/` and `src/components/kit/` its rules are required.

| What | Convention |
| --- | --- |
| Route-private folder | `_parts/` under the route, for the components, hooks, utils and types that belong to that route only. Not `_components/`: these folders hold more than components, and `_parts/` is the name the app was scaffolded with. |
| Page | `page.tsx` default-exports the page component. A large page keeps its body in a `page.client.tsx` beside it. |
| Hook | `use-<thing>.ts`, named after the exported hook, beside the feature that uses it. `lib/hooks/` is for hooks shared across features; promote a hook there when a second feature imports it. |
| File name | kebab-case, ASCII. |
| Dot suffixes | Closed list: `.query`, `.keys`, `.utils`, `.types`, `.constants`, `.context`, `.server`, `.client`, `.ee`, `.test`, `.test-data`. A test may add topic segments before `.test` (`page.client.streaming.test.tsx`). Anything else folds into the kebab name. |

oxlint enforces these (the `archestra/filename-convention`, `archestra/route-private-folder` and `archestra/hook-file-name` rules, enabled in `platform/.oxlintrc.json` and implemented in `platform/tools/oxlint-plugins/archestra.mjs`). To check, run `pnpm --dir frontend lint` from `platform/`.
