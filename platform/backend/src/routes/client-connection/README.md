# Browser-approved client setup

The `archestra` app, which a person gets from the Connect page, connects the
coding agents on their computer after they approve it in the browser. The
single-app protocol below was the one of the old per-agent installer. No route
serves that installer any more: its code stays in
`services/agent-connection-setup/bootstrap` to be ported to the app. It still
speaks the old protocol (a display code and a poll), which the routes no
longer serve: a port must move it to the loopback sign-in below. The public
`/connect.md` points agents to the Connect page. `/llms.txt` links to it.
The frontend root document also links to `/llms.txt` with `rel="describedby"`.

## Protocol

No code is shown to the person on either side. The browser takes the answer to
the program on its own computer: an authorization code with PKCE over a
loopback redirect (RFC 8252, RFC 7636), in `services/loopback-sign-in.ts`.

1. The program (or the installer) listens on `http://127.0.0.1:<port>/<path>`
   (or `http://[::1]:<port>/<path>`; port 1024-65535, no query or fragment,
   never `localhost`). It makes a random PKCE verifier and `state`.
2. `POST /api/client-connections` with `{ clientId, platform }` (or the batch
   shape below) and `redirectUri`, `codeChallenge`
   (base64url(sha256(verifier)), S256 only) and `state` starts a ten-minute
   request. It returns `{ id, exchangeKey, verificationPath, expiresAt }`.
   `exchangeKey` is half of the request's secret: the server keeps the other
   half, and the secret (what every later step calls `deviceCode`) is
   base64url(sha256("archestra-sign-in-v1\n" + exchangeKey + "\n" +
   serverHalf)). Until the exchange nobody but the server knows it, not even
   whoever started the request, so an approval link sent to someone else
   gives the sender nothing.
3. Open the verification path on the deployment's frontend origin. The existing
   sign-in flow preserves the URL through login and SSO. The existing Connection
   page resolves permitted defaults and creates the user's setup ticket.
4. `GET /api/client-connections/:id` requires platform authentication and returns
   the request id, `kind: "single"`, client, platform, device name, expiry,
   the requested options, and `clients` (the one app, as a new connection).
5. `POST /api/client-connections/:id/decision` requires platform authentication.
   An approval submits `{ decision: "approve", setupId }`; denial submits
   `{ decision: "deny" }`. The pending request is consumed atomically before
   transferring an owned, unused, unexpired, matching setup ticket to the
   request. The answer has `redirectTo`, where the browser goes next:
   `<redirectUri>?code=<code>&state=<state>` on approval (a single-use
   authorization code, five minutes at most), and
   `<redirectUri>?error=access_denied&state=<state>` on denial.
6. The program checks `state`, then `POST /api/client-connections/token`
   `{ code, codeVerifier, exchangeKey }` takes the code once and answers
   `{ status: "approved", deviceCode, clients? }`. An unknown, used or expired
   code, a wrong verifier or a wrong exchange key answers 400 and uses the code
   up.
7. On approval it downloads `/api/connection-setups/script/archestra_con_<deviceCode>`.
   The existing script route atomically consumes the ticket and revalidates access
   before rendering. The installer saves the script in a private temporary
   directory, runs Bash or PowerShell, then removes the directory. Windows uses
   a process-scoped execution-policy bypass, matching the existing in-memory
   PowerShell setup flow; it does not change the machine execution policy.

This is an application-specific approval protocol, shaped like an OAuth
authorization-code grant with PKCE, not an OAuth device grant. The configured MCP client still performs native OAuth separately.
The installer never receives the browser's login cookie or an OAuth access token.
Cursor's model settings are written to its settings database (`state.vscdb`) by the setup script, pointing at the Unified Model API with a multi-provider virtual key. Its marketplace setup remains manual.

## `archestra connect`: several apps in one approval

The `archestra` program connects several apps of one computer with one browser
approval. It uses the same request, review, decision and token routes, with a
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
   review reports it as `fromProgram`. The manifest lists `exclude` in `startFields`;
   a program sends it nowhere else, since the body is strict.
3. The program opens the verification path in a browser tab, as the installer
   does, and waits on its loopback address. `GET /api/client-connections/:id` returns `kind: "batch"` and, per app, the
   earlier choices to start from: the receipt's setup when it is the caller's
   own, else the caller's latest redeemed setup of that app on the same
   computer. Another user's setup id is ignored.
4. The decision `{ decision: "approve", setups: [{ clientId, setupId }] }` binds
   a subset of the requested apps in one transaction. One setup that does not
   match binds nothing; the request is put back without answering the terminal,
   so the user can fix the row and approve again.
