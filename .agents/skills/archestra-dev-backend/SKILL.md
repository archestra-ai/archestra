---
name: archestra-dev-backend
description: Use when adding or changing Archestra backend routes, models, services, API request/response schemas, endpoint permissions, built-in archestra__* MCP tools and their parity with the REST API, or OpenAPI/codegen for the generated API client.
---

# Archestra Backend Development

Use this skill before changing files under `platform/backend/` (except unit tests — see `archestra-dev-testing/references/backend-tests.md`). Run all commands from `platform/`.

## Adding or changing an API endpoint

1. Add a `RouteId` entry in `platform/shared/routes.ts` and set it as the route schema's `operationId`.
2. Add the route handler (see Route layout and Route conventions below).
3. Add the endpoint to `requiredEndpointPermissionsMap` in `platform/shared/access-control.ts` (see The 403 footgun).
4. Add or update the mirrored `archestra__*` tool, with the same authorization (see MCP-tool mirror).
5. Run codegen, then validation (see Codegen and Validation).

## Route layout

- New routes live in per-entity folders: `backend/src/routes/<entity>/<entity>.routes.ts` holds ALL of that entity's endpoints; tests are one file per endpoint in the same folder, named `<action>.<entity>.route.test.ts` (see `routes/app/` for a full example).
- Canonical reference: copy the shape of `backend/src/routes/virtual-api-key/virtual-api-key.routes.ts` and `create.virtual-api-key.route.test.ts`.
- Legacy flat modules (`routes/agent.ts`, `routes/user.ts`, ...) still exist — extend them only for their own entity; new entities get a folder.
- Registration is automatic: `registerApiRoutes` in `backend/src/server.ts` iterates `Object.values(routes)` from `routes/index.ts` (and `routes/index.ee.ts` for enterprise routes), so the default re-export in the index file is mandatory or the route silently never registers.

## The 403 footgun (deny by default)

- Every new endpoint MUST be added to `requiredEndpointPermissionsMap` in `platform/shared/access-control.ts`, keyed by its `RouteId`. The auth middleware (`backend/src/auth/fastify-plugin/middleware.ts`, `isAuthorized`) looks the route up by `operationId` and denies with 403 when the entry is missing.
- The map is `Partial<Record<RouteId, Permissions>>` — NOT compiler-enforced; forgetting it compiles fine and fails at runtime.
- An empty entry `{}` means "any authenticated user". Match permissions with similar existing routes.
- Evaluate RBAC from the database, never from the session-cookie cache — the cookie can carry a stale `activeOrganizationId` snapshot. Follow `backend/src/auth/utils.ts` (member role + custom roles resolved via models).

## Route conventions

- Plugins are typed as `FastifyPluginAsyncZod` (fastify-type-provider-zod); schemas are Zod.
- Wrap response schemas with `constructResponseSchema` from `@/types` for consistent 400/401/403/404/500 responses.
- Errors: `throw new ApiError(status, message)` (from `@/types`) only — never `reply.status().send(...)`; the central error handler formats `{ error: { message, type } }`.
- Routes that pass ordinary API authentication have `request.user` and `request.organizationId` — no redundant null checks. Public, webhook, and callback routes exempted in `backend/src/auth/fastify-plugin/middleware.ts` follow their own authentication contracts; the `/api/` prefix alone is not a guarantee.
- Pagination: use `PaginationQuerySchema` + `createPaginatedResponseSchema` from `@archestra/shared` for bounded tables needing page counts. For write-hot or unbounded logs, use `CursorQuerySchema` + `createCursorPaginatedResponseSchema`; fetch `limit + 1` rows and do not calculate totals.
- Sorting: `SortingQuerySchema` or `createSortingQuerySchema` from `@/types`.

## Architecture

Dependencies flow from routes to services to models to the database. Routes validate
requests and serialize responses; services own business logic, cross-model
orchestration, external calls, and scoped authorization. A route that only needs
one model call may call that model directly. Models own database access, do not
call services, and use joins rather than calling other models.

## Data access

- All DB queries go through `backend/src/models/` — never inline Drizzle in routes or services. Create a model file for new entities; business logic stays in services.
- Batch-load related data to avoid N+1 (e.g. `AgentTeamModel.getTeamsForAgents` in `backend/src/models/agent-team.ts`), never per-item queries in a loop.
- Entity types come from drizzle-zod (`createSelectSchema` / `createInsertSchema` / `createUpdateSchema` + `z.infer`), never hand-written interfaces. See the Database Types section in `platform/AGENTS.md`.
- Schema changes: use the `archestra-dev-migrations` skill.

## MCP-tool mirror

An agent manages a deployment through the built-in `archestra__*` tools in `backend/src/archestra-mcp-server/`, so the tools must be able to do what the REST API does, under the same rules. Treat the tool as part of the endpoint, not as a follow-up.

**Parity: every endpoint change includes its tool.**

- Adding an endpoint: add a tool for it in the same change, in the module for its domain (`teams.ts`, `limits.ts`, `resource-permissions.ts`, ...). Leave one out only for a reason on this list, and say which in the PR:
  - it returns or accepts a secret value (a token, an API key, a client secret): ask before exposing it, since a tool result lands in a model's context and a transcript;
  - it serves a browser flow (OAuth redirects, uploads, streaming, onboarding) or a machine caller (webhooks, callbacks, SCIM, proxy routes);
  - it exists only for the UI (option lists, counts, page-specific aggregates) and a tool already returns the same data.
- Changing an endpoint's request or response schema, or its authorization: find the mirrored tool and change its `schema`, `outputSchema`, handler and description with it.
- Removing an endpoint: remove its tool.

