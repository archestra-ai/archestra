# Browser-approved client setup

The Connect page's terminal command runs a public installer that connects a coding
agent after the user approves it in the browser. The public `/connect.md` points
agents to the Connect page, and gives agents without an installer
(`?client=generic`) their own setup steps. `/llms.txt` links to it.
The frontend root document also links to `/llms.txt` with `rel="describedby"`.

## Protocol

1. Download `GET /api/client-connections/installer`. This is a public Node.js
   script with no deployment credentials. Run it with `--url`, `--client`, and
   optionally `--no-open`. It detects the terminal's operating system.
2. `POST /api/client-connections` with `{ clientId, platform }` starts a ten-minute
   request. It returns a random browser request ID, a separate 256-bit polling
   `deviceCode`, a display code, and a relative `verificationPath`.
3. Open the verification path on the deployment's frontend origin. The existing
   sign-in flow preserves the URL through login and SSO. The existing Connection
   page resolves permitted defaults and creates the user's setup ticket.
4. `GET /api/client-connections/:id` requires platform authentication and returns
   the request id, `kind: "single"`, client, platform, device name, display code,
   expiry, the requested options, and `clients` (the one app, as a new
   connection). The browser requires explicit
   confirmation that the displayed code matches the terminal.
5. `POST /api/client-connections/:id/decision` requires platform authentication.
   An approval submits `{ decision: "approve", setupId }`; denial submits
   `{ decision: "deny" }`. The pending request is consumed atomically before
   transferring an owned, unused, unexpired, matching setup ticket to the installer.
6. The installer polls `POST /api/client-connections/poll` with `{ deviceCode }`.
   Polling returns only `pending`, `approved`, `denied`, or `expired`.
7. On approval it downloads `/api/connection-setups/script/archestra_con_<deviceCode>`.
   The existing script route atomically consumes the ticket and revalidates access
   before rendering. The installer saves the script in a private temporary
   directory, runs Bash or PowerShell, then removes the directory. Windows uses
   a process-scoped execution-policy bypass, matching the existing in-memory
   PowerShell setup flow; it does not change the machine execution policy.

This is an application-specific approval protocol, not an OAuth device-grant
implementation. The configured MCP client still performs native OAuth separately.
The installer never receives the browser's login cookie or an OAuth access token.
Cursor's model settings are written to its settings database (`state.vscdb`) by the setup script, pointing at the Unified Model API with a multi-provider virtual key. Its marketplace setup remains manual.

## `archestra connect`: several apps in one approval

The `archestra` program connects several apps of one computer with one browser
approval. It uses the same request, review, decision and poll routes, with a
second body shape, and redeems a plan instead of a script.

1. The program reads `GET /api/archestra-cli/connect-manifest?platform=...`
   (public): the apps, how to find each one, the paths each setup may change,
   each app's setup revision, and the served program's version and hash.
2. `POST /api/client-connections` with `{ clients: [{ clientId, mode,
   previousSetupId?, exclude? }], platform, deviceName?, programVersion? }`
   starts a batch request. Every app must have a plan builder
   (`services/agent-connection-setup/plans`); the shown-apps setting is not
   checked. `exclude` is the parts an app's row starts without: the program
   sends it when the person turns on a part that the app's setup does not
   have (`archestra connect <app> --part <part>`, or a click in the tray
   menu), with the parts the app has on that computer plus the new one. The
   review reports it as `fromProgram`; the Connect page's choices
   (`fromPage`) win over it. The manifest lists `exclude` in `startFields`;
   a program sends it nowhere else, since the body is strict.
3. The program opens the verification path in a browser tab, as the installer
   does. `GET /api/client-connections/:id` returns `kind: "batch"` and, per app, the
   earlier choices to start from: the receipt's setup when it is the caller's
   own, else the caller's latest redeemed setup of that app on the same
   computer. Another user's setup id is ignored.
4. The decision `{ decision: "approve", setups: [{ clientId, setupId }] }` binds
   a subset of the requested apps in one transaction. One setup that does not
   match binds nothing; the request is put back without answering the terminal,
   so the user can fix the row and approve again.
