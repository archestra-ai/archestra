---
name: archestra-dev-chatops-parity
description: Use when adding or changing a user-facing feature of the Slack or MS Teams ChatOps integration (replies, cards, buttons, questions, streaming, typing, commands, runtime notices, agent context). The other provider ships in the same PR.
---

# Slack and MS Teams feature parity

**A PR that adds or changes a user-facing feature in Slack or MS Teams also
implements it for the other, in the same PR.**

## Where the code lives

Under `platform/backend/src/`:

- `types/chatops.ts`: `ChatOpsProvider`. Prefer an optional provider method both
  providers implement over a `providerId === "slack"` branch in shared code.
- `agents/chatops/chatops-manager.ts`: shared orchestration. Grep it for
  `providerId === "slack"` and `instanceof SlackProvider`; each hit is either a
  deliberate platform difference or a gap.
- `agents/chatops/slack-*.ts`, `agents/chatops/ms-teams-*.ts`: provider code.
  Shared logic goes in a provider-neutral module such as `chatops-question.ts`.

## When the other platform cannot do it

Build the closest behavior the platform allows, or leave it out on purpose. Say
why in a code comment at the branch and name the gap in the PR description.
Never leave the other provider out silently.

## Testing

Unit-test both providers, faking only the transport. Exercise the feature end to
end in both Slack and MS Teams before the PR is ready, and describe both runs in
the PR.
