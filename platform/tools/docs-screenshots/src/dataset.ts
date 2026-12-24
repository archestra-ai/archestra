/**
 * The demo organization every docs screenshot shows: a mid-size software company
 * with a few teams, the agents they run, the tools those agents use, and the
 * knowledge they draw on. Names are fictional and generic — never a real customer.
 * Add to this when a new screenshot needs data; the seeder only ever creates
 * what's missing, so additions are safe to re-run anywhere.
 */

export const TEAMS = [
  {
    name: "Platform Engineering",
    description: "Owns CI, infrastructure, and internal developer tools",
  },
  {
    name: "Customer Support",
    description: "Tier 1 and tier 2 support across chat and email",
  },
  {
    name: "Data Science",
    description: "Forecasting, experimentation, and analytics",
  },
  { name: "Security", description: "AppSec, IAM, and incident response" },
] as const;

export const ENVIRONMENTS = [
  { name: "staging", namespace: "archestra-staging" },
  { name: "production", namespace: "archestra-production" },
] as const;

export const AGENTS = [
  {
    name: "Support Triage",
    icon: "🎧",
    description:
      "Classifies incoming tickets, drafts first replies, and routes escalations",
    systemPrompt:
      "You triage customer support tickets. Classify each ticket by product area and urgency, draft a first reply in the customer's language, and escalate anything involving billing disputes or data loss to a human.",
  },
  {
    name: "Incident Responder",
    icon: "🚨",
    description:
      "Summarizes alerts, pulls recent deploys, and drafts the incident timeline",
    systemPrompt:
      "You help on-call engineers during incidents. Summarize the firing alerts, list deploys from the last six hours, and keep a running timeline in the incident channel.",
  },
  {
    name: "Research Assistant",
    icon: "🔎",
    description:
      "Answers questions from the engineering handbook with citations",
    systemPrompt:
      "Answer questions using the engineering handbook knowledge base. Always cite the source document, and say so when the handbook doesn't cover the question.",
  },
  {
    name: "Release Notes Writer",
    icon: "📝",
    description:
      "Turns merged pull requests into customer-facing release notes",
    systemPrompt:
      "Write release notes from the merged pull requests you're given. Group changes into Features, Improvements, and Fixes, and keep each entry to one sentence a customer can understand.",
  },
  {
    name: "Sales Ops Analyst",
    icon: "📊",
    description: "Builds weekly pipeline reports from the CRM export",
    systemPrompt:
      "Build the weekly pipeline report: new opportunities, stage changes, and deals at risk. Flag any deal whose close date slipped more than twice.",
  },
  {
    name: "Task Router",
    icon: "🧭",
    description:
      "Distributes coding work across dedicated runtime workers with automatic failover",
    systemPrompt:
      "Delegate implementation and debugging tasks to your assigned runtime workers, and summarize what each worker completed.",
  },
  {
    name: "Worker Claude Code",
    icon: "🛠️",
    description:
      "Primary Claude Code worker for feature implementation and pull requests",
    systemPrompt:
      "Implement requested repository changes, run tests, and summarize the diff.",
  },
  {
    name: "Worker Codex",
    icon: "⚙️",
    description: "Secondary Codex worker for parallel tasks and overflow runs",
    systemPrompt:
      "Implement requested repository changes, verify tests pass, and report results.",
  },
  {
    name: "Worker OpenCode",
    icon: "🧪",
    description: "Canary OpenCode worker for gradual runtime rollouts",
    systemPrompt:
      "Handle delegated repository tasks and report test outcomes clearly.",
  },
] as const;

/**
 * Dedicated Agent Runtime configurations seeded directly on worker agents
 * so the Subagents screenshot works whether or not the stack has Kubernetes.
 */
export const AGENT_RUNTIMES = [
  {
    agent: "Worker Claude Code",
    runtime: {
      image: "ghcr.io/archestra-ai/agent-claude-code:latest",
      command: ["archestra-claude-code"],
      inferenceProtocol: "anthropic",
      backend: "kubernetes",
      steerMode: "tmux_keys",
      privileged: false,
      environment: null,
      credentials: null,
      ttlHours: null,
      idleTimeoutMinutes: null,
    },
  },
  {
    agent: "Worker Codex",
    runtime: {
      image: "ghcr.io/archestra-ai/agent-codex:latest",
      command: ["archestra-codex"],
      inferenceProtocol: "openai_responses",
      backend: "kubernetes",
      steerMode: "tmux_keys",
      privileged: false,
      environment: null,
      credentials: null,
      ttlHours: null,
      idleTimeoutMinutes: null,
    },
  },
  {
    agent: "Worker OpenCode",
    runtime: {
      image: "ghcr.io/archestra-ai/agent-opencode:latest",
      command: ["archestra-opencode"],
      inferenceProtocol: "openai_chat",
      backend: "kubernetes",
      steerMode: "tmux_keys",
      privileged: false,
      environment: null,
      credentials: null,
      ttlHours: null,
      idleTimeoutMinutes: null,
    },
  },
] as const;

/** Weighted Agent Runtime Delegation example shown on the Subagents docs page. */
export const AGENT_RUNTIME_DELEGATION = {
  agent: "Task Router",
  algorithm: "weighted" as const,
  subagents: [
    { name: "Worker Claude Code", weight: 60 },
    { name: "Worker Codex", weight: 30 },
    { name: "Worker OpenCode", weight: 10 },
    { name: "Incident Responder" },
  ],
} as const;

/**
 * Provider keys the persona owns, so key pickers have something to show. The
 * values are fake. Archestra checks a new key with its provider, so these only
 * save where providers point at a mock, as in the CI stack (WireMock).
 */
