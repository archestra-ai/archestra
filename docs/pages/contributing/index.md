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

Given the tense situation across the industry caused by AI-driven cybersecurity threats, we revised our policies on December 16, 2026.

Unfortunately, like any other IT company right now, we receive a huge number of meaningless AI-generated reports about vulnerabilities that do not exist. We have decided to remove the main incentive behind them: we will not publish security advisories based on external reports, even after the vulnerabilities have been fixed. We know this is an unusual step, and we hope for your understanding. We reserve the right to pay bounties. We continue to fix vulnerabilities as before, proactively run regular penetration tests, and ship patched versions to our users immediately.

If you have a security report, please send it to [security@archestra.ai](mailto:security@archestra.ai). Include:

- The affected Archestra version, and whether you run Docker or Helm.
- Steps to reproduce, or a minimal proof of concept.
- The impact, such as unauthorized data access, privilege escalation, or code execution.

If you are evaluating Archestra as a customer and are concerned about security (as we are), please write to [sales@archestra.ai](mailto:sales@archestra.ai). We will gladly provide evidence and information.

## Bug Bounty

Archestra has no formal bug bounty program. The security team may award a bounty for a critical vulnerability that is reported privately.