5. The poll answers `clients: [{ clientId, expiresAt }]` on approval. If that
   answer was lost, the poll recovers it from the bound setups.
6. `POST /api/client-connections/grant` `{ deviceCode, token? }` redeems the
   approval once for the first-party `archestra-cli` grant. Without `token` it
   starts a grant: it returns a `cli_rt_` refresh token and a 15-minute
   `cli_at_` `connect` access token, with scopes
   `connect mcp llm:proxy offline_access`. The refresh token is the CLI's only
   long-lived credential. With the `connect` token of a grant the program
   already holds, the approved setups join that grant and the answer has a new
   access token and no refresh token; an approval of another person or
   organization answers 403. Both answers name the `account`
   (`{ email, name, organizationName }`). A pending request answers 409; a
   redeemed or expired one answers 410.
   `POST /api/client-connections/whoami` `{ token }` answers the `account` of
   a `connect` token, or 401.
7. Each app has its own ticket, derived by the program and the server:
   `"archestra_con_" + base64url(sha256("archestra-connect-ticket-v1\n" +
   deviceCode + "\n" + clientId))`. It does not reveal the device code or
   another app's ticket, and it travels only in POST bodies.
   `POST /api/client-connections/plan` `{ ticket, token }` redeems it once,
   through the same function as the script route
   (`routes/connection-setup/redemption.ts`). `token` is the grant's `connect`
   access token, and the setup must belong to that grant. Legacy: a program
   from before the grant sends no `token`. Its setup must not belong to a
   grant, and its plan carries an `archestra_cst_` setup token instead. Remove
   this path once no served program redeems a plan without a token.
   An app without a plan builder answers 409 and leaves the ticket unused.
   `POST /api/client-connections/reissue` `{ deviceCode, clientId }` extends an
   unredeemed ticket to ten minutes from now, at most an hour after its setup
   was prepared.