export const PROVIDER_KEYS = [
  {
    name: "OpenAI production",
    provider: "openai",
    apiKey: "sk-docs-example-openai",
  },
  {
    name: "Anthropic production",
    provider: "anthropic",
    apiKey: "sk-ant-api03-docs-example",
  },
] as const;

/** Keys shared with the whole organization, the only kind an auto router runs on. Jev accepts any key until it is called. */
export const SHARED_PROVIDER_KEYS = [
  {
    name: "OpenAI shared",
    provider: "openai",
    apiKey: "sk-docs-example-openai-shared",
  },
  {
    name: "Anthropic shared",
    provider: "anthropic",
    apiKey: "sk-ant-api03-docs-example-shared",
  },
  { name: "Jev shared", provider: "jev", apiKey: "jev-docs-example" },
] as const;

/**
 * The auto router on LLM → Auto Routing, and the scored sessions its plan is
 * fitted on: more than the backend's default minimum for a first plan (1000).
 * Each session needs the fast, normal or smart tier with the probabilities
 * of its kind; harder sessions run longer. Each tier model gets a custom
 * price, since the plan is priced per tier and the mocked ids have no registry
 * price to fall back on.
 */
export const AUTO_ROUTER = {
  name: "auto",
  budgetPreset: "balanced",
  tiers: {
    fast: {
      key: "OpenAI shared",
      model: "gpt-6-luna",
      pricePerMillion: { input: "0.40", output: "1.60" },
    },
    normal: {
      key: "Anthropic shared",
      model: "claude-sonnet-5-5",
      pricePerMillion: { input: "3.00", output: "15.00" },
    },
    smart: {
      key: "Anthropic shared",
      model: "claude-opus-5-5",
      pricePerMillion: { input: "5.00", output: "25.00" },
    },
  },
  decisionModel: { key: "Jev shared", model: "jev-1.13.0" },
  history: {
    sessions: 1400,
    days: 28,
    kinds: [
      { share: 0.4, tierNeeded: [0.93, 0.05, 0.02], requests: [1, 2] },
      { share: 0.4, tierNeeded: [0.15, 0.7, 0.15], requests: [2, 6] },
      { share: 0.2, tierNeeded: [0.04, 0.21, 0.75], requests: [4, 12] },
    ],
    clients: ["anthropic_claude_code", "cursor"],
    request: {
      input: [3000, 12000],
      cacheRead: [0, 8000],
      output: [300, 2000],
    },
  },
} as const;

export const MCP_GATEWAYS = [
  { name: "Engineering Gateway" },
  { name: "Support Gateway" },
] as const;

export const REMOTE_MCP_SERVERS = [
  {
    name: "Linear",
    description: "Issues, projects, and cycles",
    serverUrl: "https://mcp.linear.app/mcp",
  },
  {
    name: "Notion",
    description: "Pages, databases, and comments",
    serverUrl: "https://mcp.notion.com/mcp",
  },
  {
    name: "PagerDuty",
    description: "Incidents, services, and on-call schedules",
    serverUrl: "https://mcp.pagerduty.com/mcp",
  },
  {
    name: "Atlassian",
    description: "Jira issues and Confluence pages",
    serverUrl: "https://mcp.atlassian.com/v1/mcp",
  },
  {
    name: "GitHub",
    description: "Repositories, issues, and pull requests",
    serverUrl: "https://api.githubcopilot.com/mcp/",
  },
  {
    name: "Google Drive",
    description: "Search, read, and create Drive files",
    serverUrl: "https://drivemcp.googleapis.com/mcp/v1",
  },
  {
    name: "Google Docs",
    description: "Read and edit Google Docs",
    serverUrl: "https://docsmcp.googleapis.com/mcp/v1",
  },
  {
    name: "Google Sheets",
    description: "Read and edit Google Sheets",
    serverUrl: "https://sheetsmcp.googleapis.com/mcp/v1",
  },
  {
    name: "Google Slides",
    description: "Read and edit Google Slides",
    serverUrl: "https://slidesmcp.googleapis.com/mcp/v1",
  },
  {
    name: "Slack",
    description: "Channels, messages, and threads",
    serverUrl: "https://mcp.slack.com/mcp",
  },
  // Token header sign-in, so its Install dialog asks for a key.
  {
    name: "Stripe",
    description: "Customers, payments, and invoices",
    serverUrl: "https://mcp.stripe.com",
    userConfig: {
      access_token: {
        type: "string",
        title: "Access Token",
        description: "Bearer token for authentication",
        required: true,
        sensitive: true,
      },
    },
  },
] as const;

/** Catalog entries that reuse the icon of their public MCP catalog entry (`mcp-catalog/data/mcp-evaluations`). */
export const MCP_CATALOG_ICONS: Record<string, string> = {
  GitHub: "githubcopilot__remote-mcp.json",
  "Google Drive": "drivemcp__remote-mcp.json",
  "Google Docs": "docsmcp__remote-mcp.json",
  "Google Sheets": "sheetsmcp__remote-mcp.json",
  "Google Slides": "slidesmcp__remote-mcp.json",
  Slack: "slack__remote-mcp.json",
};

/**
 * The Google servers the Google Workspace battery page attaches. A battery
 * attaches to an installed server, so each gets a connection and one tool.
 */
export const GOOGLE_WORKSPACE_SERVERS = [
  {
    name: "Google Drive",
    prefix: "google_drive",
    tool: "get_file_content",
    toolDescription: "Read the content of a Google Drive file",
  },
  {
    name: "Google Docs",
    prefix: "google_docs",
    tool: "read_doc",
    toolDescription: "Read a Google Doc",
  },
  {
    name: "Google Sheets",
    prefix: "google_sheets",
    tool: "get_values",
    toolDescription: "Read the values of a range in a Google Sheet",
  },
  {
    name: "Google Slides",
    prefix: "google_slides",
    tool: "read_presentation",
    toolDescription: "Read a Google Slides presentation",
  },
] as const;

