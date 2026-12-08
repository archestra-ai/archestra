---
name: archestra-dev-chatops-parity
description: Use when adding or changing a user-facing feature of the Slack or MS Teams ChatOps integration (replies, cards, buttons, questions, streaming, typing, commands, runtime notices, agent context). The other provider ships in the same PR.
---

# Slack and MS Teams feature parity

Slack and MS Teams are the two main ChatOps providers. A feature added to one
and left out of the other becomes a gap nobody tracks. **A PR that adds or
changes a user-facing feature in one of them also implements it for the other,
in the same PR.**

## Where the code lives

All paths are under `platform/backend/src/`.

- `types/chatops.ts`: `ChatOpsProvider`. Prefer an optional provider method that
  both providers implement over a `providerId === "slack"` branch in shared code.
- `agents/chatops/chatops-manager.ts`: shared orchestration. Before you finish,
  grep it for `providerId === "slack"`, `providerId !== "slack"` and
  `instanceof SlackProvider`. Each hit is either a deliberate platform
  difference or a gap.
- `agents/chatops/slack-*.ts` and `agents/chatops/ms-teams-*.ts`: provider code.
  Shared logic (question state, reply composition rules) goes in a
  provider-neutral module such as `chatops-question.ts`. Each provider only
  draws and transports it.
- `routes/chatops.ts`: Teams webhooks, commands, `/help` card.
- `archestra-mcp-server/tasks.ts` and `task-queue/handlers/`: runtime-run
  progress updates and notices that post into threads.

## Mapping Slack features to Teams

| Slack | MS Teams |
| --- | --- |
| Block Kit message, buttons, checkboxes | Adaptive Card 1.4 (`Action.Submit`, `Input.ChoiceSet`) sent through `continueConversation` |
| `block_actions` click | Message activity whose `value` holds the card's data merged with its inputs. Route it in `MSTeamsProvider.processActivity` |
| `chat.update` | `updateActivity` with the same id. Set `attachments: []` to replace a card with text |
| Ephemeral message | None. Reply in the thread, or update the card |
| Assistant status ("is thinking…") | 1:1 and group chats: typing activity, resent every few seconds. Channels: a "Thinking..." placeholder message |
| Reply streaming and native Stop | 1:1 chats: the Teams streaming API (`streaminfo` entities), whose Stop arrives as a 403. Channels and group chats: an edited message with a Stop button |
| `markdown` block (no image syntax) | Teams Markdown renders `![alt](url)` inline |
| Permalink API | Built deep link (`https://teams.microsoft.com/l/message/...`) |
| Channel purpose | Graph channel `description` (needs a Graph permission) |
| Thread history in every thread | Graph history in channel threads; 1:1 and group chats use server-side sessions |
| Message size: 50 blocks per message | About 28 KB per activity. Split long replies |

## When the other platform cannot do it

Some features have no equivalent (Teams has no ephemeral messages, and channels
have no streaming API). Then:

1. Build the closest behavior the platform allows (for example, a thread reply
   instead of an ephemeral message), or leave it out on purpose.
2. Say why in a code comment at the branch, and name the gap in the PR
   description.

Never leave the other provider out silently, and never defer it to a follow-up
PR without saying so in the description.

## Testing

- Write unit tests for both providers' builders and handlers. Fake only the
  transport (the Slack `WebClient`, or Teams send, update and delete).
- Exercise the feature end to end in both Slack and MS Teams on a local stack
  before the PR is ready, and describe both runs in the PR's "Exercised"
  section (see `archestra-pr-hygiene`).
