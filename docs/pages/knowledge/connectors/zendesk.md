---
title: Zendesk
description: Connect Zendesk tickets and Help Center articles to Knowledge
order: 18
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

Support tickets hold what your team learned the hard way: which bugs keep coming back, the workaround that got a customer unblocked, and how the last escalation was resolved. Let agents answer from that history, so "has anyone seen this SSO error before?" finds the ticket that solved it.

**Indexed:** one document per ticket, with its subject, description and every comment. Optionally, published Help Center articles.

**Authentication:** a Zendesk OAuth client. Zendesk is retiring API tokens: accounts created since July 28, 2026 cannot use them, and every token stops working on April 30, 2027. The connector uses the client's identifier and secret to get short-lived access tokens, and asks for a new one when a token expires.

A Zendesk admin creates the client in **Admin Center → Apps and integrations → APIs → OAuth clients**. Set **Client kind** to **Confidential**, save, and copy the secret, which Zendesk shows only once. Zendesk counts the connector's requests as that admin's, and only admins can read the incremental ticket export this connector uses. If you set **Allowed scopes** on the client, include `read`.

## Connecting Zendesk

1. Go to **Knowledge → Connectors** and click **Create Connector**. Select **Zendesk** and name the connector.
2. Enter the Zendesk URL, the client's identifier and its secret. Open **Advanced** to filter tickets or add Help Center articles.
3. Choose the connector visibility and sync schedule.
4. Click **Create Connector**. Open the connector, use **Test Connection**, and check its first document sync run. Test Connection fails if the admin who created the OAuth client is no longer an admin.

| Field                         | Description                                                                                         |
| ----------------------------- | --------------------------------------------------------------------------------------------------- |
| Zendesk URL                   | Your account URL, such as `https://your-subdomain.zendesk.com`                                      |
| Client ID                     | The OAuth client's **Identifier**                                                       |
| Client Secret                 | The OAuth client's secret                                                                           |
| Ticket Statuses               | Comma-separated statuses to sync: `new`, `open`, `pending`, `hold`, `solved`, `closed` (optional, default: all) |
| Tags to Skip                  | Comma-separated ticket tags. Tickets with any of them are not synced (optional)                     |
| Include Help Center Articles  | Also sync published Help Center articles (default: off)                                             |
| Batch Size                    | Tickets per export page, up to 1000 (default: 100)                                                  |

## How syncing works

The first sync reads your whole ticket history. After that, each sync asks Zendesk only for tickets that changed since the last one, starting five minutes early so nothing slips through a gap. A sync that stops partway resumes from where it stopped.

The index follows Zendesk:

- A ticket deleted in Zendesk is removed from the index on the next sync.
- A ticket that changes and no longer matches **Ticket Statuses** or **Tags to Skip** is removed. Changing those filters does not touch tickets that were already indexed until each one changes again.
- A Help Center article that goes back to draft is removed. Archived or deleted articles stay indexed, because Zendesk does not report them in the article feed.

Each changed ticket costs one request for its comments, and Zendesk's export allows 10 requests a minute. When Zendesk rate-limits the connector, it waits as long as Zendesk asks and carries on, so a large first sync can take hours.

## Who can find Zendesk documents

The connector does not copy Zendesk's own access rules, so use **Organization-wide** or **Team-scoped** visibility. Ticket documents include internal notes, marked as such, so give access only to people who may read them in Zendesk.
