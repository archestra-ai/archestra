---
title: Workload Authorization Grant
description: Let each agent call MCP servers with a grant Archestra signs for it, with no user and no stored secret
order: 6
enterprise: "Workload Authorization Grant sign-in"
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

Call MCP servers whose authorization server accepts [Workload Authorization Grants](https://datatracker.ietf.org/doc/draft-carleton-workload-authz-grant/) as each agent itself. Archestra signs a five-minute grant that names the agent, the authorization server exchanges it for an access token, and the token goes on the agent's requests. You register one issuer at the authorization server, and nothing per agent: no client, no secret, no browser sign-in.

Use it for an agent that runs on its own, such as a scheduled one. When the server should act for the person using the agent, use [OAuth 2.1](/docs/mcp/authentication/servers) instead.

## Trust Your Organization's Issuer

Each organization has its own issuer of grants. Archestra shows it under **Workload Authorization Grant** when you add the server, such as `https://archestra.example.com/api/agent-identity/wag/<organization ID>`.

At the server's authorization server, add that URL as a workload identity provider. Its signing keys are found from the issuer's metadata, at `<issuer>/.well-known/openid-configuration` and at the [RFC 8414](https://www.rfc-editor.org/rfc/rfc8414) path. The JWK Set is at `<issuer>/keys`.

What a grant holds:

| Claim | Value |
| --- | --- |
| `iss` | Your organization's issuer |
| `sub` | The agent's ID. `platform` when Archestra lists the server's tools. |
| `aud` | The authorization server's issuer |
| `nickname` | The agent's name, cut to 64 characters. For display only. |
| `scope` | The scopes you set on the server, if any |

The grant is an ES256 JWT of type `oauth-wag+jwt`, valid for five minutes, with a `jti` that is never reused. The keys are the ones that sign [SPIFFE agent identities](/docs/agents/identity/spiffe), rotated every 30 days.

## Add the Server

1. [Add a remote MCP server](/docs/mcp/servers/adding) with its URL.
2. Under authentication, pick **Workload Authorization Grant**.
3. Set **Scopes** if the authorization server expects the grant to ask for some.
4. Set **Authorization Server** to its issuer URL only when the MCP server publishes no [protected resource metadata](https://www.rfc-editor.org/rfc/rfc9728) that names it.

Optional settings:

| Setting | Use it when |
| --- | --- |
| **Access Token Scopes** | The token should carry fewer scopes than the grant asserts. Archestra sends them as `scope` with the token request. Each must be one of **Scopes**. Left empty, no `scope` is sent and the authorization server grants from the grant's own. |
| **Grant Audience** | The authorization server expects an `aud` other than its issuer URL, such as its token endpoint. |
| **Workload Identity Provider Token Endpoint** | Another workload identity provider issues the grants. See below. |

To check it works, call one of the server's tools from an agent. The authorization server's records then show the agent's ID and name.

## Use Another Workload Identity Provider

When the authorization server trusts a workload identity provider other than Archestra, Archestra can get each grant from that provider instead of signing it:

1. At the provider, trust Archestra's [SPIFFE issuer](/docs/agents/identity/spiffe). The form shows its URL once you enter the provider's token endpoint.
2. Set **Workload Identity Provider Token Endpoint** on the MCP server.
3. Set **JWT-SVID Audience** if the provider expects an audience other than its token endpoint's origin.

For each agent, Archestra sends the provider an [RFC 8693](https://www.rfc-editor.org/rfc/rfc8693) token exchange: the agent's JWT-SVID as `subject_token` (type `urn:ietf:params:oauth:token-type:jwt`), `requested_token_type=urn:ietf:params:oauth:token-type:wag`, the authorization server as `audience`, and **Scopes** as `scope`. The JWT-SVID's `sub` is `spiffe://<trust domain>/agent/<agent ID>`, or `spiffe://<trust domain>/platform` when Archestra lists the server's tools. The provider must answer with `issued_token_type=urn:ietf:params:oauth:token-type:wag` and `token_type=N_A`. Archestra passes the grant to the authorization server without reading it.

What to know:

- Only agents call these tools. An App's call is refused, since it has no agent to act as.
- Archestra keeps each agent's token until shortly before it expires, then exchanges a new grant. There are no refresh tokens.
- The authorization server decides which agents may call and with which scopes. Archestra only vouches for who the agent is.
- Archestra sends the server's URL as `resource`. The authorization server should issue a token that works at that server only, so one server cannot reuse an agent's token at another.

## Troubleshooting

| What the tool call returns | Fix |
| --- | --- |
| "The authorization server refused the Workload Authorization Grant …" | Read the reason after it. For `invalid_grant`, add your organization's issuer at the authorization server. |
| "The workload identity provider at … refused to issue a Workload Authorization Grant …" | Read the reason after it. For `invalid_grant`, trust Archestra's SPIFFE issuer at the provider. |
| "… answered without a Workload Authorization Grant" | The provider must return `issued_token_type=urn:ietf:params:oauth:token-type:wag` and `token_type=N_A`. |
| "… names no authorization server" | Set **Authorization Server** on the MCP server |
| "… does not accept Workload Authorization Grants" | The authorization server lists other grant profiles only. Pick another sign-in method. |
| "… so only agents can call its tools" | The call came from an App. Call the tool from an agent. |

To accept grants from agents on another platform at your own MCP gateways, see [Workload Identity Federation](/docs/admin/identity/workload-identity#workload-authorization-grants).
