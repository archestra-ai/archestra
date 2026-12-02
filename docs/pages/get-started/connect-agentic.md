## Disconnecting and Guardrails Exemption

When a signed-in user disconnects an agent from **Connect**, Archestra includes a short-lived disconnect reference ([`GET /api/connected-clients/disconnect-reference`](/docs/reference/api/apps#tag/connection-setups/GET/api/connected-clients/disconnect-reference)) in the cleanup prompt:

- The reference lasts ten minutes and is issued only to a signed-in browser session (never to an API key or service account).
- Guardrails exempt the first conversation of that user that presents the reference until it expires, because cleanup removes the MCP gateway and the Guardrails helper tools that an approval flow would require.
- For Cursor, the local hook caches the exemption deadline so cleanup completes even if Archestra stops answering or access is revoked partway through.