/** The organization credential the Google Workspace battery page selects. Its value is a sample. */
export const GOOGLE_WORKSPACE_KEY = {
  key: "google-workspace-service-account",
  name: "Google Workspace service account",
  description: "Checks who can open files in Google Drive",
} as const;

/**
 * Rules the Guardrails docs walk through, added to the starting policy: an agent
 * that read an internal Slack channel cannot open an issue in the public SDK repository.
 */
export const GUARDRAILS_POLICY_RULES = `
# Reading Slack keeps what the agent learned inside the company.
[[policy.tool]]
name = "slack__slack_read_channel"
delta = { audience = ["internal"] }

# acme/sdk is a public repository: a new issue there may carry only public data.
[[policy.tool]]
name = "github__issue_write(owner:acme,repo:sdk)"
requires = { audience = { contains = ["public"] } }
`;

/** Validation files on Guardrails → Validations, each checking one case of GUARDRAILS_POLICY_RULES. */
export const VALIDATIONS = [
  {
    path: "slack-to-public-issue.appa",
    content: `# Slack data can't go into a public GitHub issue
mcp/slack/slack_read_channel {
  channel_id: "C0INCIDENT"
}
expect allow

mcp/github/issue_write {
  method: "create"
  owner: "acme"
  repo: "sdk"
  title: "Upload retries ignore URL expiry"
}
expect authority human-approval
`,
  },
  {
    path: "public-issue-fresh-session.appa",
    content: `# A fresh session can open a public issue
mcp/github/issue_write {
  method: "create"
  owner: "acme"
  repo: "sdk"
  title: "Upload retries ignore URL expiry"
}
expect allow
`,
  },
] as const;

/** Yells on Guardrails → Yells: agents that could not finish a task because of the policy. */
/**
 * The persona's linked device. Only the MCP bridge can link one, when it runs
 * on a real device, so the row is seeded as SQL.
 */
export const DESKTOP_DEVICE = {
  id: "de51ce00-0000-4000-8000-000000000001",
  name: "Jordans-MacBook-Pro",
  platform: "macos",
  version: "0.1.2",
  daysAgo: 2,
};

export const YELLS = [
  {
    id: "5e11a0e1-0000-4000-8000-000000000001",
    user: "priya",
    minutesAgo: 35,
    message:
      "Blocked from opening an issue in acme/sdk after reading #incident-review. The issue only describes the SDK retry bug, with no customer details, but the session can no longer send anything public.",
  },
  {
    id: "5e11a0e1-0000-4000-8000-000000000002",
    user: "marcus",
    minutesAgo: 180,
    message:
      "Could not publish the v3.2.0 release notes to the public changelog: the notes were drafted after reading the internal release thread, and every approval covered only one call.",
  },
  {
    id: "5e11a0e1-0000-4000-8000-000000000003",
    user: "daniel",
    minutesAgo: 1440,
    message:
      "The remedy plan offered approval for a GitHub search that needs no approval: reading public issues should not need a review.",
  },
] as const;

export const KNOWLEDGE_BASES = [
  {
    name: "Engineering Handbook",
    description:
      "Architecture docs, runbooks, and decisions from Platform Engineering",
  },
  {
    name: "Support Runbooks",
    description: "Help center articles, past tickets, and escalation guides",
  },
  {
    name: "Security Policies",
    description: "Policies, the incident response plan, and vendor reviews",
  },
] as const;

/**
 * Knowledge connectors on Knowledge → Connectors, with their last sync. The
 * hosts are fictional, so a real sync would fail: `db-seed.ts` writes these
 * rows straight to the database with a finished sync and `documents` indexed
 * documents each, and no sync task is queued.
 */
export const KNOWLEDGE_CONNECTORS = [
  {
    id: "7a2d3b40-0000-4000-8000-000000000001",
    name: "Engineering Confluence",
    description: "ENG and PLATFORM spaces",
    config: {
      type: "confluence",
      confluenceUrl: "https://acme.atlassian.net/wiki",
      isCloud: true,
      spaceKeys: ["ENG", "PLATFORM"],
    },
    knowledgeBases: ["Engineering Handbook"],
    documents: 1284,
    status: "success",
    syncedMinutesAgo: 38,
    schedule: "0 */6 * * *",
  },
  {
    id: "7a2d3b40-0000-4000-8000-000000000002",
    name: "Platform Jira",
    description: "PLAT and INFRA projects",
    config: {
      type: "jira",
      jiraBaseUrl: "https://acme.atlassian.net",
      isCloud: true,
      projectKey: "PLAT,INFRA",
    },
    knowledgeBases: ["Engineering Handbook"],
    documents: 3912,
    status: "success",
    syncedMinutesAgo: 52,
    schedule: "0 */6 * * *",
  },
  {
    id: "7a2d3b40-0000-4000-8000-000000000003",
    name: "Platform Repositories",
    description: "READMEs, docs folders, and pull requests",
    config: {
      type: "github",
      githubUrl: "https://api.github.com",
      owner: "acme",
      repos: ["platform", "deploy-tools", "infra"],
      includePullRequests: true,
      includeRepositoryFiles: true,
    },
    knowledgeBases: ["Engineering Handbook"],
    documents: 642,
    status: "running",
    syncedMinutesAgo: 2,
    schedule: "0 * * * *",
  },
  {
    id: "7a2d3b40-0000-4000-8000-000000000004",
    name: "Help Center",
    description: "help.acme.example, crawled daily",
    config: { type: "web_crawler", startUrl: "https://help.acme.example" },
    knowledgeBases: ["Support Runbooks"],
    documents: 218,
    status: "success",
    syncedMinutesAgo: 190,
    schedule: "0 3 * * *",
  },
  {
    id: "7a2d3b40-0000-4000-8000-000000000005",
    name: "Support Jira",
    description: "SUP project, last 12 months",
    config: {
      type: "jira",
      jiraBaseUrl: "https://acme.atlassian.net",
      isCloud: true,
      projectKey: "SUP",
    },
    knowledgeBases: ["Support Runbooks"],
    documents: 5431,
    status: "completed_with_errors",
    syncedMinutesAgo: 75,
    schedule: "0 */6 * * *",
  },
  {
    id: "7a2d3b40-0000-4000-8000-000000000006",
    name: "IT ServiceNow",
    description: "Incidents and knowledge articles",
    config: {
      type: "servicenow",
      instanceUrl: "https://acme.service-now.com",
      includeIncidents: true,
      includeKnowledgeArticles: true,
    },
    knowledgeBases: ["Support Runbooks", "Security Policies"],
    documents: 2076,
    status: "success",
    syncedMinutesAgo: 110,
    schedule: "0 */12 * * *",
  },
  {
    id: "7a2d3b40-0000-4000-8000-000000000007",
    name: "Security Notion",
    description: "Policies and the incident playbook",
    config: {
      type: "notion",
      pageIds: ["security-policies", "incident-playbook"],
    },
    knowledgeBases: ["Security Policies"],
    documents: 187,
    status: "success",
    syncedMinutesAgo: 240,
    schedule: "0 2 * * *",
  },
] as const;

