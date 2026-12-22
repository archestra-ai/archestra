---
title: Webhook Triggers
description: Run an agent when Sentry, PostHog, Grafana, or GitHub sends a signed event
order: 2
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

When a new error lands in Sentry, or a Grafana alert fires, you often want an agent to look at it right away. The usual way to wire that up is to give the tool an API token and point it at the agent. But Sentry, PostHog, and Grafana can't send a bearer token of your choosing. What they can do is sign each request with a secret you share with them. Without a place that checks that signature, teams end up running a small relay of their own just to verify requests and pass them on.

A webhook trigger is that place, built in. It gives an agent a URL. The sender signs each event with a secret only it and Archestra know. Archestra checks the signature, copies the few values you name out of the payload, and starts a run of the agent with your instructions. Nothing unsigned gets through, and the agent never sees the whole payload.

Webhook triggers are an Enterprise feature. Turn them on with [`ARCHESTRA_WEBHOOK_TRIGGERS_ENABLED`](/docs/admin/deployment/configuration#ARCHESTRA_WEBHOOK_TRIGGERS_ENABLED).

## Supported Senders

| Sender | Signature it checks | Retries recognized by |
| --- | --- | --- |
| Standard Webhooks (PostHog, Svix, and others) | `webhook-signature` over the id, timestamp, and body | `webhook-id` |
| Sentry | `Sentry-Hook-Signature` over the body | `Request-ID`, or the same body |
| Grafana alerting | `X-Grafana-Alerting-Signature` over the timestamp and body | Field values, within the repeat window |
| GitHub | `X-Hub-Signature-256` over the body | `X-GitHub-Delivery`, or the same body |

A signed timestamp older or newer than five minutes is refused. A request carrying exactly what an earlier delivery signed is a repeat, whatever delivery id it carries, so a copied request cannot start a second run while that delivery is kept.

In Grafana, turn on HMAC signing in the webhook contact point and set its **Timestamp header** to `X-Grafana-Alerting-Timestamp`. Without a signed timestamp, every delivery is refused.

## Add a Trigger

1. Open the agent and find **Webhook triggers**.
2. Click **Add webhook trigger**.
3. Pick the **Sender**, and paste the **Signing secret** it gave you.
4. Write the **Instructions**: what the agent should do with each event.
5. Under **Fields**, name the payload values the agent needs, one `name = /json/pointer` per line. For a Sentry issue, `issueId = /data/issue/id`.
6. Save, then copy the trigger's URL into the sender.

Each run's message is your instructions, followed by the field values as JSON. The values are marked as untrusted data from the sender, since anyone who can create an issue or alert decides what they say.

To run the trigger as a service account instead of yourself, pick it under **Run as**. You need authority over that account, and its owner approves the delegation.

## Filters, Cooldowns, and Repeats

These are under **Advanced**.

- **Filters:** only events where every line matches start a run. `/action = created, unresolved` lets through only those two Sentry actions. Other events get a `200` and are dropped.
- **Cooldown:** after a run starts, events of the same group are recorded but start nothing for this many seconds. **Cooldown per field** names the fields that make a group, such as an agent id, so one noisy source doesn't silence the others.
- **Ignore repeats within:** for senders without a delivery id, such as Grafana, an event whose field values match a recent one is ignored.

A retry of an event already accepted is answered `200` and starts nothing.

## Rotate the Secret

Edit the trigger and paste the new secret. To switch the sender over without dropping events, set **Keep the old secret working for** a few minutes. Both secrets verify events until then.

## See What Arrived

**Recent deliveries** in the trigger's menu lists the last events: their field values, and whether each started a run, was held by the cooldown, or failed. Deliveries are kept for 30 days.

## Exposing the URL

The URL is `/api/webhooks/triggers/<id>` on your Archestra host. The sender must reach it from the internet. See [Public Webhook Endpoints](/docs/admin/deployment/networking#public-webhook-endpoints) for ways to expose only the webhook paths.

## Terraform

Use the `archestra_webhook_trigger` resource. Its secret is write-only: pass it as `secret_wo`, and bump `secret_wo_version` to rotate it.