8. The plan carries the grant's `connect` access token as `revokeToken`, or the
   legacy setup token.
   `POST /api/client-connections/result`
   `{ token, setupId, outcome, parts?, signIn? }` reports one app's outcome;
   `failed` revokes that setup but leaves the grant and its other setups. An
   `applied` report that carries parts or a sign-in is kept with the setup
   (`connection_setups.connect_result`, with `reportedAt`), each field replacing
   the stored one, so the report after the sign-in changes only the sign-in.
   Redeeming the plan stores how to sign in by hand (`signInHowTo`). The
   connected-clients list shows the newest setup's `parts` and `signIn`; a value
   a later version wrote is read leniently (unknown parts and states are left
   out). `POST /api/client-connections/revoke` `{ token, setupId? }` with a
   `connect` token and `setupId` revokes that setup of the grant (404 if it is
   not the grant's). Without `setupId` it revokes the whole grant, every
   derived token and every linked setup, including their skills links and
   marketplace credentials. A legacy setup token revokes its one setup. An
   unknown or expired token answers 204, as RFC 7009 asks, so a program that
   signs out should revoke its refresh token at
   `POST /api/auth/oauth2/revoke`, which also ends the whole grant. Other
   OAuth grants and unrelated setups stay.
9. `POST /api/archestra-cli/known-origins` `{ origins }` answers which of the
   given URLs this deployment serves, for setups made before receipts.
10. A setup connects again with no approval.
   `POST /api/client-connections/refresh`
   `{ token, setupId, run?, programVersion? }` answers `{ plan }` for the same
   person, app and setup, through the same re-validation and builder as a
   redemption. The connect token must own the setup. The plan carries the same
   token, so concurrent refreshes are safe. The setup's marketplace credential
   and skills share link are replaced, and the ones of before end. 404: the
   setup does not belong to the grant. 410: the setup is revoked, what it gives
   can no longer be given to its person, or `run` is a run of another account.
   409: the app has no plan builder.
   `POST /api/auth/oauth2/token` with `grant_type=refresh_token`, the CLI's
   client id and the grant's refresh token rotates the grant. Its new `connect`
   access token also lasts 15 minutes. A refresh, a token exchange, a later
   approval that joins the grant and the grant's revocation all take one lock
   on the grant, so a logout never leaves a token that one of them wrote
   meanwhile. Derived tokens are requested separately
   with `grant_type=urn:ietf:params:oauth:grant-type:token-exchange`, the
   `connect` token as `subject_token`, and exactly one scope: `mcp` with the
   gateway's `/v1/mcp/<profileId>` URL as `resource`, or `llm:proxy`. Exchange
   tokens last 15 minutes, survive refresh rotation and die with the grant.
   The parent `connect` token cannot call the MCP gateway or LLM proxy.
   A grant's `connect` token must name `setupId` (400 without it). A legacy
   `archestra_cst_` token refreshes its own setup and rotates: the plan
   carries a new setup token and the old one stops working. A setup token
   never opens a setup of a grant (404). Its `result` and `revoke` calls keep
   working too.
   The manifest says `setupRefresh: true` where this route exists.
11. `POST /api/client-connections/result` with `outcome: "disconnected"` says
    that the program took the setup off its computer and kept it to connect
    again. Nothing is revoked: the setup, its token, its skills credentials,
    the virtual key and OAuth grants stay. The setup's stored result gets
    `disconnectedAt`; an `applied` result or a fresh plan clears it. The
    connected-clients list shows a client as connected while one of its
    setups is; a client whose every setup is disconnected carries
    `disconnectedAt` and the machines it was disconnected on. The Connect
    page's own disconnect (`DELETE /api/connected-clients/:clientId`) still
    revokes the setups and the OAuth grant, so the next connect needs the
    approval.

The public routes of the program have no user, so they write no audit rows, as
the script route does not. The plan and the refresh each write a log line with
the app, the setup id and the program's version. The batch decision is audited like a single one, with
`{ status, clientIds, platform }`. The `ticket` and `revokeToken` logging fields
are redacted.

### Connect runs: the Connect page follows the connect

The Connect page's "Connect {App}" makes a connect run
(`routes/client-connection-run`, `services/client-connection-run.ts`), so that it
can show the connect as it goes:

1. `POST /api/client-connections/runs` `{ clientId, platform, gateway?, plugins?,
   exclude? }` (signed in) answers `{ id, expiresAt }`: 128 random bits in hex,
   to take within 15 minutes. The page puts the id in the `archestra://` link
   (`&run=`) and in the program's download (`?run=`, ignored by the file served).
2. The program takes it once: `POST /api/client-connections/runs/take` `{ run }`
   (public) answers `{ clientId }`; 409 when taken, 410 when expired, 404 when
   unknown.
3. The program names it in the batch start (`run`). The request keeps the run
   and the page's choices for the run's app (`gateway`, `plugins`, `exclude`);
   the review reports them on that app as `fromPage`, and the approval row
   starts from them rather than from the earlier setup. The start answers
   `fromPage: true` when the run brought choices: the program applies the
   approved plan whole, with no part kept off. An app the review would hide
   (its setup is `current`) shows when the run chose its parts, so that the
   person approves them. The run then follows
   the decision and the result of its app, both reports
   (after the setup, after the sign-in). Another account's decision declines
   the run; its approval also sets `approvedByAnotherAccount`.
4. `GET /api/client-connections/runs/:id` (the same user) answers its state:
   `waiting`, `taken`, `approval`, `working`, `done`, `failed`, `declined` or
   `expired`, the `plan` once the program redeemed it (the sign-in that ends
   the connect, `{ signIn: { howTo } | null }`), and the reported `result`
   (outcome, parts, sign-in).

5. A connect again with no approval names the run in the refresh
   (`POST /api/client-connections/refresh` `{ token, run }`): a taken run of
   the setup's own account, app and system goes on to `working` with
   `reconnect: true`, and then follows the result. The page leaves the
   approval step out for such a run and waits for no sign-in tab. A run of
   another account refuses the refresh (410), so that the click gets its own
   approval. So does a run whose choices differ from the kept setup: a part
   left out that the setup has or kept that it lacks (the tools of the MCP
   gateway count as kept when the setup names a gateway), another gateway
   (named by its id or its slug), or other plugins. That approval starts from the page's choices. A
   comparison that fails asks for the approval too. The page leaves out the
   parts the deployment does not offer the app, so that a setup without them
   matches. A refresh that follows a run with choices answers
   `fromPage: true`: the program applies the plan whole, with the parts it
   had turned off on the computer.

A run is no credential: it never stands in for the approval. A run that does
not fit a request (not taken, expired, of another app or system) is left out,
and the approval goes on. Runs live in the cache under the SHA-256 of their id
for an hour; making one is not audited, as the approval is.

## Claude Desktop

Use `--client claude-desktop` for the native app's Code and Cowork tabs.
The bootstrap opens a separate host terminal before starting the approval request.
That terminal passes `--desktop-terminal` to avoid opening another terminal and
continues running when the approved installer restarts Desktop.

This requires an allowed host-terminal tool. Computer use cannot be assumed
to type commands into a terminal. Cowork's execution
sandbox cannot configure the host app. Desktop Code can also deny localhost
network access. The Connect page offers Claude Desktop a downloaded installer,
with a terminal option for Desktops already on a third-party profile.
Do not infer the host OS from Cowork's sandbox or report sandbox edits as success.

## State and failure behavior

The shared PostgreSQL-backed cache holds pending requests and polling status with
an absolute expiry and TTL. It supports different replicas handling each step.
Only hashes of the polling secret and derived setup token are stored. Display
prefixes follow the existing setup-ticket convention. Raw setup scripts and raw
polling secrets are not stored in the cache. A batch request keeps each app's
ticket hash in the cache; the setup row keeps no batch id.

`cacheManager.getAndDelete` serializes competing approval/denial requests. It uses
an atomic database operation, so at most one decision succeeds. Transferring a
setup ticket checks user, organization, client, platform, expiry, and consumption
in a single model update. The browser's old setup command becomes invalid.

Polling is repeatable. Script redemption remains single-use. A lost script response
or a failure after the request is claimed requires starting again; no decision
retry can issue a second credential. Loss of pending cache state fails closed. Polling tolerates
network errors, HTTP 429, and HTTP 5xx until the original deadline. Initial creation
and script redemption are not automatically retried.

Public creation and polling have separate per-IP rate limits. Review and decision
use ordinary platform authentication and endpoint permissions. Success is audited
as `clientConnection.updated` with pending and approved/denied states, client, and
platform. The audit contains no polling proof or setup token. The `deviceCode`
logging field is redacted.

A reverse proxy must allow unauthenticated access to `/connect.md`, `/llms.txt`,
`GET /api/client-connections/installer`, `POST /api/client-connections`,
`POST /api/client-connections/poll`, the `archestra` program's routes
(`POST /api/client-connections/grant`, `/plan`, `/refresh`, `/reissue`,
`/result`, `/revoke` and `/whoami`), `POST /api/auth/oauth2/token` and
`/api/auth/oauth2/revoke`, and
`/api/archestra-cli`. Script redemption uses the existing public, one-time-token
endpoint. Review and decision must remain authenticated. Use the
frontend origin for `--url`; it serves both browser routes and API rewrites.
HTTPS is required except on loopback addresses for local development.

## Validation

From `platform/`:

```sh
pnpm --dir backend exec vitest run src/routes/client-connection/decision.client-connection.route.test.ts src/services/agent-connection-setup/bootstrap/client-connection-installer.unit.test.ts
pnpm --dir frontend exec vitest run src/app/connection/client-connection-approval.test.tsx src/app/connection/connect-command-panel.test.tsx
```

For a real run, use Tilt, fetch the installer from the local frontend, and run it
inside a disposable container or VM. Use Chrome to approve or deny the printed URL.
Check the generated client configuration and complete native MCP OAuth. Do not run
setup against a developer's personal client configuration as a test fixture.

Test the signed-out redirect, matching code requirement, mismatched client/OS,
denial, expired request, duplicate decision, transient polling failures, and
single-use script download. Check the original connection page still works without
`connectRequest` in its URL.
