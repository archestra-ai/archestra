---
title: Webhook Triggers
description: Run an agent when another app sends a signed event
order: 8
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

When an error tracker records a new issue, or a monitoring alert fires, you often want an agent to look at it right away. The usual way to wire that up is to give the tool an API token and point it at the agent. But most apps that send webhooks can't send a bearer token of your choosing. What they can do is sign each request with a secret you share with them. Without a place that checks that signature, teams end up running a small relay of their own just to verify requests and pass them on.

A webhook trigger is that place, built in. It gives an agent a URL. The sender signs each event with a secret only it and Archestra know. Archestra checks the signature, copies the few values you name out of the payload, and starts a run of the agent with your instructions. Nothing unsigned gets through, and the agent never sees the whole payload.

Webhook triggers are an Enterprise feature.

## Signature Formats

Pick the format the sending app uses. Its webhook settings or docs say how it signs.

- **Standard Webhooks:** the [open specification](https://www.standardwebhooks.com) many apps follow. There is nothing else to set.
- **HMAC-SHA256:** for every other app. Name the **Signature header** the app sends. The signature can be hex or base64.

HMAC-SHA256 has three optional settings under **Advanced**:

| Setting | Set it when |
| --- | --- |
| Signature prefix | The header has text before the signature, such as `sha256=` |
| Timestamp header | The app signs `timestamp:body`, with a Unix timestamp in this header |
| Delivery ID header | The app sends an id that stays the same when it retries |

For example, an app that sends `X-Hub-Signature-256: sha256=<hex>` needs the signature header `X-Hub-Signature-256` and the prefix `sha256=`.

Turn on signed timestamps when the app offers them. A signed timestamp more than five minutes off is refused, so an old request can't be sent again. Either way, a request carrying exactly what an earlier delivery signed is a repeat, whatever delivery id it carries, and starts nothing while that delivery is kept.

## Add a Trigger

1. Open the agent and find **Webhook triggers**.
2. Click **Add webhook trigger**.
3. Pick the **Signature format**, and paste the **Signing secret** the sending app uses.
4. Write the **Instructions**: what the agent should do with each event.
5. Under **Fields**, name the payload values the agent needs, one `name = /json/pointer` per line. For example, `issueId = /data/issue/id`.
6. Save, then copy the trigger's URL into the sender.

Each run's message is your instructions, followed by the field values as JSON. The values are marked as untrusted data from the sender, since anyone who can create an issue or alert decides what they say.

To run the trigger as a service account instead of yourself, pick it under **Run as**. You need authority over that account, and its owner approves the delegation.

## Filters, Cooldowns, and Repeats

These are under **Advanced**.

- **Filters:** only events where every line matches start a run. `/action = created, unresolved` lets through only events whose `action` is one of those two. Other events get a `200` and are dropped.
- **Cooldown:** after a run starts, events of the same group are recorded but start nothing for this many seconds. **Cooldown per field** names the fields that make a group, such as an agent id, so one noisy source doesn't silence the others.
- **Ignore repeats within:** for apps that send no delivery id, an event whose field values match a recent one is ignored.

A retry of an event already accepted is answered `200` and starts nothing.

## Rotate the Secret

Edit the trigger and paste the new secret. To switch the sending app over without dropping events, set **Keep the old secret working for** a few minutes. Both secrets verify events until then.

## See What Arrived

Each event that starts a run, or fails to start one, is written to the audit log as **Webhook trigger delivered**, with its field values and the run or error. **View in logs** in the trigger's menu opens [Logs](/docs/insights/logs) narrowed to that trigger, with its changes alongside; it needs permission to see the whole audit log. Events dropped by a filter, a cooldown, or as a repeat are not logged.

## Exposing the URL

The URL is `/api/webhooks/triggers/<id>` on your Archestra host. The sender must reach it from the internet. See [Public Webhook Endpoints](/docs/admin/deployment/networking#public-webhook-endpoints) for ways to expose only the webhook paths.

## Terraform

Use the `archestra_webhook_trigger` resource. Its secret is write-only: pass it as `secret_wo`, and bump `secret_wo_version` to rotate it.
