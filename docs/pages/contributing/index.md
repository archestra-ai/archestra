---
title: Contributing
description: Propose changes and report bugs through GitHub issues, and report vulnerabilities privately
order: 10
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

Tell us what to build, and we build it. Describe the change in a GitHub issue. If the maintainers agree, they implement it with coding agents.

Archestra takes contributions as human-written issues, not code. The developer pages in this section are for maintainers, and for anyone who runs Archestra from source.

<span id="opening-an-issue"></span>

## Open an Issue

Open an issue on [GitHub](https://github.com/archestra-ai/archestra/issues/new/choose) and pick the template that fits:

- **Create an issue:** report a bug or propose a change. Include reproduction steps, your Archestra version, and whether you run Docker or Helm.
- **Add an LLM provider:** request support for a new model provider.
- **Add a knowledge connector:** request a new data source for knowledge bases.

Provider and connector requests need a link to the service's API documentation.

<span id="talking-to-the-team"></span>

## Talk to the Team

To discuss an idea before you file it, ask in the [Slack community](https://archestra.ai/join-slack).

<span id="reporting-a-vulnerability"></span><span id="security"></span>

## Report a Vulnerability

On December 16, 2026, we changed how we handle external vulnerability reports.

Like the rest of the industry, we receive a huge number of AI-generated reports about vulnerabilities that do not exist. A published advisory is the main incentive behind them, so we decided to remove it. We no longer publish the original text of a security report or the name of its author, though we of course reserve the right to pay bounties. We know this is an unusual step, and we hope to publish these advisories once the situation in the industry settles down.

What stays the same:

- **Disclosure.** As an open source project, we disclose vulnerabilities once they are fixed.
- **Our obligations to customers.** We hold ourselves to the same strict standards for keeping customers informed and fixing vulnerabilities. We run regular penetration tests and ship patched versions.

If you have a security report, please send it to [security@archestra.ai](mailto:security@archestra.ai). Include:

- The affected Archestra version, and whether you run Docker or Helm.
- Steps to reproduce, or a minimal proof of concept.
- The impact, such as unauthorized data access, privilege escalation, or code execution.

If you are evaluating Archestra and care about security as much as we do, write to [sales@archestra.ai](mailto:sales@archestra.ai). We will gladly provide evidence and information.

## Bug Bounty

Archestra has no formal bug bounty program. The security team may award a bounty for a critical vulnerability that is reported privately.