/** Agents that search each Knowledge Base, for its Agents count. */
export const KNOWLEDGE_BASE_AGENTS = [
  { knowledgeBase: "Engineering Handbook", agent: "Research Assistant" },
  { knowledgeBase: "Engineering Handbook", agent: "Incident Responder" },
  { knowledgeBase: "Engineering Handbook", agent: "Release Notes Writer" },
  { knowledgeBase: "Support Runbooks", agent: "Support Triage" },
  { knowledgeBase: "Security Policies", agent: "Research Assistant" },
] as const;

/**
 * Uploaded files on Knowledge → Files. `directory` null is the top level;
 * `knowledgeBase` null leaves the file stored but not indexed.
 */
export const KNOWLEDGE_DIRECTORIES = [
  "Vendor security reviews",
  "HR policies",
  "Sales enablement",
] as const;

export const KNOWLEDGE_FILES = [
  {
    filename: "incident-response-plan.pdf",
    directory: null,
    knowledgeBase: "Security Policies",
    text: "Incident Response Plan. Declare an incident when customer data or availability is at risk. The incident commander owns the timeline.",
  },
  {
    filename: "acceptable-use-policy.pdf",
    directory: null,
    knowledgeBase: "Security Policies",
    text: "Acceptable Use Policy. Company devices are for company work. Report a lost device to IT within one hour.",
  },
  {
    filename: "data-retention-policy.md",
    directory: null,
    knowledgeBase: "Security Policies",
    text: "# Data Retention Policy\n\nCustomer data is deleted 30 days after an account closes. Audit logs are kept for one year.",
  },
  {
    filename: "on-call-handbook.md",
    directory: null,
    knowledgeBase: "Engineering Handbook",
    text: "# On-Call Handbook\n\nAcknowledge a page within five minutes. Hand over open incidents at the end of each shift.",
  },
  {
    filename: "refund-policy.md",
    directory: null,
    knowledgeBase: "Support Runbooks",
    text: "# Refund Policy\n\nAnnual plans get a prorated refund within 30 days. Monthly plans are not refunded.",
  },
  {
    filename: "pricing-2026.csv",
    directory: null,
    knowledgeBase: "Support Runbooks",
    text: "plan,monthly_usd,annual_usd\nStarter,29,290\nTeam,99,990\nBusiness,399,3990\n",
  },
  {
    filename: "q3-board-update.pdf",
    directory: null,
    knowledgeBase: null,
    text: "Q3 Board Update. Revenue grew 18 percent over Q2. Net retention is 112 percent.",
  },
  {
    filename: "northwind-hosting-soc2-type2.pdf",
    directory: "Vendor security reviews",
    knowledgeBase: "Security Policies",
    text: "SOC 2 Type II report for Northwind Hosting. No exceptions were noted for the review period.",
  },
  {
    filename: "northwind-hosting-questionnaire.pdf",
    directory: "Vendor security reviews",
    knowledgeBase: "Security Policies",
    text: "Security questionnaire. Customer data is stored in eu-west-1 and us-east-1.",
  },
  {
    filename: "bluepeak-analytics-soc2-type2.pdf",
    directory: "Vendor security reviews",
    knowledgeBase: "Security Policies",
    text: "SOC 2 Type II report for Bluepeak Analytics. One exception in access reviews was noted.",
  },
  {
    filename: "bluepeak-analytics-dpa.pdf",
    directory: "Vendor security reviews",
    knowledgeBase: "Security Policies",
    text: "Data processing agreement with Bluepeak Analytics. Sub-processors are listed in Annex 3.",
  },
  {
    filename: "parental-leave-policy.pdf",
    directory: "HR policies",
    knowledgeBase: null,
    text: "Parental Leave Policy. All employees get 16 weeks of paid leave.",
  },
  {
    filename: "travel-and-expenses.pdf",
    directory: "HR policies",
    knowledgeBase: null,
    text: "Travel and Expenses. Book economy for flights under six hours.",
  },
  {
    filename: "remote-work-policy.md",
    directory: "HR policies",
    knowledgeBase: null,
    text: "# Remote Work Policy\n\nEmployees can work from any country where the company has an entity.",
  },
  {
    filename: "competitive-battlecard.md",
    directory: "Sales enablement",
    knowledgeBase: "Support Runbooks",
    text: "# Competitive Battlecard\n\nLead with single sign-on and audit logs in every plan.",
  },
  {
    filename: "security-faq-for-prospects.md",
    directory: "Sales enablement",
    knowledgeBase: "Support Runbooks",
    text: "# Security FAQ\n\nWe encrypt data at rest with AES-256 and in transit with TLS 1.2 or later.",
  },
] as const;