**Authorization: one decision, made in one place.**

- The tool's `TOOL_PERMISSIONS` entry in `rbac.ts` is the endpoint's `requiredEndpointPermissionsMap` entry: the same resource and action, and `null` where the route has `{}`. The map is compile-enforced (`Record<ArchestraToolShortName, ...>`); the equality is not, so check it.
- Checks the route makes beyond its permission (grants on the object, ownership, a no-escalation rule, an enterprise gate, a lockout guard) belong in a service function. The route and the tool both call it with the caller's `userId` and `organizationId`. Never write the check a second time in the tool: the copies drift, and the tool becomes a way around the route.
- When the route still has that logic inline, move it into a service first, then call the service from both. `resource-permissions.ts` (tools) and `routes/resource-permission/` over `services/resource-permissions.ts` are the shape to copy.
- A tool needs a principal: return an error when the context has no `userId`, unless the route itself serves credentials without a user.

**Same contract, same trail.**

- Reuse the route's Zod schemas for the tool's `schema` and `outputSchema` instead of restating them, and add `.describe()` text an agent can act on.
- Turn an `ApiError` from the service into `errorResult(error.message)`, so the agent reads the same reason the API returns.
- A mutating tool is audited like its route: add a `TOOL_AUDIT_SPECS` entry in `audit.ts` with the route's `resourceType`, action and `fetchById` from `AUDITABLE_ROUTES`. The MCP surface bypasses the HTTP audit hook, so without the entry the change leaves no row.
- Test the tool through `executeArchestraTool`: the allowed path, each refusal the route has, and the audit row.

**Registration.**

- Short name constant, `ARCHESTRA_TOOL_SHORT_NAMES` and `ARCHESTRA_TOOL_GROUP_BY_SHORT_NAME` in `shared/archestra-mcp-server.ts`; the module's `toolEntries` and `tools` in `archestra-mcp-server/index.ts`.
- Every tool is listed in `backend/src/test/tool-route-twins.ts`: in `TOOL_ROUTE_TWINS` with the `RouteId`s it mirrors, or in `TOOL_ONLY` with the reason it has no route. `route-twins.test.ts` fails on an unlisted tool, on a tool whose permission disagrees with its route, and on a mutating tool with neither an audit spec nor a reason in `UNAUDITED_MUTATING_TOOLS`.
- Every tool is named by a rule in the Archestra guardrails battery, `marketplace/batteries/archestra/appa.toml` in `archestra-ai/OpenAPPA`: a read is labelled `delta = { audience = ["internal"] }`, a write `requires = { trust = "trusted" }`. Add the rule there first, then move the `rev` pins in `archestra-rs/openappa-rs/Cargo.toml` to it; `openappa/archestra-tool-rules.test.ts` fails on a tool no rule names.
- A new group also needs an entry in `ARCHESTRA_TOOL_GROUPS`, and in `docsGroupOrder` and the page map of `standalone-scripts/codegen-archestra-mcp-server-docs.ts`. A tool whose real rule is finer than its `TOOL_PERMISSIONS` entry gets a `toolAccessNotes` line there.
- Adding a built-in tool or changing its name, description, or `inputSchema` stales its `search_tools` ranking text in `backend/src/archestra-mcp-server/search-texts.generated.json`. Nothing in CI catches it, so refresh the entry in the same change. From `platform/`, run `pnpm --dir backend codegen:tool-search-texts --list-stale <defs.json>`. It writes only the stale definitions, each with its hash. Write a `{ shortName: { definitionHash, searchText } }` file for them that follows `TOOL_SEARCH_TEXT_SYSTEM_PROMPT` in `search-text.ts`, then run `... --apply <texts.json>`. It refuses an entry whose definition changed since it was listed. With `ANTHROPIC_API_KEY` set, running it with no flags generates the texts instead. Config loading needs some `DATABASE_URL`, but the script never connects.

## Codegen

After any route/schema change, regenerate and commit the outputs — CI runs `pnpm codegen` and fails on uncommitted diffs (`.github/workflows/on-pull-requests.yml`):

```bash
pnpm codegen   # from platform/: everything (backend openapi + access-control docs + MCP-server docs, shared api-client + theme css, Grafana dashboard variants via python3)
```

Or piecewise, in this order: `cd backend && pnpm codegen` (writes the repo-root `docs/openapi.json` + docs), then `cd shared && CODEGEN=true pnpm codegen:api-client`. The `CODEGEN=true` is required: with it, `shared/hey-api/openapi-ts.ts` reads the committed `docs/openapi.json`; without it, it hits a live `http://localhost:9000/openapi.json` and silently ignores the spec you just regenerated.

## Validation

```bash
pnpm type-check
pnpm lint
pnpm test
cd backend && pnpm knip   # runs knip:dev AND knip:production — CI runs both; --production ignores tests, so a test-only export fails it
```

## Adding config / env vars

- Name: `ARCHESTRA_<PRODUCT_AREA>_<THING>`. Then: parse/validate in `backend/src/config.ts` (+ tests in `config.test.ts` for custom parsers) → list in `platform/.env.example` with a comment → document in `../docs/pages/admin/deployment/configuration.md` → expose via `backend/src/routes/config.ts` + `useFeature()` if the frontend needs it.

## Related skills

- `archestra-dev-testing/references/backend-tests.md` — unit tests, mocking rules, DB fixtures.
- `archestra-dev-migrations` — Drizzle schema and migration changes.
- `archestra-dev-frontend` — consuming the regenerated API client.