5. The token exchange answers `clients: [{ clientId, expiresAt }]` on
   approval. If the publication of the approval was lost, the exchange
   recovers it from the bound setups.
   A sign-in (`signIn: true`) may carry the `setupCode` of a login command
   copied from Archestra (`POST /api/desktop-devices/setup-codes`,
   `services/cli-setup-code.ts`): the person's approval itself. A code lasts
   10 minutes, and a new code for the same command (login or MCP bridge) ends
   the one before. The command passes it in `ARCHESTRA_SETUP_CODE`. The
   start then builds and binds each app's setup for the person and
   organization of the code, as the sign-in decision does, and answers
   `{ status: "approved", deviceCode, clients }` with no browser. A setup code
   works once, for this start or the MCP bridge's, whichever comes first; an
   unknown, used or expired one answers 410.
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
   With `lifetimeSeconds` (5 minutes to 30 days; the manifest lists it in
   `grantFields`), a new grant is a fixed one: scopes
   `connect mcp llm:proxy` with no `offline_access`, and it ends that many
   seconds after it starts. A refresh rotates its tokens but never moves that
   end, and every token of it, derived ones included, ends no later. A dev
   build of the program asks for one hour and keeps the grant in a file.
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
   `{ token, setupId, programVersion? }` answers `{ plan }` for the same
   person, app and setup, through the same re-validation and builder as a
   redemption. The connect token must own the setup. The plan carries the same
   token, so concurrent refreshes are safe. The setup's marketplace credential
   and skills share link are replaced, and the ones of before end. 404: the
   setup does not belong to the grant. 410: the setup is revoked, what it gives
   can no longer be given to its person.
   409: the app has no plan builder.
   After a 404 or 410, a signed-in program asks
   `POST /api/client-connections/setups` for a new setup, with `mode:
   "current"` and the old setup's id. The server builds it from the old choices,
   for example when the provider key of the old setup was deleted. An app it
   does not set up is in `refused`, with the reason. So is one whose setup was
   revoked by someone else than its person: it is never made again on its own,
   only by a new sign-in, or once the person forgets the old setup
   (`archestra disconnect <app> --forget`) and connects the app anew. No route
   revokes another person's setup today.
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
   `POST /api/client-connections/setups/check`
   `{ token, setups: [{ setupId, exclude }] }` (`exclude`: the parts that are
   off on the computer, which do not count) answers
   `{ setups: [{ setupId, ended }] }`: whether the app of each setup gets
   refused now, with a `reason` for the person and the `remedy` (`connect` the
   app again, or ask an `admin`). It changes nothing, so the program asks it
   for the status it shows of each app. What only a new plan needs (a skill, a
   plugin, a switch of the Connect page) never ends a connected app, although
   the refresh refuses for it. A setup that is not the grant's, or that could not be
   checked, is missing from the answer: not known, never ended. The manifest
   says `setupCheck: true` where this route exists.
11. `POST /api/client-connections/result` with `outcome: "disconnected"` says
    that the program took the setup off its computer and kept it to connect
    again. Nothing is revoked: the setup, its token, its skills credentials,
    the virtual key and OAuth grants stay. The setup's stored result gets
    `disconnectedAt`; an `applied` result or a fresh plan clears it. The
    connected-clients list shows a client as connected while one of its
    setups is; a client whose every setup is disconnected carries
    `disconnectedAt` and the machines it was disconnected on.

The public routes of the program have no user, so they write no audit rows, as
the script route does not. The plan and the refresh each write a log line with
the app, the setup id and the program's version. The batch decision is audited like a single one, with
`{ status, clientIds, platform }`. The `ticket` and `revokeToken` logging fields
are redacted.

## Claude Desktop

Use `--client claude-desktop` for the native app's Code and Cowork tabs.
The bootstrap opens a separate host terminal before starting the approval request.
That terminal passes `--desktop-terminal` to avoid opening another terminal and
continues running when the approved installer restarts Desktop.

This requires an allowed host-terminal tool. Computer use cannot be assumed
to type commands into a terminal. Cowork's execution
sandbox cannot configure the host app. Desktop Code can also deny localhost
network access.
Do not infer the host OS from Cowork's sandbox or report sandbox edits as success.

## State and failure behavior

The shared PostgreSQL-backed cache holds pending requests, each request's
approval status and the authorization codes, with an absolute expiry and TTL.
It supports different replicas handling each step. Only hashes of the
request's secret, of the exchange key, of each code and of the derived setup
tokens are stored, with the server's half of the secret; never the secret
itself. Display prefixes follow the existing setup-ticket convention. Raw setup
scripts are not stored in the cache. A batch request keeps each app's ticket
hash in the cache; the setup row keeps no batch id.

`cacheManager.getAndDelete` serializes competing approval/denial requests and
competing exchanges of one code. It uses an atomic database operation, so at
most one decision and one exchange succeed. Transferring a setup ticket checks
user, organization, client, platform, expiry, and consumption in a single model
update. The browser's old setup command becomes invalid.

An authorization code is single-use, and so is script redemption. A lost
exchange answer, a lost script response or a failure after the request is
claimed requires starting again; no decision retry can issue a second
credential. Loss of pending cache state fails closed. Initial creation, the
exchange and script redemption are not automatically retried.

Public creation and the exchange have separate per-IP rate limits. Review and
decision use ordinary platform authentication and endpoint permissions. Success
is audited as `clientConnection.updated` with pending and approved/denied
states, client, and platform. The audit contains no secret, code or setup
token, and never `redirectTo`. The `deviceCode`, `exchangeKey`,
`codeVerifier`, `setupCode` and `redirectTo` logging fields are redacted.

A reverse proxy must allow unauthenticated access to `/connect.md`, `/llms.txt`,
`POST /api/client-connections`,
`POST /api/client-connections/token`, the `archestra` program's routes
(`POST /api/client-connections/grant`, `/plan`, `/refresh`, `/setups`,
`/setups/check`, `/reissue`, `/result`, `/revoke` and `/whoami`), `POST /api/auth/oauth2/token` and
`/api/auth/oauth2/revoke`, and
`/api/archestra-cli`. Script redemption uses the existing public, one-time-token
endpoint. Review and decision must remain authenticated. Use the
frontend origin for `--url`; it serves both browser routes and API rewrites.
HTTPS is required except on loopback addresses for local development.

## Validation

From `platform/`:

```sh
pnpm --dir backend exec vitest run src/routes/client-connection src/services/agent-connection-setup/bootstrap/client-connection-installer.unit.test.ts
pnpm --dir frontend exec vitest run src/app/connection
```

For a real run, use the `archestra` app against a local stack, and approve or deny
its request in Chrome. Do not run setup against a developer's personal client
configuration as a test fixture.

Test the signed-out redirect, the redirect to the program, denial, expired request,
duplicate decision, a reused code and transient cache failures. Check the Connect page still
works without `connectRequest` in its URL.