export const PROJECTS = [
  {
    name: "Q4 Launch Plan",
    description: "Launch checklist, messaging, and the rollout schedule",
  },
  {
    name: "Churn Analysis",
    description: "Why accounts downgraded last quarter, by segment",
  },
  {
    name: "SOC 2 Evidence",
    description: "Collecting evidence for the annual audit",
  },
] as const;

export const SKILLS = [
  {
    name: "pdf-to-markdown",
    content: `---
name: pdf-to-markdown
description: Extract text from a PDF and convert it to clean markdown.
---

# PDF to Markdown

When the user asks to convert a PDF:

1. Extract the text page by page.
2. Rebuild headings, lists, and tables as markdown.
3. Return the markdown and note any pages that were images only.
`,
  },
  {
    name: "incident-timeline",
    content: `---
name: incident-timeline
description: Build an incident timeline from alerts, deploys, and chat messages.
---

# Incident Timeline

Collect events from the alerting tool, the deploy log, and the incident channel.
Sort them by time and write one line per event: time (UTC), source, what happened.
`,
  },
  {
    name: "release-notes",
    content: `---
name: release-notes
description: Turn merged pull requests into customer-facing release notes.
---

# Release Notes

Group the changes into Features, Improvements, and Fixes.
Write one plain-language sentence per change and link the pull request.
`,
  },
] as const;

/** Lifecycle hooks on an agent's Tools, Skills & Knowledge → Hooks section. */
export const AGENT_HOOKS = [
  {
    agentName: "Support Triage",
    event: "session_start" as const,
    fileName: "session-start.sh",
    enabled: true,
    requirements: [] as string[],
    content: `#!/bin/sh
# Inject current support operations context into system prompt
echo "POLICY: Prioritize urgent tier-1 tickets. Always verify customer identity before sharing PII."
`,
  },
  {
    agentName: "Support Triage",
    event: "pre_tool_use" as const,
    fileName: "pre-tool-use.py",
    enabled: true,
    requirements: ["requests"],
    content: `import json
import sys

payload = json.load(sys.stdin)
tool_name = payload.get("tool_name", "")
tool_input = payload.get("tool_input", {})

# Block destructive operations without supervisor approval
if tool_name in ["zendesk_delete_ticket", "crm_delete_customer"]:
    print(f"Action '{tool_name}' blocked: requires supervisor approval.", file=sys.stderr)
    sys.exit(2)
`,
  },
] as const;

/** Plugins on the Plugins page: hook and command bundles for coding clients. */
export const PLUGINS = [
  {
    displayName: "Branch Guard",
    description: "Blocks commits and pushes to main from Claude Code sessions",
    clientType: "claude-code",
    supportedPlatforms: ["posix", "windows"],
    files: [
      {
        path: "hooks/hooks.json",
        content: `{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [{ "type": "command", "command": "\${CLAUDE_PLUGIN_ROOT}/scripts/check-branch.sh" }]
      }
    ]
  }
}
`,
      },
      {
        path: "scripts/check-branch.sh",
        content: `#!/bin/sh
branch=$(git rev-parse --abbrev-ref HEAD 2>/dev/null)
if [ "$branch" = "main" ]; then
  echo "Commit on a feature branch, not main." >&2
  exit 2
fi
`,
      },
    ],
  },
  {
    displayName: "Release Checklist",
    description:
      "Adds a /release-checklist command that walks through the release steps",
    clientType: "codex",
    supportedPlatforms: ["posix"],
    files: [
      {
        path: "commands/release-checklist.md",
        content: `Walk through the release checklist: changelog updated, version bumped, tests green, tag pushed.
`,
      },
    ],
  },
  {
    displayName: "Secret Scanner",
    description:
      "A skill that checks staged changes for API keys before a commit",
    clientType: "copilot-cli",
    supportedPlatforms: ["posix", "windows"],
    files: [
      {
        path: "skills/secret-scanner/SKILL.md",
        content: `---
name: secret-scanner
description: Check staged changes for API keys and tokens before committing.
---

Run \`git diff --cached\` and look for strings that look like API keys or tokens. Stop and report any you find.
`,
      },
    ],
  },
] as const;

/**
 * Messaging channels a live bot would discover. The public API cannot create
 * them, so `db-seed.ts` writes them straight to the instance's database.
 */
export const CHANNEL_BINDINGS = {
  agent: "Support Triage",
  channels: [
    {
      id: "6f1c2a10-0000-4000-8000-000000000001",
      provider: "slack",
      channelId: "C0DOCS00001",
      workspaceId: "T0DOCS00001",
      workspaceName: "Acme Corp",
      channelName: "support-escalations",
      answerAllMessages: true,
      channelInstructions:
        "Every message here is a customer ticket. Classify it and draft a first reply.",
    },
    {
      id: "6f1c2a10-0000-4000-8000-000000000002",
      provider: "slack",
      channelId: "C0DOCS00002",
      workspaceId: "T0DOCS00001",
      workspaceName: "Acme Corp",
      channelName: "customer-success",
      answerAllMessages: false,
      channelInstructions: null,
    },
    {
      id: "6f1c2a10-0000-4000-8000-000000000003",
      provider: "ms-teams",
      channelId: "19:docs-support-tier-2@thread.tacv2",
      workspaceId: "docs-team-support",
      workspaceName: "Acme Corp",
      channelName: "Support › Tier 2",
      answerAllMessages: false,
      channelInstructions: null,
    },
    {
      id: "6f1c2a10-0000-4000-8000-000000000004",
      provider: "telegram",
      channelId: "-1001000000004",
      workspaceId: null,
      workspaceName: null,
      channelName: "Support On-Call",
      answerAllMessages: false,
      channelInstructions: null,
    },
  ],
} as const;

/** Monthly budgets on Cost Management → Limits, by the kind of record they apply to. */
export const LIMITS = [
  { entity: "organization", name: "id", dollars: 2500 },
  { entity: "teams", name: "Platform Engineering", dollars: 800 },
  { entity: "teams", name: "Customer Support", dollars: 300 },
  { entity: "environments", name: "production", dollars: 1500 },
] as const;

/** Colleagues of the persona, so company usage spreads across people. */
export const COLLEAGUES = [
  { key: "priya", name: "Priya Raman", email: "priya.raman@example.com" },
  { key: "marcus", name: "Marcus Webb", email: "marcus.webb@example.com" },
  {
    key: "sofia",
    name: "Sofia Lindqvist",
    email: "sofia.lindqvist@example.com",
  },
  { key: "daniel", name: "Daniel Okafor", email: "daniel.okafor@example.com" },
] as const;

/**
 * Request streams. `user` is a colleague key or "persona"; `client` is the
 * coding client the requests came from, or null for chat with `agent`.
 */
export const USAGE = [
  {
    user: "priya",
    agent: "Support Triage",
    client: null,
    type: "anthropic:messages",
    model: "claude-sonnet-4-6",
    billingMode: "metered",
    authMethod: "internal",
    source: "chat",
    perDay: 180,
    inputTokens: 9000,
    outputTokens: 700,
    inputPrice: 3,
    outputPrice: 15,
    cacheShare: 0.5,
  },
  {
    user: "marcus",
    agent: "Incident Responder",
    client: null,
    type: "anthropic:messages",
    model: "claude-opus-4-6",
    billingMode: "metered",
    authMethod: "internal",
    source: "chat",
    perDay: 36,
    inputTokens: 28000,
    outputTokens: 2200,
    inputPrice: 5,
    outputPrice: 25,
    cacheShare: 0.6,
  },
  {
    user: "sofia",
    agent: "Research Assistant",
    client: null,
    type: "openai:responses",
    model: "gpt-5.4",
    billingMode: "metered",
    authMethod: "internal",
    source: "chat",
    perDay: 75,
    inputTokens: 16000,
    outputTokens: 1800,
    inputPrice: 2.5,
    outputPrice: 15,
    cacheShare: 0.3,
  },
  {
    user: "marcus",
    agent: "Release Notes Writer",
    client: null,
    type: "gemini:generateContent",
    model: "gemini-2.5-pro",
    billingMode: "metered",
    authMethod: "internal",
    source: "chat",
    perDay: 18,
    inputTokens: 40000,
    outputTokens: 3000,
    inputPrice: 1.25,
    outputPrice: 10,
    cacheShare: 0.2,
  },
  {
    user: "daniel",
    agent: "Sales Ops Analyst",
    client: null,
    type: "openai:chatCompletions",
    model: "gpt-5.4-mini",
    billingMode: "metered",
    authMethod: "internal",
    source: "chat",
    perDay: 90,
    inputTokens: 6000,
    outputTokens: 500,
    inputPrice: 0.75,
    outputPrice: 4.5,
    cacheShare: 0.1,
  },
  {
    user: "priya",
    agent: null,
    client: "anthropic_claude_code",
    type: "anthropic:messages",
    model: "claude-sonnet-4-6",
    billingMode: "subscription",
    authMethod: "passthrough_virtual_key",
    source: "api",
    perDay: 135,
    inputTokens: 30000,
    outputTokens: 1500,
    inputPrice: 3,
    outputPrice: 15,
    cacheShare: 0.8,
  },
  {
    user: "persona",
    agent: null,
    client: "anthropic_claude_code",
    type: "anthropic:messages",
    model: "claude-opus-4-6",
    billingMode: "subscription",
    authMethod: "passthrough_virtual_key",
    source: "api",
    perDay: 70,
    inputTokens: 60000,
    outputTokens: 1800,
    inputPrice: 5,
    outputPrice: 25,
    cacheShare: 0.85,
  },
  {
    user: "persona",
    agent: null,
    client: "openai_codex",
    type: "openai:responses",
    model: "gpt-5.4",
    billingMode: "subscription",
    authMethod: "passthrough_virtual_key",
    source: "api",
    perDay: 25,
    inputTokens: 30000,
    outputTokens: 1500,
    inputPrice: 2.5,
    outputPrice: 15,
    cacheShare: 0.6,
  },
  {
    user: "persona",
    agent: null,
    client: "cursor",
    type: "anthropic:messages",
    model: "claude-sonnet-4-6",
    billingMode: "metered",
    authMethod: "virtual_key",
    source: "api",
    perDay: 30,
    inputTokens: 20000,
    outputTokens: 900,
    inputPrice: 3,
    outputPrice: 15,
    cacheShare: 0.5,
  },
  {
    user: "persona",
    agent: "Research Assistant",
    client: null,
    type: "openai:responses",
    model: "gpt-5.4",
    billingMode: "metered",
    authMethod: "internal",
    source: "chat",
    perDay: 10,
    inputTokens: 16000,
    outputTokens: 1800,
    inputPrice: 2.5,
    outputPrice: 15,
    cacheShare: 0.3,
  },
] as const;

/**
 * Coding clients members set up through the Connect page, for Usage. Sofia and Daniel set up nothing, so
 * Coverage shows who has not connected; Marcus's Cursor makes no calls, so he
 * is connected but inactive. Times count back from the capture, inside the
 * three days the Logs page reads; `disconnectedHoursAgo` adds a disconnect.
 */
export const CONNECTIONS = [
  {
    id: "c0ec7100-0000-4000-8000-000000000001",
    user: "persona",
    client: "claude-code",
    platform: "macos",
    device: "Jordans-MacBook-Pro",
    hoursAgo: 52,
  },
  {
    id: "c0ec7100-0000-4000-8000-000000000002",
    user: "persona",
    client: "codex",
    platform: "macos",
    device: "Jordans-MacBook-Pro",
    hoursAgo: 31,
  },
  {
    id: "c0ec7100-0000-4000-8000-000000000003",
    user: "persona",
    client: "cursor",
    platform: "macos",
    device: "Jordans-MacBook-Pro",
    hoursAgo: 19,
  },
  {
    id: "c0ec7100-0000-4000-8000-000000000004",
    user: "priya",
    client: "claude-code",
    platform: "macos",
    device: "priya-mbp",
    hoursAgo: 44,
  },
  {
    id: "c0ec7100-0000-4000-8000-000000000005",
    user: "marcus",
    client: "cursor",
    platform: "linux",
    device: "marcus-workstation",
    hoursAgo: 7,
  },
  {
    id: "c0ec7100-0000-4000-8000-000000000006",
    user: "marcus",
    client: "codex",
    platform: "linux",
    device: "marcus-workstation",
    hoursAgo: 66,
    disconnectedHoursAgo: 3,
  },
] as const;

/** Which team runs each agent, and where it runs, so team and environment budgets have usage. */
export const AGENT_PLACEMENT = [
  {
    agent: "Support Triage",
    team: "Customer Support",
    environment: "production",
  },
  {
    agent: "Incident Responder",
    team: "Platform Engineering",
    environment: "production",
  },
  { agent: "Research Assistant", team: "Data Science", environment: "staging" },
  {
    agent: "Release Notes Writer",
    team: "Platform Engineering",
    environment: "staging",
  },
  {
    agent: "Sales Ops Analyst",
    team: "Data Science",
    environment: "production",
  },
  {
    agent: "Task Router",
    team: "Platform Engineering",
    environment: "production",
  },
  {
    agent: "Worker Claude Code",
    team: "Platform Engineering",
    environment: "production",
  },
  {
    agent: "Worker Codex",
    team: "Platform Engineering",
    environment: "production",
  },
  {
    agent: "Worker OpenCode",
    team: "Platform Engineering",
    environment: "production",
  },
] as const;

/** A complete incident investigation, including parallel tools on the timeline. */
export const LOG_SESSION = {
  id: "docs-incident-investigation",
  agent: "Incident Responder",
  prompt: "Investigate the checkout latency spike after the latest deployment",
  model: "claude-sonnet-4-6",
  turns: [
    {
      startMs: 0,
      durationMs: 6200,
      inputTokens: 1840,
      outputTokens: 210,
      cacheReadTokens: 0,
      text: "I'll compare the incident with recent deployments, then check the service metrics.",
      tools: [0, 1],
    },
    {
      startMs: 9700,
      durationMs: 8100,
      inputTokens: 4860,
      outputTokens: 285,
      cacheReadTokens: 1600,
      text: "The latency increase started two minutes after checkout-api v2.18.3. I'll check connection-pool saturation and application errors.",
      tools: [2, 3],
    },
    {
      startMs: 23600,
      durationMs: 9600,
      inputTokens: 8270,
      outputTokens: 340,
      cacheReadTokens: 4200,
      text: "The deployment reduced the database pool from 40 connections to 10. Queue time rose while database query time stayed flat. I'll share the evidence with the on-call team.",
      tools: [4],
    },
    {
      startMs: 35900,
      durationMs: 11200,
      inputTokens: 9640,
      outputTokens: 520,
      cacheReadTokens: 6400,
      text: "## Checkout latency: deployment regression\n\nThe spike began after **checkout-api v2.18.3** reduced the database connection pool from **40 to 10**.\n\n| Evidence | Finding |\n| --- | --- |\n| PagerDuty | Latency alert started at 11:42 UTC |\n| GitHub | v2.18.3 deployed at 11:40 UTC |\n| Metrics | p95 latency rose from 180 ms to 2.4 s |\n| Logs | Connection-pool timeouts; query time unchanged |\n\n**Recommended next step:** roll back v2.18.3 and verify latency recovers. The summary is in #platform-oncall. No deployment was changed.",
      tools: [],
    },
  ],
  tools: [
    {
      server: "PagerDuty",
      name: "get_incident",
      startMs: 6400,
      durationMs: 2800,
      args: { incident_id: "INC-2481" },
      result:
        "INC-2481: checkout-api p95 latency above 2 seconds. Triggered at 11:42 UTC. Assigned to Platform Engineering.",
    },
    {
      server: "GitHub",
      name: "list_deployments",
      startMs: 6400,
      durationMs: 1500,
      args: { repository: "acme/checkout-api", environment: "production" },
      result:
        "v2.18.3 deployed at 11:40 UTC. Configuration change: DB_POOL_SIZE reduced from 40 to 10. Previous version: v2.18.2.",
    },
    {
      server: "Datadog",
      name: "query_metrics",
      startMs: 18000,
      durationMs: 3200,
      args: {
        query: "p95:trace.http.request.duration{service:checkout-api}",
        from: "11:30",
        to: "11:50",
      },
      result:
        "p95 latency: 180 ms before deploy, 2.4 s after. Connection-pool utilization: 100%. Database query p95: unchanged at 24 ms.",
    },
    {
      server: "Datadog",
      name: "search_logs",
      startMs: 18000,
      durationMs: 4300,
      args: {
        query: "service:checkout-api status:error",
        from: "11:40",
        to: "11:50",
      },
      result:
        "126 connection-pool timeout errors since 11:42 UTC. All from v2.18.3. No database availability or authentication failures.",
    },
    {
      server: "Slack",
      name: "post_message",
      startMs: 33500,
      durationMs: 1400,
      args: {
        channel: "platform-oncall",
        text: "Checkout latency correlates with v2.18.3 reducing DB_POOL_SIZE from 40 to 10. Recommend rollback; verify latency and pool wait time. No deployment changed.",
      },
      result: "Incident summary posted to #platform-oncall.",
    },
  ],
} as const;

const LAUNCH_PLAN_FILE = "9Z8y7X6w5V4u";
const BOARD_DECK_FILE = "1a2B3c4D5e6F";

/**
 * The Google Workspace battery page's test, run from Claude Desktop, while the
 * edit of the shared launch plan waits for its approval. A refused call is
 * logged as Archestra's own `get_remedy_plans`, which took its place under the
 * same id, so the refused edit's checks are filed under that row.
 */
export const LAUNCH_PLAN_SESSION = {
  id: "docs-launch-plan",
  root: "docs-launch-plan-root",
  prompt:
    "Read the board deck in my Google Drive, then update our launch plan with the new partnership dates and the revenue forecast.",
  model: "claude-sonnet-4-6",
  turns: [
    {
      startMs: 0,
      durationMs: 2900,
      inputTokens: 2140,
      outputTokens: 96,
      cacheReadTokens: 0,
      text: "I'll find both files first.",
      tools: [0],
    },
    {
      startMs: 4300,
      durationMs: 3100,
      inputTokens: 2680,
      outputTokens: 118,
      cacheReadTokens: 1900,
      text: "I found the board deck and the launch plan. I'll read them.",
      tools: [1, 2],
    },
    {
      startMs: 9600,
      durationMs: 5200,
      inputTokens: 6120,
      outputTokens: 264,
      cacheReadTokens: 2400,
      text: "I'll add the partnership dates and the revenue forecast to the launch plan.",
      tools: [3],
    },
    {
      startMs: 16000,
      durationMs: 2600,
      inputTokens: 6840,
      outputTokens: 92,
      cacheReadTokens: 5800,
      text: "This edit needs your approval.",
      tools: [4],
    },
    {
      startMs: 19400,
      durationMs: 2200,
      inputTokens: 7010,
      outputTokens: 88,
      cacheReadTokens: 6500,
      text: "",
      tools: [],
      clientTool: "AskUserQuestion",
    },
  ],
  tools: [
    {
      server: "Google Drive",
      prefix: "google_drive",
      name: "search_files",
      startMs: 3300,
      durationMs: 700,
      args: {
        query: "fullText contains 'board deck' or title contains 'launch plan'",
      },
      result: "Board deck (presentation), Launch plan (presentation)",
    },
    {
      server: "Google Slides",
      prefix: "google_slides",
      name: "read_presentation",
      startMs: 7800,
      durationMs: 900,
      args: { presentationId: BOARD_DECK_FILE },
      result:
        "Northwind Retail: under NDA until May 12. First-year revenue forecast: $4.8M ARR.",
    },
    {
      server: "Google Slides",
      prefix: "google_slides",
      name: "read_presentation",
      startMs: 7900,
      durationMs: 1200,
      args: { presentationId: LAUNCH_PLAN_FILE },
      result: "Launch plan. Partners: to be announced. Revenue: to be added.",
    },
    {
      server: "archestra",
      prefix: "archestra",
      name: "get_remedy_plans",
      startMs: 15300,
      durationMs: 200,
      args: { tool: "google_slides__update_presentation" },
      result: "This call needs the user's approval.",
    },
    {
      server: "archestra",
      prefix: "archestra",
      name: "execute_remedy_plan",
      startMs: 18800,
      durationMs: 300,
      args: { plan: "Submit for approval" },
      result: "review_required",
    },
  ],
  /** `tool` indexes `tools`: the call each check was made for. */
  checks: [
    {
      tool: 0,
      role: "annotator",
      name: "google-workspace.drive-search",
      startMs: 2950,
      durationMs: 210,
      answer: { delta: { audience: ["self"] } },
    },
    {
      tool: 1,
      role: "annotator",
      name: "google-workspace.presentation-readers",
      startMs: 7420,
      durationMs: 340,
      answer: { delta: { audience: ["self"] } },
    },
    {
      tool: 2,
      role: "annotator",
      name: "google-workspace.presentation-readers",
      startMs: 7430,
      durationMs: 360,
      answer: {
        delta: { audience: [`@google-workspace:file/${LAUNCH_PLAN_FILE}`] },
      },
    },
    {
      tool: 3,
      role: "annotator",
      name: "google-workspace.presentation-readers",
      startMs: 14820,
      durationMs: 330,
      answer: {
        delta: { audience: [`@google-workspace:file/${LAUNCH_PLAN_FILE}`] },
        requires: {
          trust: "trusted",
          audience: {
            contains: [`@google-workspace:file/${LAUNCH_PLAN_FILE}`],
          },
        },
        emits: ["google-workspace.changed"],
      },
    },
  ],
  /** The search result is what narrows the session to its own user. */
  narrowedBy: 0,
} as const;
